// Driver for __tests__/storeRewards.schema.test.js. Runs in its own Node
// process because PGlite loads its engine with a dynamic import that Jest's
// module sandbox refuses without --experimental-vm-modules. Applies the store
// rewards migration (twice) to an in-memory PostgreSQL that has only a stand-in
// "BusinessProfile" table, then reports what it found as one JSON object.
// Never touches a real database: PGlite is Postgres in memory.
'use strict';
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { STORE_REWARDS_DDL } = require('../infra/lib/storeRewardsDdl');
const { STORE_REWARDS_APPLY_DDL } = require('../infra/lib/storeRewardsApplyDdl');

const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261214140000_store_rewards', 'migration.sql');
const APPLY_MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261214180000_store_rewards_apply_at_checkout', 'migration.sql');

(async () => {
    const db = new PGlite();
    const out = {};
    await db.exec('CREATE TABLE "BusinessProfile" ("id" TEXT NOT NULL, CONSTRAINT "BusinessProfile_pkey" PRIMARY KEY ("id")); INSERT INTO "BusinessProfile" ("id") VALUES (\'biz-1\');');

    // 1. The migration file, as the owner would apply it.
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    // 2. Again: it must change nothing and not fail.
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    // 3. The installer's statements, one at a time, on top: also a no-op.
    for (const s of STORE_REWARDS_DDL) await db.exec(s);
    // 4. Phase C, on top of phase A: the migration twice, then the installer's statements. Also no-ops the second time.
    await db.exec(fs.readFileSync(APPLY_MIGRATION, 'utf8'));
    await db.exec(fs.readFileSync(APPLY_MIGRATION, 'utf8'));
    for (const s of STORE_REWARDS_APPLY_DDL) await db.exec(s);

    out.columns = (await db.query(`SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS n, column_default AS def
        FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE 'StoreReward%' ORDER BY table_name, ordinal_position`)).rows;
    out.uniqueIndexes = (await db.query(`SELECT indexname AS n FROM pg_indexes WHERE schemaname = current_schema() AND tablename LIKE 'StoreReward%' AND indexdef LIKE '%UNIQUE%' ORDER BY indexname`)).rows.map((r) => r.n);
    out.foreignKeys = (await db.query(`SELECT con.conname AS n FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid WHERE con.contype = 'f' AND cl.relname LIKE 'StoreReward%' ORDER BY con.conname`)).rows.map((r) => r.n);

    // The row a bare insert makes carries the column defaults.
    await db.query(`INSERT INTO "StoreRewardLimits" ("id", "updatedAt") VALUES (1, now())`);
    out.limitsRow = (await db.query(`SELECT * FROM "StoreRewardLimits" WHERE id = 1`)).rows[0];

    // Constraints do their job: a duplicate idempotency key and a duplicate redemption key are refused.
    await db.query(`INSERT INTO "StoreRewardProgram" ("id","businessProfileId","updatedAt") VALUES ('p1','biz-1', now())`);
    const grant = (id, key, redemption) => db.query(
        `INSERT INTO "StoreRewardGrant" ("id","programId","businessProfileId","userId","rewardId","idempotencyKey","programVersion","faceValueCedi","expiresAt","redemptionKey")
         VALUES ($1,'p1','biz-1',7,'r1',$2,1,5.00,now(),$3)`, [id, key, redemption]);
    await grant('g1', 'k1', 'till-1');
    out.duplicateKey = await grant('g2', 'k1', null).then(() => 'accepted', (e) => e.message);
    out.duplicateRedemption = await grant('g3', 'k3', 'till-1').then(() => 'accepted', (e) => e.message);
    out.twoNullRedemptions = await grant('g4', 'k4', null).then(() => grant('g5', 'k5', null)).then(() => 'accepted', (e) => e.message);
    out.orphanProgram = await db.query(`INSERT INTO "StoreRewardProgram" ("id","businessProfileId","updatedAt") VALUES ('p2','nobody', now())`).then(() => 'accepted', (e) => e.message);
    out.secondProgramSameBusiness = await db.query(`INSERT INTO "StoreRewardProgram" ("id","businessProfileId","updatedAt") VALUES ('p3','biz-1', now())`).then(() => 'accepted', (e) => e.message);
    // Phase C: one voucher per order, a key once per customer, and unset values never collide.
    const reserve = (id, order, key, user = 7) => db.query(
        `INSERT INTO "StoreRewardGrant" ("id","programId","businessProfileId","userId","rewardId","idempotencyKey","programVersion","faceValueCedi","expiresAt","reservedOrderId","reservedAt","reservedDiscountGhs","reservationKey")
         VALUES ($1,'p1','biz-1',$4,'r1',$5,1,5.00,now(),$2,now(),2.50,$3)`, [id, order, key, user, `idem-${id}`]);
    await reserve('c1', 'ord-1', 'key-1');
    out.sameOrderTwice = await reserve('c2', 'ord-1', 'key-2').then(() => 'accepted', (e) => e.message);
    out.sameKeySameUser = await reserve('c3', 'ord-3', 'key-1').then(() => 'accepted', (e) => e.message);
    out.sameKeyOtherUser = await reserve('c4', 'ord-4', 'key-1', 8).then(() => 'accepted', (e) => e.message);
    out.twoUnreserved = await db.query(`INSERT INTO "StoreRewardGrant" ("id","programId","businessProfileId","userId","rewardId","idempotencyKey","programVersion","faceValueCedi","expiresAt") VALUES ('c5','p1','biz-1',7,'r1','c5',1,5.00,now()),('c6','p1','biz-1',7,'r1','c6',1,5.00,now())`).then(() => 'accepted', (e) => e.message);
    out.reservedMoney = (await db.query(`SELECT "reservedDiscountGhs"::text AS v FROM "StoreRewardGrant" WHERE id = 'c1'`)).rows[0].v;
    await db.query(`DELETE FROM "BusinessProfile" WHERE id = 'biz-1'`);
    out.afterBusinessDelete = (await db.query(`SELECT (SELECT count(*) FROM "StoreRewardProgram")::int AS programs, (SELECT count(*) FROM "StoreRewardGrant")::int AS grants`)).rows[0];
    await db.close();
    process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
