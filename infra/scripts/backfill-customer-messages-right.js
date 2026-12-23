#!/usr/bin/env node
'use strict';
// =============================================================================
// One-off: give the new 'customers.messages' right ("Read and answer customer
// messages") to staff who need it, so nobody who answers customer chats today
// loses them when the right starts being checked.
//
// Who gets it (ACTIVE employees only, never a '*' row, never twice):
//   • roles whose default template now includes it: MANAGER, SUPERVISOR,
//     RECEPTIONIST, CONCIERGE;
//   • anyone who has sent a message in a customer conversation of their own
//     business (they answer chats today, whatever their role).
//
// Runs ONCE. It is deliberately NOT in the release chain or the boot-time
// autoRelease: those run on every start, and a second run would re-grant the
// right to someone the owner has since taken it from. The run leaves an
// AuditLog row (action PERMISSION_BACKFILL, target customers.messages); when
// that row exists the script does nothing.
//
// Usage:
//   node infra/scripts/backfill-customer-messages-right.js          (dry run: prints who)
//   node infra/scripts/backfill-customer-messages-right.js --apply  (writes, once)
// =============================================================================

const RIGHT = 'customers.messages';
const ROLES = ['MANAGER', 'SUPERVISOR', 'RECEPTIONIST', 'CONCIERGE'];
const MARKER = { action: 'PERMISSION_BACKFILL', targetType: 'PERMISSION', targetId: RIGHT };

async function alreadyRan(db) {
    const row = await db.auditLog.findFirst({ where: MARKER, select: { id: true, createdAt: true } });
    return row || null;
}

/** The employees who would get the right, with why. Reads only. */
async function planBackfill(db) {
    const byRole = await db.businessEmployee.findMany({
        where: { status: 'ACTIVE', role: { in: ROLES } },
        select: { id: true, userId: true, businessProfileId: true, role: true, permissions: true },
    });
    // Staff who have written in a customer conversation of their business.
    const answeredRows = await db.$queryRaw`
        SELECT DISTINCT e."id"
          FROM "BusinessEmployee" e
          JOIN "BusinessConversation" bc ON bc."businessProfileId" = e."businessProfileId"
          JOIN "Message" m ON m."conversationId" = bc."conversationId" AND m."senderId" = e."userId"
         WHERE e."status" = 'ACTIVE'`;
    const answeredIds = new Set((answeredRows || []).map((r) => r.id));
    const answered = answeredIds.size
        ? await db.businessEmployee.findMany({
            where: { id: { in: [...answeredIds] } },
            select: { id: true, userId: true, businessProfileId: true, role: true, permissions: true },
        })
        : [];

    const plan = new Map();
    for (const e of byRole) plan.set(e.id, { ...e, why: 'role' });
    for (const e of answered) plan.set(e.id, { ...e, why: plan.has(e.id) ? 'role+answers' : 'answers' });
    return [...plan.values()].filter((e) => {
        const perms = Array.isArray(e.permissions) ? e.permissions : [];
        return !perms.includes('*') && !perms.includes(RIGHT);
    });
}

/** Grant the right to the planned employees, once, with the marker. */
async function applyBackfill(prisma, { now = new Date() } = {}) {
    return prisma.$transaction(async (tx) => {
        const ran = await alreadyRan(tx);
        if (ran) return { applied: false, alreadyRanAt: ran.createdAt, granted: [] };
        const plan = await planBackfill(tx);
        for (const e of plan) {
            await tx.businessEmployee.update({
                where: { id: e.id },
                data: { permissions: { push: RIGHT } },
            });
        }
        await tx.auditLog.create({
            data: {
                ...MARKER,
                actorId: null,
                actorName: 'backfill-customer-messages-right',
                metadata: {
                    at: now.toISOString(),
                    granted: plan.map((e) => ({ employeeId: e.id, businessProfileId: e.businessProfileId, role: e.role, why: e.why })),
                },
            },
        });
        return { applied: true, granted: plan.map((e) => e.id) };
    });
}

async function main(argv = process.argv.slice(2)) {
    const apply = argv.includes('--apply');
    const { PrismaClient } = require('@prisma/client');
    const prisma = new PrismaClient();
    try {
        if (apply) {
            // Writing to a database follows the release chain's target guard.
            const { evaluateReleaseTarget } = require('../lib/releaseTargetGuard');
            const verdict = evaluateReleaseTarget(process.env);
            if (!verdict.allowed) {
                console.error(`[backfill] refused: ${verdict.code}: ${verdict.reason}`);
                return 1;
            }
        }
        const ran = await alreadyRan(prisma);
        if (ran) {
            console.log(`[backfill] already ran at ${ran.createdAt.toISOString()}; nothing to do.`);
            return 0;
        }
        if (!apply) {
            const plan = await planBackfill(prisma);
            console.log(`[backfill] dry run: ${plan.length} employee(s) would get ${RIGHT}.`);
            for (const e of plan) console.log(`  employee ${e.id} (business ${e.businessProfileId}, ${e.role}, ${e.why})`);
            console.log('[backfill] run again with --apply to grant.');
            return 0;
        }
        const out = await applyBackfill(prisma);
        console.log(out.applied
            ? `[backfill] granted ${RIGHT} to ${out.granted.length} employee(s).`
            : `[backfill] already ran at ${out.alreadyRanAt.toISOString()}; nothing to do.`);
        return 0;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) {
    main().then((code) => process.exit(code), (err) => {
        console.error('[backfill] failed:', err && err.message);
        process.exit(1);
    });
}

module.exports = { planBackfill, applyBackfill, RIGHT, ROLES, MARKER };
