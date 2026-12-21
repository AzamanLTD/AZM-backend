#!/usr/bin/env node
// =============================================================================
// scripts/rotate-webhook-secrets.js — one-off rotation of every business
// webhook signing secret, and a review list of every registered webhook.
//
// Why: until /api/developer was unmounted, any signed-in user could read every
// business's webhook secrets and add webhooks to any business. Every secret
// must be treated as known, and every registered URL checked.
//
// What it does:
//   (default, dry run) prints every webhook: id, business, URL, events,
//       active, created and last updated. Changes nothing. Secrets are never
//       printed.
//   --apply --yes       gives every webhook a new random secret, in one
//       transaction, and prints the ids it rotated. The new secrets are NOT
//       printed: each business sees its new secret only by pressing "rotate
//       secret" (POST /api/webhooks/:id/rotate-secret), which shows it once.
//       Until then its receiver will reject our signatures, which is the
//       point: a secret someone else may hold stops working.
//   --deactivate <id,id,...> --yes   turns the listed webhooks off
//       (isActive = false) — for URLs the review shows are not the
//       business's own. Can be combined with --apply.
//
// It reads DATABASE_URL and prints the database host before doing anything.
// Run the dry run first, read the list, then run again with --apply --yes.
//
//   node scripts/rotate-webhook-secrets.js
//   node scripts/rotate-webhook-secrets.js --deactivate 9f1c...,77ab... --yes
//   node scripts/rotate-webhook-secrets.js --apply --yes
// =============================================================================

const crypto = require('crypto');

function parseArgs(argv) {
    const args = { apply: false, yes: false, deactivate: [] };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--apply') args.apply = true;
        else if (a === '--yes') args.yes = true;
        else if (a === '--deactivate') args.deactivate = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
        else throw new Error(`Unknown argument: ${a}`);
    }
    return args;
}

// The transaction's limits for `writes` updates: up to 60 s to get a
// connection (maxWait), and a run time (timeout) of at least 2 minutes,
// plus a second per write, far above a remote round trip per update.
function transactionLimits(writes) {
    return { maxWait: 60_000, timeout: Math.max(120_000, writes * 1_000) };
}

function databaseHost(url) {
    try { return new URL(url).host || '(unknown host)'; } catch { return '(unparseable DATABASE_URL)'; }
}

async function main(argv = process.argv.slice(2), { prisma: injected = null, log = console.log } = {}) {
    const args = parseArgs(argv);
    const changing = args.apply || args.deactivate.length > 0;
    if (changing && !args.yes) {
        throw new Error('Refusing to change anything without --yes. Run the dry run first.');
    }
    if (!injected && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
    log(`Database: ${databaseHost(process.env.DATABASE_URL || '')}`);
    log(changing ? 'Mode: CHANGE' : 'Mode: dry run (nothing will change)');

    const prisma = injected || new (require('@prisma/client').PrismaClient)();
    try {
        const hooks = await prisma.businessWebhook.findMany({
            orderBy: [{ businessProfileId: 'asc' }, { createdAt: 'asc' }],
            select: {
                id: true, url: true, events: true, isActive: true, createdAt: true, updatedAt: true,
                businessProfile: { select: { id: true, bizId: true, businessName: true } },
            },
        });
        log(`Webhooks registered: ${hooks.length}`);
        for (const h of hooks) {
            const biz = h.businessProfile || {};
            log([
                h.id, `${biz.businessName || '?'} (${biz.bizId || biz.id || '?'})`, h.url,
                `[${(h.events || []).join(', ')}]`, h.isActive ? 'active' : 'inactive',
                `created ${h.createdAt.toISOString()}`, `updated ${h.updatedAt.toISOString()}`,
            ].join(' | '));
        }

        const unknown = args.deactivate.filter((id) => !hooks.some((h) => h.id === id));
        if (unknown.length) throw new Error(`Not webhook ids: ${unknown.join(', ')}`);

        if (!changing) {
            log('Dry run: nothing changed. Re-run with --apply --yes to rotate every secret.');
            return { rotated: [], deactivated: [] };
        }

        // One transaction, so either every secret rotates or none does. Its
        // limits are set explicitly: Prisma's defaults (2 s to get a
        // connection, 5 s for the whole transaction) end a rotation of many
        // webhooks over a remote database link part-way, and it rolls back.
        const result = await prisma.$transaction(async (tx) => {
            const rotated = [];
            const deactivated = [];
            if (args.apply) {
                for (const h of hooks) {
                    await tx.businessWebhook.update({ where: { id: h.id }, data: { secret: crypto.randomBytes(32).toString('hex') } });
                    rotated.push(h.id);
                }
            }
            for (const id of args.deactivate) {
                await tx.businessWebhook.update({ where: { id }, data: { isActive: false } });
                deactivated.push(id);
            }
            return { rotated, deactivated };
        }, transactionLimits((args.apply ? hooks.length : 0) + args.deactivate.length));
        log(`Rotated: ${result.rotated.length}${result.rotated.length ? ` (${result.rotated.join(', ')})` : ''}`);
        log(`Deactivated: ${result.deactivated.length}${result.deactivated.length ? ` (${result.deactivated.join(', ')})` : ''}`);
        if (result.rotated.length) log('Each business must now press "rotate secret" to see a secret it can configure.');
        return result;
    } finally {
        if (!injected) await prisma.$disconnect();
    }
}

module.exports = { main, parseArgs, transactionLimits };

if (require.main === module) {
    main().catch((err) => { console.error(err.message); process.exit(1); });
}
