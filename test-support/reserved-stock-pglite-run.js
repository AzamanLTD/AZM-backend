// Driver for __tests__/reserved-stock.pglite.test.js. Runs in its own Node
// process because PGlite loads its engine with a dynamic import that Jest's
// module sandbox refuses. Applies the two reservation-trigger migrations to an
// in-memory PostgreSQL holding only the columns they and the reserved-stock
// query use, walks orders through their lives, and reports each figure as one
// JSON object. Never touches a real database.
'use strict';
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@prisma/client');
const { readReservedStock, reservedLookup } = require('../services/businessOS/stockReservationService');

const migration = (name) => fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', name, 'migration.sql'), 'utf8');

(async () => {
    const db = new PGlite();
    const out = {};
    await db.exec(`
        CREATE TYPE "BusinessOrderStatus" AS ENUM ('AWAITING_PAYMENT','PAID','DELIVERED','COMPLETED','DISPUTED','REFUNDED','CANCELLED');
        CREATE TABLE "BusinessProduct" (id TEXT PRIMARY KEY, "businessProfileId" TEXT NOT NULL, "stockQty" INTEGER DEFAULT 0);
        CREATE TABLE "BusinessOrder" (id TEXT PRIMARY KEY, "businessProfileId" TEXT NOT NULL, status "BusinessOrderStatus" NOT NULL, "deliveredAt" TIMESTAMP(3), "shopStage" VARCHAR(24));
        CREATE TABLE "BusinessOrderItem" (id SERIAL PRIMARY KEY, "orderId" TEXT NOT NULL, "productId" TEXT NOT NULL, quantity INTEGER NOT NULL);
        CREATE TABLE "StockCountItem" (id TEXT PRIMARY KEY, "productId" TEXT, "countedQty" INTEGER);`);
    await db.exec(migration('20260829_retail_inventory_reservations'));
    await db.exec(migration('20261207170000_retail_stock_release_and_untracked_default'));

    // The service's own tagged queries, sent as PostgreSQL parameters.
    const prisma = { $queryRaw: async (strings, ...values) => {
        const q = Prisma.sql(strings, ...values);
        return (await db.query(q.text, q.values)).rows;
    } };
    const product = (id, qty, bp = 'shop') => db.query('INSERT INTO "BusinessProduct" (id, "businessProfileId", "stockQty") VALUES ($1,$2,$3)', [id, bp, qty]);
    const order = async (id, lines, { bp = 'shop', status = 'AWAITING_PAYMENT' } = {}) => {
        await db.query('INSERT INTO "BusinessOrder" (id, "businessProfileId", status) VALUES ($1,$2,$3)', [id, bp, status]);
        for (const [p, q] of lines) await db.query('INSERT INTO "BusinessOrderItem" ("orderId","productId",quantity) VALUES ($1,$2,$3)', [id, p, q]);
    };
    const set = (id, sql) => db.query(`UPDATE "BusinessOrder" SET ${sql} WHERE id = $1`, [id]);
    /** [sellable, set aside] of a product, or null when it is not in the answer. */
    const figures = async (id, bp = 'shop') => {
        const row = (await readReservedStock(prisma, { businessProfileId: bp })).find((r) => r.id === id);
        return row ? [row.stockQty, row.reservedQty] : null;
    };

    await product('rice', 20);
    out.none = await figures('rice');
    await order('a', [['rice', 2], ['rice', 3]]);
    out.placed = await figures('rice');
    await order('b', [['rice', 4]]);
    out.second = await figures('rice');
    await set('a', "status = 'PAID', \"shopStage\" = 'PACKED'");
    out.paid = await figures('rice');
    await set('a', "status = 'DELIVERED', \"deliveredAt\" = now(), \"shopStage\" = 'HANDED_OVER'");
    out.handedOver = await figures('rice');
    out.markStaysAfterHandover = (await db.query('SELECT bool_and("stockReserved") AS v FROM "BusinessOrderItem" WHERE "orderId" = \'a\'')).rows[0].v;
    await set('a', "status = 'DISPUTED'");
    out.disputedAfterHandover = await figures('rice');
    await set('a', "status = 'REFUNDED'");
    out.refundedAfterHandover = await figures('rice');
    await set('b', "status = 'DISPUTED'");
    out.disputedBeforeHandover = await figures('rice');
    await set('b', "status = 'CANCELLED'");
    await set('b', "status = 'CANCELLED'");
    out.cancelled = await figures('rice');
    await order('c', [['rice', 1]]);
    await set('c', "status = 'PAID'");
    await set('c', "status = 'COMPLETED'");
    out.completedWithoutHandoverStamp = await figures('rice');
    await order('till', [['rice', 6]], { status: 'COMPLETED' });
    out.tillSale = await figures('rice');

    // Ordered while not counted: nothing was taken, so nothing is reserved, before or after counting starts.
    await product('soap', null);
    await order('d', [['soap', 2]]);
    out.untracked = await figures('soap');
    await db.query('UPDATE "BusinessProduct" SET "stockQty" = 9 WHERE id = \'soap\'');
    out.trackedLater = await figures('soap');

    await product('foreign', 10, 'other');
    await order('e', [['foreign', 7]], { bp: 'other' });
    out.otherShop = [await figures('foreign'), await figures('foreign', 'other')];

    await order('f', [['rice', 2]]);
    out.oneProduct = await readReservedStock(prisma, { businessProfileId: 'shop', productId: 'rice' });
    const of = await reservedLookup(prisma, { businessProfileId: 'shop' });
    const now = out.oneProduct[0].stockQty;
    out.lookup = [of({ id: 'rice', stockQty: now }), of({ id: 'rice', stockQty: now + 2 }), of({ id: 'gone', stockQty: 1 }), of(undefined)];

    await db.close();
    process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
