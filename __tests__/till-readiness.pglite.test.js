'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

test('the read-only till gate checks actual migration structure in the selected schema', () => {
    // Run the WebAssembly engine in its own Node process, outside the Jest VM.
    const run = async () => {
        const { PGlite } = require('@electric-sql/pglite');
        const read = file => require('node:fs').readFileSync(file, 'utf8');
        const db = new PGlite();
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
            for (const migration of ['20270106140000_till_nearby', '20270106150000_shop_unit_receipts', '20270106160000_shop_transfer_units', '20270106170000_shop_sale_units']) {
                await db.exec(read('prisma/migrations/' + migration + '/migration.sql'));
            }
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
            console.log(JSON.stringify({ empty: empty.length, wrong: wrong.length, complete, damaged: await missing() }));
        } finally {
            await db.close();
        }
    };
    const result = JSON.parse(execFileSync(process.execPath, ['-e', '(' + run.toString() + ')()'], {
        cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 90000,
    }));
    expect(result.empty).toBe(45);
    expect(result.wrong).toBe(45);
    expect(result.complete).toEqual([]);
    expect(result.damaged.sort()).toEqual([
        'ShopSaleUnit_state_check', 'ShopSaleUnit_businessProfileId_serialKey_active_key',
        'TillNearby.basketId', 'TillNearby_basketId_key', 'ShopUnitReceipt.serialNumber',
        'ShopTransferUnit.sequence', 'ShopTransferUnit to StockTransferAction',
    ].sort());
}, 100000);
