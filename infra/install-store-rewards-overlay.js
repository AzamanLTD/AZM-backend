#!/usr/bin/env node
// Idempotent additive installer for the store rewards tables (phase A, 14 Dec
// 2026): StoreRewardLimits, StoreRewardProgram, StoreRewardRule, StoreReward,
// StoreRewardGrant, StoreRewardEvent, StoreRewardDraw, StoreRewardPreference.
//
// PROVISIONING CONTRACT (DEPLOY_RUNBOOK.md): production DDL is deployed
// EXCLUSIVELY by the overlay installers of `npm run release`; this one is a
// release step and runs in both CI lanes. It is not run at boot. The tables
// are created with the exact shape `prisma db push` renders from
// prisma/schema.prisma (the DDL lives in infra/lib/storeRewardsDdl.js, the
// same text as prisma/migrations/20261214140000_store_rewards), so the db-push
// path (disposable dev/test + CI) and the release chain converge on the same
// structure.
//
// Idempotent: safe to re-run on every release. FAIL-CLOSED on drift: a missing
// table, column or index aborts with a clear error.

const { PrismaClient } = require('@prisma/client');
const { STORE_REWARDS_DDL, STORE_REWARDS_TABLES } = require('./lib/storeRewardsDdl');

// Columns each table must have, in table order (the db-push render).
const EXPECTED_COLUMNS = Object.freeze({
    StoreRewardLimits: ['id', 'killSwitch', 'requireKybVerified', 'maxPercentOff', 'maxRewardValueCedi', 'minOrderCedi',
        'minThreshold', 'maxThreshold', 'maxGraceUnits', 'minValidDays', 'maxValidDays', 'maxRewardsPerProgram',
        'maxRulesPerProgram', 'maxGrantsPerCustomerPerWeek', 'maxRedemptionsPerCustomerPerDay', 'drawEntryCapPerCustomer',
        'drawCooloffDays', 'drawMonthlyWinCap', 'maxDrawWinnersPerWeek', 'maxDrawWeeklyBudgetCedi', 'codeTtlMinutes',
        'updatedById', 'updatedAt'],
    StoreRewardProgram: ['id', 'businessProfileId', 'enabled', 'timezone', 'startsAt', 'endsAt', 'termsText', 'version',
        'drawEnabled', 'drawWeeklyBudgetCedi', 'drawWinnersPerWeek', 'createdAt', 'updatedAt'],
    StoreRewardRule: ['id', 'programId', 'kind', 'threshold', 'thresholdCedi', 'streakUnit', 'graceUnits', 'rewardId',
        'repeatable', 'cooldownDays', 'countFrom', 'status', 'createdAt', 'updatedAt'],
    StoreReward: ['id', 'programId', 'type', 'title', 'description', 'percentOff', 'amountOffCedi', 'minSpendCedi',
        'productId', 'itemName', 'bundleItems', 'bundlePriceCedi', 'faceValueCedi', 'validDays', 'totalIssueCap',
        'perCustomerCap', 'issuedCount', 'drawPrize', 'status', 'createdAt', 'updatedAt'],
    StoreRewardGrant: ['id', 'programId', 'businessProfileId', 'userId', 'rewardId', 'ruleId', 'drawId', 'source',
        'idempotencyKey', 'programVersion', 'faceValueCedi', 'status', 'grantedAt', 'expiresAt', 'codeHash',
        'codeExpiresAt', 'redeemedAt', 'redeemedByUserId', 'redeemedOrderId', 'redemptionKey', 'discountCedi',
        'revokedAt', 'revokedReason', 'createdAt'],
    StoreRewardEvent: ['id', 'businessProfileId', 'userId', 'actorUserId', 'type', 'grantId', 'drawId', 'detail', 'createdAt'],
    StoreRewardDraw: ['id', 'businessProfileId', 'weekKey', 'weekStart', 'weekEnd', 'status', 'skipReason', 'algorithm',
        'seed', 'seedCommitment', 'entries', 'winners', 'budgetCedi', 'spentCedi', 'triggeredById', 'createdAt'],
    StoreRewardPreference: ['userId', 'nameInDraw', 'notify', 'updatedAt'],
});

const REQUIRED_INDEXES = Object.freeze([
    'StoreRewardProgram_businessProfileId_key',
    'StoreRewardGrant_idempotencyKey_key',
    'StoreRewardGrant_codeHash_key',
    'StoreRewardGrant_businessProfileId_redemptionKey_key',
    'StoreRewardDraw_businessProfileId_weekKey_key',
]);

const COLUMNS_SQL = `
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
   ORDER BY table_name, ordinal_position`;

const INDEXES_SQL = `
  SELECT indexname FROM pg_indexes
   WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) AND indexdef LIKE '%UNIQUE%'`;

async function installStoreRewardsOverlay(prisma) {
    for (const statement of STORE_REWARDS_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }

    const problems = [];
    const columns = await prisma.$queryRawUnsafe(COLUMNS_SQL, STORE_REWARDS_TABLES.slice());
    for (const table of STORE_REWARDS_TABLES) {
        const have = columns.filter((c) => c.table_name === table).map((c) => c.column_name);
        const want = EXPECTED_COLUMNS[table];
        if (!have.length) { problems.push(`${table} is missing`); continue; }
        const missing = want.filter((c) => !have.includes(c));
        if (missing.length) problems.push(`${table} lacks column(s) ${missing.join(', ')}`);
    }
    const indexes = await prisma.$queryRawUnsafe(INDEXES_SQL, REQUIRED_INDEXES.slice());
    const haveIndexes = indexes.map((r) => r.indexname);
    for (const name of REQUIRED_INDEXES) {
        if (!haveIndexes.includes(name)) problems.push(`missing unique index ${name}`);
    }

    if (problems.length) throw new Error('store rewards drift: ' + problems.join('; '));
    return { ok: 1, failed: 0 };
}

async function main() {
    const prisma = new PrismaClient();
    try {
        const result = await installStoreRewardsOverlay(prisma);
        // eslint-disable-next-line no-console
        console.log('[install-store-rewards-overlay] ok');
        return result;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-store-rewards-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installStoreRewardsOverlay, EXPECTED_COLUMNS, REQUIRED_INDEXES };
