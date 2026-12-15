#!/usr/bin/env node
// Idempotent additive installer for the early-access tables (15 Dec 2026):
// EarlyAccessSignup and LaunchEditionSetting.
//
// PROVISIONING CONTRACT (DEPLOY_RUNBOOK.md): production DDL is deployed
// EXCLUSIVELY by the overlay installers of `npm run release`; this one is a
// release step and runs in both CI lanes. It is not run at boot. The tables
// are created with the exact shape `prisma db push` renders from
// prisma/schema.prisma (the DDL lives in infra/lib/earlyAccessDdl.js, the same
// text as prisma/migrations/20261215100000_early_access_waitlist), so the
// db-push path (disposable dev/test + CI) and the release chain converge on the
// same structure.
//
// Idempotent: safe to re-run on every release. FAIL-CLOSED on drift: a missing
// table, column or index aborts with a clear error.

const { PrismaClient } = require('@prisma/client');
const { EARLY_ACCESS_DDL, EARLY_ACCESS_TABLES } = require('./lib/earlyAccessDdl');

// Columns each table must have, in table order (the db-push render).
const EXPECTED_COLUMNS = Object.freeze({
    EarlyAccessSignup: ['id', 'feature', 'userId', 'contactKey', 'email', 'phone', 'createdAt'],
    LaunchEditionSetting: ['id', 'launchEdition', 'lockedFeatures', 'updatedById', 'updatedAt'],
});

const REQUIRED_INDEXES = Object.freeze([
    'EarlyAccessSignup_userId_feature_key',
    'EarlyAccessSignup_contactKey_feature_key',
]);

const COLUMNS_SQL = `
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
   ORDER BY table_name, ordinal_position`;

const INDEXES_SQL = `
  SELECT indexname FROM pg_indexes
   WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) AND indexdef LIKE '%UNIQUE%'`;

async function installEarlyAccessOverlay(prisma) {
    for (const statement of EARLY_ACCESS_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }

    const problems = [];
    const columns = await prisma.$queryRawUnsafe(COLUMNS_SQL, EARLY_ACCESS_TABLES.slice());
    for (const table of EARLY_ACCESS_TABLES) {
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

    if (problems.length) throw new Error('early access drift: ' + problems.join('; '));
    return { ok: 1, failed: 0 };
}

async function main() {
    const prisma = new PrismaClient();
    try {
        const result = await installEarlyAccessOverlay(prisma);
        // eslint-disable-next-line no-console
        console.log('[install-early-access-overlay] ok');
        return result;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-early-access-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installEarlyAccessOverlay, EXPECTED_COLUMNS, REQUIRED_INDEXES };
