#!/usr/bin/env node
// Additive installer for the account-deletion tables (15 Dec 2026):
// AccountDeletionRequest and AccountDeletionSetting.
//
// PROVISIONING CONTRACT (DEPLOY_RUNBOOK.md): production DDL is deployed
// EXCLUSIVELY by the overlay installers of `npm run release`; this one is a
// release step and runs in both CI lanes. It is not run at boot. The tables
// are created with the exact shape `prisma db push` renders from
// prisma/schema.prisma (the DDL lives in infra/lib/accountDeletionDdl.js, the
// same text as prisma/migrations/20261215120000_account_deletion), so the
// db-push path (disposable dev/test + CI) and the release chain converge on the
// same structure.
//
// Safe to re-run on every release: every statement checks first, and no
// existing table is touched. FAIL-CLOSED on drift: a missing table, column or
// index aborts with a clear error.

const { PrismaClient } = require('@prisma/client');
const { ACCOUNT_DELETION_DDL, ACCOUNT_DELETION_TABLES } = require('./lib/accountDeletionDdl');

// Columns each table must have, in table order (the db-push render).
const EXPECTED_COLUMNS = Object.freeze({
    AccountDeletionRequest: [
        'id', 'userId', 'activeKey', 'erasureRef', 'status', 'reasonCode', 'requestedAt', 'scheduledFor',
        'nextAttemptAt', 'attempts', 'lastError', 'lastBlockers', 'lastCheckedAt', 'dryRunReport',
        'processingStartedAt', 'cancelledAt', 'completedAt', 'summary', 'forfeitAcknowledgedAt', 'forfeitSnapshot', 'createdAt', 'updatedAt',
    ],
    AccountDeletionSetting: ['id', 'enabled', 'dryRun', 'graceDays', 'armedById', 'armedAt', 'updatedById', 'updatedAt'],
    UnresolvedInboundFund: ['id', 'userId', 'source', 'providerRef', 'amount', 'currency', 'status', 'note', 'resolvedAt', 'resolvedById', 'createdAt', 'updatedAt'],
});

const REQUIRED_INDEXES = Object.freeze([
    'AccountDeletionRequest_activeKey_key',
    'AccountDeletionRequest_erasureRef_key',
    'UnresolvedInboundFund_source_providerRef_key',
]);

const COLUMNS_SQL = `
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
   ORDER BY table_name, ordinal_position`;

const INDEXES_SQL = `
  SELECT indexname FROM pg_indexes
   WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) AND indexdef LIKE '%UNIQUE%'`;

async function installAccountDeletionOverlay(prisma) {
    for (const statement of ACCOUNT_DELETION_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }

    const problems = [];
    const columns = await prisma.$queryRawUnsafe(COLUMNS_SQL, ACCOUNT_DELETION_TABLES.slice());
    for (const table of ACCOUNT_DELETION_TABLES) {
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

    if (problems.length) throw new Error('account deletion drift: ' + problems.join('; '));
    return { ok: 1, failed: 0 };
}

async function main() {
    const prisma = new PrismaClient();
    try {
        const result = await installAccountDeletionOverlay(prisma);
        // eslint-disable-next-line no-console
        console.log('[install-account-deletion-overlay] ok');
        return result;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-account-deletion-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installAccountDeletionOverlay, EXPECTED_COLUMNS, REQUIRED_INDEXES };
