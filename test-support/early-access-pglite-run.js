// Driver for __tests__/earlyAccess.schema.test.js. Runs in its own Node process
// because PGlite loads its engine with a dynamic import that Jest's module
// sandbox refuses without --experimental-vm-modules. Applies the early-access
// migration (twice) to an in-memory PostgreSQL that has only a stand-in "User"
// table, then reports what it found as one JSON object. Never touches a real
// database: PGlite is Postgres in memory.
'use strict';
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { EARLY_ACCESS_DDL } = require('../infra/lib/earlyAccessDdl');

const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261215100000_early_access_waitlist', 'migration.sql');
const PHASE_MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261225130000_money_phase', 'migration.sql');

(async () => {
    const db = new PGlite();
    const out = {};
    await db.exec('CREATE TABLE "User" ("id" INTEGER NOT NULL, CONSTRAINT "User_pkey" PRIMARY KEY ("id")); INSERT INTO "User" ("id") VALUES (7), (8);');

    // 1. The migration file, as the owner would apply it. 2. Again: a no-op. 3. The installer's statements on top.
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    for (const s of EARLY_ACCESS_DDL) await db.exec(s);
    // 4. What was added to these tables since, as the app schema installer does later in a release.
    await db.exec(fs.readFileSync(PHASE_MIGRATION, 'utf8'));
    for (const s of EARLY_ACCESS_DDL) await db.exec(s);

    out.columns = (await db.query(`SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS n
        FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('EarlyAccessSignup','LaunchEditionSetting') ORDER BY table_name, ordinal_position`)).rows;
    out.uniqueIndexes = (await db.query(`SELECT indexname AS n FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'EarlyAccessSignup' AND indexdef LIKE '%UNIQUE%' ORDER BY indexname`)).rows.map((r) => r.n);
    out.indexes = (await db.query(`SELECT indexname AS n FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'EarlyAccessSignup' ORDER BY indexname`)).rows.map((r) => r.n);
    out.foreignKeys = (await db.query(`SELECT con.conname AS n FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid WHERE con.contype = 'f' AND cl.relname = 'EarlyAccessSignup'`)).rows.map((r) => r.n);

    // The row a bare insert makes carries the column defaults.
    await db.query(`INSERT INTO "LaunchEditionSetting" ("id", "updatedAt") VALUES (1, now())`);
    out.settingRow = (await db.query(`SELECT * FROM "LaunchEditionSetting" WHERE id = 1`)).rows[0];
    out.moneyPhases = {};
    for (const n of [0, 1, 2, 3, 4]) out.moneyPhases[n] = await db.query('UPDATE "LaunchEditionSetting" SET "moneyPhase" = $1 WHERE id = 1', [n]).then(() => 'accepted', () => 'refused');

    const add = (id, feature, userId, contactKey) => db.query(
        `INSERT INTO "EarlyAccessSignup" ("id","feature","userId","contactKey") VALUES ($1,$2,$3,$4)`, [id, feature, userId, contactKey]);
    await add('a1', 'save', 7, null);
    out.sameUserSameFeature = await add('a2', 'save', 7, null).then(() => 'accepted', (e) => e.message);
    out.sameUserOtherFeature = await add('a3', 'send', 7, null).then(() => 'accepted', (e) => e.message);
    out.otherUserSameFeature = await add('a4', 'save', 8, null).then(() => 'accepted', (e) => e.message);
    await add('c1', 'save', null, 'e:ama@example.com');
    out.sameContactSameFeature = await add('c2', 'save', null, 'e:ama@example.com').then(() => 'accepted', (e) => e.message);
    out.sameContactOtherFeature = await add('c3', 'send', null, 'e:ama@example.com').then(() => 'accepted', (e) => e.message);
    out.orphanUser = await add('o1', 'save', 999, null).then(() => 'accepted', (e) => e.message);
    out.beforeUserDelete = (await db.query(`SELECT count(*)::int AS n FROM "EarlyAccessSignup" WHERE "userId" = 7`)).rows[0].n;
    await db.query(`DELETE FROM "User" WHERE id = 7`);
    out.afterUserDelete = {
        user7: (await db.query(`SELECT count(*)::int AS n FROM "EarlyAccessSignup" WHERE "userId" = 7`)).rows[0].n,
        others: (await db.query(`SELECT count(*)::int AS n FROM "EarlyAccessSignup"`)).rows[0].n,
    };
    await db.close();
    process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
