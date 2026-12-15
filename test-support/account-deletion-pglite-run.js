// Driver for __tests__/accountDeletion.schema.test.js. Runs in its own Node
// process because PGlite loads its engine with a dynamic import that Jest's
// module sandbox refuses without --experimental-vm-modules. Applies the
// account-deletion migration (twice) and the installer's statements to an
// in-memory PostgreSQL that has only a stand-in "User" table, then reports what
// it found as one JSON object. Never touches a real database: PGlite is
// Postgres in memory.
'use strict';
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { ACCOUNT_DELETION_DDL } = require('../infra/lib/accountDeletionDdl');

const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261215120000_account_deletion', 'migration.sql');

(async () => {
    const db = new PGlite();
    const out = {};
    // A stand-in "User": the real one has hundreds of columns; the guard reads only these.
    await db.exec(`CREATE TABLE "User" (
        "id" INTEGER NOT NULL, "username" TEXT, "email" TEXT, "isDeleted" BOOLEAN NOT NULL DEFAULT false,
        "availableBalance" DECIMAL(20,8) NOT NULL DEFAULT 0, "vendorUnallocatedBalance" DECIMAL(20,8) NOT NULL DEFAULT 0,
        "escrowLockedBalance" DECIMAL(20,8) NOT NULL DEFAULT 0, "disputeEscrowBalance" DECIMAL(20,8) NOT NULL DEFAULT 0,
        "nativeGhsBalance" DECIMAL(20,8) NOT NULL DEFAULT 0, "azmBalance" DECIMAL(20,8) NOT NULL DEFAULT 0,
        CONSTRAINT "User_pkey" PRIMARY KEY ("id"));
        INSERT INTO "User" ("id","username") VALUES (7,'ama'), (8,'kofi');`);
    const userBefore = (await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = '"User"'::regclass`)).rows[0].n;

    // 1. The migration file, as the owner would apply it. 2. Again: a no-op. 3. The installer's statements on top.
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    for (const s of ACCOUNT_DELETION_DDL) await db.exec(s);

    out.columns = (await db.query(`SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS n
        FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('AccountDeletionRequest','AccountDeletionSetting','UnresolvedInboundFund') ORDER BY table_name, ordinal_position`)).rows;
    out.uniqueIndexes = (await db.query(`SELECT indexname AS n FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('AccountDeletionRequest','UnresolvedInboundFund') AND indexdef LIKE '%UNIQUE%' ORDER BY indexname`)).rows.map((r) => r.n);
    out.indexes = (await db.query(`SELECT indexname AS n FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('AccountDeletionRequest','UnresolvedInboundFund') ORDER BY indexname`)).rows.map((r) => r.n);
    out.foreignKeys = (await db.query(`SELECT con.conname AS n FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid WHERE con.contype = 'f' AND cl.relname IN ('AccountDeletionRequest','AccountDeletionSetting','UnresolvedInboundFund')`)).rows.map((r) => r.n);
    out.userConstraintsUnchanged = userBefore === (await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = '"User"'::regclass`)).rows[0].n;
    out.userRowsUnchanged = (await db.query(`SELECT count(*)::int AS n FROM "User"`)).rows[0].n === 2
        && (await db.query(`SELECT count(*)::int AS n FROM "User" WHERE "availableBalance" = 0 AND "isDeleted" = false`)).rows[0].n === 2;

    // The guard on "User": one trigger after applying everything three times, and its behaviour.
    out.triggerCount = (await db.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'accountDeletionRefuseCredit' AND NOT tgisinternal`)).rows[0].n;
    const tryUpdate = (sql) => db.query(sql).then(() => 'ok', (e) => e.message);
    const cols = ['availableBalance', 'vendorUnallocatedBalance', 'escrowLockedBalance', 'disputeEscrowBalance', 'nativeGhsBalance', 'azmBalance'];
    out.guard = { liveCredit: {}, erasedCredit: {} };
    for (const c of cols) out.guard.liveCredit[c] = await tryUpdate(`UPDATE "User" SET "${c}" = "${c}" + 5 WHERE id = 7`);
    await db.query(`UPDATE "User" SET "isDeleted" = true, "email" = 'ER-x@azaman.deleted' WHERE id = 8`); // the erasure itself is allowed
    for (const c of cols) out.guard.erasedCredit[c] = await tryUpdate(`UPDATE "User" SET "${c}" = "${c}" + 1 WHERE id = 8`);
    out.guard.erasedSameValue = await tryUpdate(`UPDATE "User" SET "availableBalance" = 0 WHERE id = 8`);
    out.guard.erasedDebit = await tryUpdate(`UPDATE "User" SET "azmBalance" = 0, "availableBalance" = "availableBalance" - 0 WHERE id = 8`);
    out.guard.erasedOtherColumn = await tryUpdate(`UPDATE "User" SET "username" = 'deleted_x' WHERE id = 8`);
    out.guard.erasedBalanceAfter = (await db.query(`SELECT "availableBalance"::text AS a FROM "User" WHERE id = 8`)).rows[0].a;
    out.guard.liveStillWorks = await tryUpdate(`UPDATE "User" SET "availableBalance" = "availableBalance" + 1 WHERE id = 7`);

    // A bare insert carries the column defaults.
    await db.query(`INSERT INTO "AccountDeletionSetting" ("id", "updatedAt") VALUES (1, now())`);
    out.settingRow = (await db.query(`SELECT * FROM "AccountDeletionSetting" WHERE id = 1`)).rows[0];

    const add = (id, userId, activeKey, ref, status = 'PENDING') => db.query(
        `INSERT INTO "AccountDeletionRequest" ("id","userId","activeKey","erasureRef","status","scheduledFor","updatedAt") VALUES ($1,$2,$3,$4,$5, now(), now())`,
        [id, userId, activeKey, ref, status]);
    await add('r1', 7, '7', 'ER-1');
    out.secondOpenForSameUser = await add('r2', 7, '7', 'ER-2').then(() => 'accepted', (e) => e.message);
    out.openForOtherUser = await add('r3', 8, '8', 'ER-3').then(() => 'accepted', (e) => e.message);
    out.closedRowsForSameUser = [
        await add('r4', 7, null, 'ER-4', 'CANCELLED').then(() => 'accepted', (e) => e.message),
        await add('r5', 7, null, 'ER-5', 'CANCELLED').then(() => 'accepted', (e) => e.message),
        await add('r6', 7, null, 'ER-6', 'COMPLETED').then(() => 'accepted', (e) => e.message),
    ];
    out.sameErasureRef = await add('r7', 8, null, 'ER-4', 'CANCELLED').then(() => 'accepted', (e) => e.message);
    // No foreign key: a request outlives anything that happens to the user row, and nothing here locks "User".
    out.requestForMissingUser = await add('r8', 999, '999', 'ER-8').then(() => 'accepted', (e) => e.message);
    out.rowDefaults = (await db.query(`SELECT "status","attempts","nextAttemptAt","lastBlockers","summary" FROM "AccountDeletionRequest" WHERE id = 'r1'`)).rows[0];
    const fundIns = (ref) => db.query(`INSERT INTO "UnresolvedInboundFund" ("id","userId","source","providerRef","amount","currency","updatedAt") VALUES ($1, 8, 'TATUM_CRYPTO', $2, 5, 'USDC', now())`, [`f-${ref}-${Math.random()}`, ref]);
    await fundIns('0xa');
    out.sameProviderRef = await fundIns('0xa').then(() => 'accepted', (e) => e.message);
    out.otherOutput = await db.query(`INSERT INTO "UnresolvedInboundFund" ("id","userId","source","providerRef","outputRef","amount","currency","updatedAt") VALUES ('f-out-1', 8, 'TATUM_CRYPTO', '0xa', '1', 5, 'USDC', now())`).then(() => 'accepted', (e) => e.message);
    out.otherProviderRef = await fundIns('0xb').then(() => 'accepted', (e) => e.message);
    out.fundDefaults = (await db.query(`SELECT "status", "note", "resolvedAt" FROM "UnresolvedInboundFund" LIMIT 1`)).rows[0];
    out.counts = (await db.query(`SELECT count(*)::int AS n FROM "AccountDeletionRequest"`)).rows[0].n;
    await db.close();
    process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
