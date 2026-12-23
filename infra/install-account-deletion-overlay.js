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
const { TABLE_DDL, GUARD_DDL, ACCOUNT_DELETION_TABLES, EXPECTED_COLUMNS, REQUIRED_INDEXES } = require('./lib/accountDeletionDdl');

// The guard trigger needs a lock on "User", the busiest table. Waiting for it would queue every login
// and balance write behind the install, so each guard statement runs in its OWN transaction with
// SET LOCAL timeouts (a plain SET would not follow the next statement onto another pooled connection).
// If the lock is not free in time the install stops with nothing changed and a message saying to run it
// again at a quiet moment. Nothing is retried in a loop: a person re-runs it (it is safe to re-run).
const LOCK_TIMEOUT = '5s';
const STATEMENT_TIMEOUT = '30s';

function isLockFailure(err) {
    const text = [err && err.message, err && err.code, err && err.meta && err.meta.code, err && err.meta && err.meta.message].filter(Boolean).join(' ');
    return /55P03|57014|lock timeout|could not obtain lock|canceling statement due to (lock|statement) timeout/i.test(text);
}

async function runGuardStatement(prisma, statement) {
    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
            await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
            await tx.$executeRawUnsafe(statement);
        }, { timeout: 60000, maxWait: 10000 });
    } catch (err) {
        if (isLockFailure(err)) {
            throw new Error('the account-deletion guard could not get its lock on "User" within ' + LOCK_TIMEOUT + ' (a long transaction is open). Nothing was changed. Run the release step again at a quiet moment; it is safe to re-run.');
        }
        throw err;
    }
}

const COLUMNS_SQL = `
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
   ORDER BY table_name, ordinal_position`;

const INDEXES_SQL = `
  SELECT indexname FROM pg_indexes
   WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) AND indexdef LIKE '%UNIQUE%'`;

async function installAccountDeletionOverlay(prisma) {
    for (const statement of TABLE_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }
    for (const statement of GUARD_DDL) {
        await runGuardStatement(prisma, statement);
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

module.exports = { installAccountDeletionOverlay, EXPECTED_COLUMNS, REQUIRED_INDEXES, isLockFailure, LOCK_TIMEOUT, STATEMENT_TIMEOUT };
