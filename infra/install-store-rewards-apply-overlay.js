#!/usr/bin/env node
// Idempotent additive installer for store rewards phase C (14 Dec 2026): the
// four reservation columns on "StoreRewardGrant" and their two unique indexes,
// so a voucher can be applied to one unpaid order at checkout.
//
// PROVISIONING CONTRACT (DEPLOY_RUNBOOK.md): production DDL is deployed
// EXCLUSIVELY by the overlay installers of `npm run release`; this one is a
// release step and runs in both CI lanes. It is not run at boot. It MUST run
// after infra/install-store-rewards-overlay.js, which creates the table it
// extends. The statements live in infra/lib/storeRewardsApplyDdl.js, the same
// text as prisma/migrations/20261214180000_store_rewards_apply_at_checkout.
//
// Idempotent: safe to re-run on every release. FAIL-CLOSED on drift: a missing
// column or index aborts with a clear error.

const { PrismaClient } = require('@prisma/client');
const { STORE_REWARDS_APPLY_DDL, STORE_REWARDS_APPLY_TABLE, STORE_REWARDS_APPLY_COLUMNS } = require('./lib/storeRewardsApplyDdl');

const REQUIRED_INDEXES = Object.freeze([
    'StoreRewardGrant_reservedOrderId_key',
    'StoreRewardGrant_userId_reservationKey_key',
]);

const COLUMNS_SQL = `
  SELECT column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = $1`;

const INDEXES_SQL = `
  SELECT indexname FROM pg_indexes
   WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) AND indexdef LIKE '%UNIQUE%'`;

async function installStoreRewardsApplyOverlay(prisma) {
    for (const statement of STORE_REWARDS_APPLY_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }

    const problems = [];
    const columns = await prisma.$queryRawUnsafe(COLUMNS_SQL, STORE_REWARDS_APPLY_TABLE);
    const have = columns.map((c) => c.column_name);
    if (!have.length) problems.push(`${STORE_REWARDS_APPLY_TABLE} is missing (run install-store-rewards-overlay first)`);
    else {
        const missing = STORE_REWARDS_APPLY_COLUMNS.filter((c) => !have.includes(c));
        if (missing.length) problems.push(`${STORE_REWARDS_APPLY_TABLE} lacks column(s) ${missing.join(', ')}`);
    }
    const indexes = await prisma.$queryRawUnsafe(INDEXES_SQL, REQUIRED_INDEXES.slice());
    const haveIndexes = indexes.map((r) => r.indexname);
    for (const name of REQUIRED_INDEXES) {
        if (!haveIndexes.includes(name)) problems.push(`missing unique index ${name}`);
    }

    if (problems.length) throw new Error('store rewards apply drift: ' + problems.join('; '));
    return { ok: 1, failed: 0 };
}

async function main() {
    const prisma = new PrismaClient();
    try {
        const result = await installStoreRewardsApplyOverlay(prisma);
        // eslint-disable-next-line no-console
        console.log('[install-store-rewards-apply-overlay] ok');
        return result;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-store-rewards-apply-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installStoreRewardsApplyOverlay, REQUIRED_INDEXES };
