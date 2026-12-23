#!/usr/bin/env node
// scripts/closed-accounts-report.js
// =============================================================================
// READ-ONLY. Lists accounts that are already closed (isDeleted = true, whether by
// the old one-step delete route or by the new erasure) and still hold a balance
// or an open item: money in a wallet or escrow, an open order or booking, an
// unsettled payout, a vault, a trade, and so on. The database guard that refuses
// credits to closed accounts (infra/lib/accountDeletionDdl.js) applies to these
// accounts the moment it is installed, so run this BEFORE the release that installs
// it and decide each account (return the money, finish the item) first.
//
// It issues SELECTs only. It never writes, and it never reads DATABASE_URL: name the
// database on purpose with ACCOUNT_DELETION_REPORT_DATABASE_URL or --url.
//
//   node scripts/closed-accounts-report.js --url <postgres url> [--json out.json] [--limit N]
//
// Exit status: 0 nothing to decide, 1 at least one closed account still holds
// something, 2 it could not run.
// =============================================================================
'use strict';

const fs = require('fs');
const { computeBlockers } = require('../services/accountDeletion/blockers');

const BATCH = 200;
const BALANCE_COLUMNS = ['availableBalance', 'vendorUnallocatedBalance', 'escrowLockedBalance', 'disputeEscrowBalance', 'nativeGhsBalance', 'azmBalance'];

function parseArgs(argv, env = {}) {
    const out = { url: env.ACCOUNT_DELETION_REPORT_DATABASE_URL || null, json: null, limit: Infinity };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--url') out.url = argv[++i];
        else if (a === '--json') out.json = argv[++i];
        else if (a === '--limit') out.limit = Math.max(1, Number(argv[++i]) || Infinity);
        else throw new Error(`Unknown argument: ${a}`);
    }
    return out;
}

const positive = (v) => v !== null && v !== undefined && Number(v) > 0;

/** Walk closed accounts in id order, in batches, and report those that hold something. */
async function buildReport(prisma, { limit = Infinity, now = new Date() } = {}) {
    const rows = [];
    let scanned = 0;
    let cursor = 0;
    for (;;) {
        const users = await prisma.user.findMany({
            where: { isDeleted: true, id: { gt: cursor } },
            orderBy: { id: 'asc' },
            take: BATCH,
            select: { id: true, ...Object.fromEntries(BALANCE_COLUMNS.map((c) => [c, true])) },
        });
        if (!users.length) break;
        for (const u of users) {
            cursor = u.id;
            scanned += 1;
            const balances = {};
            for (const c of BALANCE_COLUMNS) if (positive(u[c])) balances[c] = String(u[c]);
            const blockers = (await computeBlockers(prisma, u.id, { now })).filter((b) => b.code !== 'STAFF_ACCOUNT' && b.code !== 'ACCOUNT_RESTRICTED');
            if (Object.keys(balances).length || blockers.length) {
                rows.push({ userId: u.id, balances, blockers: blockers.map((b) => ({ code: b.code, count: b.count ?? null })) });
                if (rows.length >= limit) return { summary: { scanned, holding: rows.length, truncated: true }, rows };
            }
        }
    }
    return { summary: { scanned, holding: rows.length, truncated: false }, rows };
}

async function main() {
    let args;
    try { args = parseArgs(process.argv.slice(2), process.env); } catch (err) { console.error(err.message); return 2; }
    if (!args.url) {
        console.error('Say which database to read: ACCOUNT_DELETION_REPORT_DATABASE_URL=... or --url ... (DATABASE_URL is deliberately not used).');
        return 2;
    }
    const { PrismaClient } = require('@prisma/client');
    const prisma = new PrismaClient({ datasourceUrl: args.url, log: ['error'] });
    try {
        const { summary, rows } = await buildReport(prisma, args);
        console.log('Closed accounts that still hold something (read-only):');
        console.log(JSON.stringify(summary, null, 2));
        for (const r of rows) console.log(`user=${r.userId}\tbalances=${JSON.stringify(r.balances)}\topen=[${r.blockers.map((b) => b.code).join(',')}]`);
        if (args.json) fs.writeFileSync(args.json, JSON.stringify({ summary, rows }, null, 2));
        return rows.length ? 1 : 0;
    } catch (err) {
        console.error('Could not complete the report:', err && err.message);
        return 2;
    } finally {
        await prisma.$disconnect().catch(() => {});
    }
}

if (require.main === module) main().then((code) => process.exit(code));

module.exports = { buildReport, parseArgs, BALANCE_COLUMNS };
