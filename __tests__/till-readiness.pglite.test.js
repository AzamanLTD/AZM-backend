'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

test('the read-only till gate checks actual migration structure in the selected schema', () => {
    // Run the WebAssembly engine in its own Node process, outside the Jest VM.
    const run = async () => {
        const { PGlite } = require('@electric-sql/pglite');
        const read = file => require('node:fs').readFileSync(file, 'utf8');
        let db = new PGlite();
        const sql = read('infra/check-till-readiness.sql');
        const missing = async () => {
            await db.exec('BEGIN READ ONLY');
            const { rows } = await db.query(sql);
            await db.exec('ROLLBACK');
            if (rows.length !== 45 || new Set(rows.map(r => r.guard_name)).size !== 45) throw Error('Incomplete checks');
            return rows.filter(r => r.ready !== true).map(r => r.guard_name);
        };
        try {
            const empty = await missing();
            await db.exec(`
                CREATE TABLE "BusinessOrderItem" (id text PRIMARY KEY);
                CREATE TABLE "PresenceSession" (id text PRIMARY KEY);
                CREATE TABLE "TillBasket" (id text PRIMARY KEY);
                CREATE TABLE "BusinessProfile" (id text PRIMARY KEY);
                CREATE TABLE "StockTransferAction" ("businessProfileId" text, "requestId" varchar(100),
                    PRIMARY KEY ("businessProfileId", "requestId"));
            `);
            // The old app can still read and write its original columns. A
            // backup taken before the batch must also exclude later writes.
            await db.exec(`INSERT INTO "TillBasket" (id) VALUES ('before')`);
            const baskets = async () => (await db.query('SELECT id FROM "TillBasket" ORDER BY id')).rows.map(row => row.id);
            const backup = await db.dumpDataDir('none');
            const migrate = async (inspect = false) => {
                const remaining = [];
                for (const migration of ['20270106140000_till_nearby', '20270106150000_shop_unit_receipts', '20270106160000_shop_transfer_units', '20270106170000_shop_sale_units']) {
                    await db.exec(read('prisma/migrations/' + migration + '/migration.sql'));
                    if (inspect) remaining.push((await missing()).length);
                }
                return remaining;
            };
            await db.exec('BEGIN');
            await migrate();
            await db.exec(`INSERT INTO "TillBasket" (id) VALUES ('aborted')`);
            await db.exec('ROLLBACK');
            const rollback = { missing: (await missing()).length, ids: await baskets() };
            await migrate();
            await db.exec(`INSERT INTO "TillBasket" (id) VALUES ('after')`);
            const upgraded = { missing: await missing(), ids: await baskets() };
            await db.close();
            db = new PGlite({ loadDataDir: backup });
            const restored = { missing: (await missing()).length, ids: await baskets() };
            const stages = await migrate(true);
            const recovered = await baskets();
            const complete = await missing();
            await db.exec('CREATE SCHEMA other; SET search_path TO other, public;');
            const wrong = await missing();
            await db.exec(`
                SET search_path TO public;
                ALTER TABLE "ShopSaleUnit" DROP CONSTRAINT "ShopSaleUnit_state_check";
                ALTER TABLE "ShopSaleUnit" ADD CONSTRAINT "ShopSaleUnit_state_check" CHECK (TRUE);
                DROP INDEX "ShopSaleUnit_businessProfileId_serialKey_active_key";
                CREATE INDEX "ShopSaleUnit_businessProfileId_serialKey_active_key" ON "ShopSaleUnit" ("businessProfileId","serialKey",active);
                ALTER TABLE "TillNearby" ALTER COLUMN "basketId" SET NOT NULL;
                DROP INDEX "TillNearby_basketId_key";
                CREATE UNIQUE INDEX "TillNearby_basketId_key" ON "TillNearby" ("sessionId");
                ALTER TABLE "ShopUnitReceipt" ALTER COLUMN "serialNumber" TYPE text;
                ALTER TABLE "ShopTransferUnit" ALTER COLUMN "sequence" DROP DEFAULT;
                ALTER TABLE "ShopTransferUnit" DROP CONSTRAINT "ShopTransferUnit_businessProfileId_requestId_fkey";
            `);
            console.log(JSON.stringify({ rollback, upgraded, restored, recovered, stages, empty: empty.length, wrong: wrong.length, complete, damaged: await missing() }));
        } finally {
            await db.close();
        }
    };
    const result = JSON.parse(execFileSync(process.execPath, ['-e', '(' + run.toString() + ')()'], {
        cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 90000,
    }));
    expect(result.rollback).toEqual({ missing: 45, ids: ['before'] });
    expect(result.upgraded).toEqual({ missing: [], ids: ['after', 'before'] });
    expect(result.restored).toEqual({ missing: 45, ids: ['before'] });
    expect(result.recovered).toEqual(['before']);
    expect(result.stages).toHaveLength(4);
    let previous = 45;
    for (const pending of result.stages.slice(0, 3)) {
        expect(pending).toBeGreaterThan(0);
        expect(pending).toBeLessThan(previous);
        previous = pending;
    }
    expect(result.stages[3]).toBe(0);
    expect(result.empty).toBe(45);
    expect(result.wrong).toBe(45);
    expect(result.complete).toEqual([]);
    expect(result.damaged.sort()).toEqual([
        'ShopSaleUnit_state_check', 'ShopSaleUnit_businessProfileId_serialKey_active_key',
        'TillNearby.basketId', 'TillNearby_basketId_key', 'ShopUnitReceipt.serialNumber',
        'ShopTransferUnit.sequence', 'ShopTransferUnit to StockTransferAction',
    ].sort());
}, 100000);
