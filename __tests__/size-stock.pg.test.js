'use strict';

/**
 * Stock for each size of one product, on real PostgreSQL through the real routes:
 * a size is held, sold and given back by the rules stock always had, and the
 * product's own figure is the sum.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `size-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp, unique } = require('./helpers/shopApp');
const fs = require('node:fs');
const path = require('node:path');
const ddl = require('../infra/lib/sizeStockDdl');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MIN = 60 * 1000;
const SIZES = [{ name: 'S' }, { name: 'M' }, { name: 'L' }];

run('stock for each size (PostgreSQL)', () => {
    let world; let shop; let ama; let kofi; let db;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
            app.use('/api/business-os', require('../routes/shopFulfilmentRoutes').staffRouter);
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/business', require('../routes/businessRoutes'));
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
        });
        db = world.db;
        shop = await world.shop();
        ama = await world.user();
        kofi = await world.user();
    }, 120000);
    afterAll(() => world?.close(), 120000);

    const sized = (left, more = {}) => world.product(shop.biz, {
        name: 'Tee', variants: SIZES, stockQty: Object.values(left).reduce((a, b) => a + b, 0), sizeStock: { group: 'Size', left }, ...more,
    });
    const buy = (who, product, size, quantity = 1) => world.buy(who, shop.biz, [[product, quantity, { Size: size }]]);
    const now = async (product) => {
        const row = await db.businessProduct.findUnique({ where: { id: product.id } });
        return [row.stockQty, row.sizeStock?.left ?? null];
    };
    const read = async (product) => (await world.call(shop.owner, 'get', `/business/products/manage/${product.id}`)).body.product;
    const save = (product, body, who = shop.owner) => world.call(who, 'put', `/business/products/${product.id}/save`, { idempotencyKey: unique(), revision: product.revision, ...body });
    const aged = (order) => db.businessOrder.update({ where: { id: order.id }, data: { heldUntil: new Date(Date.now() - MIN) } });

    test('the migration and the statements every boot runs are the same', () => {
        const flat = (text) => text.replace(/\s+/g, ' ').trim();
        const migration = flat(fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261226102000_size_stock/migration.sql'), 'utf8'));
        expect(Object.keys(ddl)).toHaveLength(5);
        for (const statement of Object.values(ddl)) expect(migration).toContain(flat(statement));
    });

    test('an order takes its own size, and the others stay on sale', async () => {
        const tee = await sized({ S: 1, M: 2, L: 0 });
        const first = await buy(ama, tee, 'S');
        expect(first.status).toBe(201);
        expect(await now(tee)).toEqual([2, { S: 0, M: 2, L: 0 }]);
        const none = await buy(kofi, tee, 'S');
        expect([none.status, none.code]).toEqual([409, 'INSUFFICIENT_STOCK']);
        expect(JSON.stringify(none.body)).toContain('Tee (S)');
        expect((await buy(kofi, tee, 'M', 2)).status).toBe(201);
        expect(await now(tee)).toEqual([0, { S: 0, M: 0, L: 0 }]);
    });

    test('two people after the last one of a size: one gets it', async () => {
        const tee = await sized({ S: 1, M: 9, L: 0 });
        const both = await Promise.all([buy(ama, tee, 'S'), buy(kofi, tee, 'S')]);
        expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(await now(tee)).toEqual([9, { S: 0, M: 9, L: 0 }]);
    });

    test('a cancelled order gives back its own size, once', async () => {
        const tee = await sized({ S: 3, M: 3, L: 0 });
        const { order } = await world.buy(ama, shop.biz, [[tee, 2, { Size: 'S' }], [tee, 1, { Size: 'M' }]]);
        expect(await now(tee)).toEqual([3, { S: 1, M: 2, L: 0 }]);
        const cancel = () => world.call(shop.owner, 'post', `/business-os/shop/orders/${order.id}/cancel`, { reason: 'Closed early' });
        await Promise.all([cancel(), cancel()]);
        expect(await now(tee)).toEqual([6, { S: 3, M: 3, L: 0 }]);
    });

    test('an old hold on a size is taken over for that size only, and the late payer can get it back only while there is one', async () => {
        const tee = await sized({ S: 1, M: 1, L: 0 });
        const held = await buy(ama, tee, 'S');
        const other = await buy(ama, tee, 'M');
        await aged(held.order); await aged(other.order);
        const got = await buy(kofi, tee, 'S');
        expect(got.status).toBe(201);
        const state = async (order) => (await db.businessOrder.findUnique({ where: { id: order.id } })).status;
        expect([await state(held.order), await state(other.order)]).toEqual(['CANCELLED', 'AWAITING_PAYMENT']);
        expect(await now(tee)).toEqual([0, { S: 0, M: 0, L: 0 }]);

        // Ama's money comes after all: nothing to hand over until an S is back.
        const seen = await world.payment(ama, held.order);
        const proof = await world.call(ama, 'post', `/external-payments/bills/ORDER/${held.order.id}/proof/details`, {
            version: seen.version, revision: seen.details?.revision, amount: '45.00', transactionId: '40012345678', readBy: 'TYPED', late: true,
        });
        expect(proof.status).toBeLessThan(300);
        const bringBack = async () => {
            const payment = await world.payment(shop.owner, held.order);
            return world.call(shop.owner, 'post', `/external-payments/bills/ORDER/${held.order.id}/review`, { version: payment.version, type: 'CONFIRM', received: '45.00', checkedExternally: true, handOver: true });
        };
        await bringBack();
        expect(await state(held.order)).toBe('CANCELLED');
        expect(await now(tee)).toEqual([0, { S: 0, M: 0, L: 0 }]);
    });

    test('the public page says which sizes are sold out, and never how many there are', async () => {
        const tee = await sized({ S: 0, M: 40, L: 2 });
        const res = await world.call(ama, 'get', `/storefront/${shop.biz.id}/products?limit=50`);
        const shown = (res.body.data?.products ?? []).find((one) => one.id === tee.id);
        expect(shown.countedGroup).toBe('Size');
        expect(shown.stockBySize).toEqual([
            { name: 'S', soldOut: true, left: null }, { name: 'M', soldOut: false, left: null }, { name: 'L', soldOut: false, left: 2 },
        ]);
        expect(JSON.stringify(res.body)).not.toContain('sizeStock');
    });

    test('the shop counts by size in the one save, against the figures it saw', async () => {
        const plain = await world.product(shop.biz, { name: 'Polo', variants: SIZES, stockQty: 5 });
        let product = await read(plain);
        expect(product).toMatchObject({ stockBySize: null, countedGroup: null, stockQty: 5 });
        const count = (S, M, L) => [{ name: 'S', left: S }, { name: 'M', left: M }, { name: 'L', left: L }];
        expect((await save(product, { stockBySize: [{ name: 'S', left: 1 }], expectedStockQty: 5 })).body.code).toBe('SIZES_INVALID');
        expect((await save(product, { stockBySize: count(1, 2, 3), expectedStockQty: 4 })).body.code).toBe('STOCK_COUNT_CHANGED');
        product = (await save(product, { stockBySize: count(1, 2, 3), expectedStockQty: 5 })).body.product;
        expect(product).toMatchObject({ stockBySize: count(1, 2, 3), countedGroup: 'Size', stockQty: 6, counted: true });

        // Sold while the editor was open: untouched figures stay as they are now.
        await buy(ama, plain, 'S');
        const renamed = await save(product, { name: 'Polo shirt', stockBySize: count(1, 2, 3), expectedStockBySize: count(1, 2, 3), stockQty: 6, expectedStockQty: 6 });
        expect(renamed.body.product).toMatchObject({ name: 'Polo shirt', stockBySize: count(0, 2, 3), stockQty: 5 });
        product = renamed.body.product;
        const stale = await save(product, { stockBySize: count(5, 2, 3), expectedStockBySize: count(1, 2, 3) });
        expect(stale.status).toBe(409);
        expect(stale.body).toMatchObject({ code: 'STOCK_COUNT_CHANGED' });
        expect((await save(product, { stockQty: 9, expectedStockQty: 5 })).body.code).toBe('COUNTED_BY_SIZE');

        // S is still set aside for Ama's order, so it cannot be taken away.
        const without = { variants: [{ name: 'M' }, { name: 'L' }] };
        expect((await save(product, without)).body.code).toBe('SIZES_NEED_COUNT');
        const cut = { ...without, stockBySize: [{ name: 'M', left: 2 }, { name: 'L', left: 3 }], expectedStockBySize: count(0, 2, 3) };
        expect((await save(product, cut)).body.code).toBe('SIZE_HELD');
        expect((await world.call(shop.owner, 'patch', `/business/products/${plain.id}`, without)).status).toBeGreaterThanOrEqual(400);

        const back = (await save(product, { stockBySize: null })).body.product;
        expect(back).toMatchObject({ stockBySize: null, countedGroup: null, stockQty: 5 });
        expect(await now(plain)).toEqual([5, null]);
    });

    test('a delivery says which sizes came; a stock count and the older correction leave sizes alone', async () => {
        const tee = await sized({ S: 0, M: 1, L: 0 });
        const supplier = await db.supplier.create({ data: { businessProfileId: shop.biz.id, name: 'Makola' } });
        const po = await db.purchaseOrder.create({ data: {
            businessProfileId: shop.biz.id, supplierId: supplier.id, poNumber: `PO-${unique()}`, status: 'SUBMITTED', totalCost: 0, createdById: shop.owner.id,
            items: { create: [{ productId: tee.id, productName: 'Tee', quantity: 5, unitCost: 0, lineTotal: 0 }] },
        }, include: { items: true } });
        const receive = (sizes) => world.call(shop.owner, 'patch', `/business-os/retail/purchase-orders/${po.id}`, { status: 'RECEIVED', ...(sizes ? { sizes: { [po.items[0].id]: sizes } } : {}) });
        for (const wrong of [undefined, { S: 4 }, { S: 4, XL: 1 }]) {
            const res = await receive(wrong);
            expect([res.status, res.body.code]).toEqual([409, 'SIZES_REQUIRED']);
        }
        const both = await Promise.all([receive({ S: 3, L: 2 }), receive({ S: 3, L: 2 })]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
        expect(await now(tee)).toEqual([6, { S: 3, M: 1, L: 2 }]);

        const count = (await world.call(shop.owner, 'post', '/business-os/retail/stock-counts', {})).body.stockCount;
        expect(count.items.some((item) => item.productId === tee.id)).toBe(false);
        const old = await world.call(shop.owner, 'patch', `/business-os/retail/products/${tee.id}/barcode`, { stockQty: 9 });
        expect([old.status, old.body.code]).toEqual([409, 'COUNTED_BY_SIZE']);
        expect((await world.call(shop.owner, 'patch', `/business-os/retail/products/${tee.id}/barcode`, { stockQty: 6, barcode: '77' })).status).toBe(200);
        expect(await now(tee)).toEqual([6, { S: 3, M: 1, L: 2 }]);
        const found = (await world.call(shop.owner, 'get', '/business-os/retail/products/lookup?barcode=77')).body;
        expect(found.stockBySize).toEqual([{ name: 'S', left: 3 }, { name: 'M', left: 1 }, { name: 'L', left: 2 }]);
        expect((await world.call(shop.owner, 'patch', `/business-os/retail/products/${tee.id}/barcode`, { stockQty: null })).status).toBe(200);
        expect(await now(tee)).toEqual([null, null]);
    });

    test('something that came back goes to its own size, and what is given instead names one', async () => {
        const tee = await sized({ S: 2, M: 1, L: 0 });
        const { order } = await buy(ama, tee, 'S');
        await world.accept(shop.owner, order);
        await world.pay(ama, shop.owner, order, '45.00');
        await db.businessOrder.update({ where: { id: order.id }, data: { shopStage: 'HANDED_OVER', deliveredAt: new Date(), status: 'DELIVERED' } });
        const [item] = await db.businessOrderItem.findMany({ where: { orderId: order.id } });
        await world.call(ama, 'post', `/me/shop-orders/${order.id}/problem`, { what: 'WRONG_ITEM', wants: 'EXCHANGE' });
        const [problem] = await db.shopOrderProblem.findMany({ where: { orderId: order.id } });
        await world.call(shop.owner, 'post', `/business-os/shop/problems/${problem.id}/answer`, { answer: 'EXCHANGE' });
        const goods = (given) => world.call(shop.owner, 'post', `/business-os/shop/problems/${problem.id}/goods`, { back: [{ itemId: item.id, quantity: 1 }], given });
        expect((await goods([{ productId: tee.id, quantity: 1 }])).body.code).toBe('SIZE_REQUIRED');
        expect((await goods([{ productId: tee.id, quantity: 2, size: 'M' }])).body.code).toBe('INSUFFICIENT_STOCK');
        expect(await now(tee)).toEqual([2, { S: 1, M: 1, L: 0 }]);
        expect((await goods([{ productId: tee.id, quantity: 1, size: 'M' }])).status).toBe(200);
        expect(await now(tee)).toEqual([2, { S: 2, M: 0, L: 0 }]);
    });

    test('a writer that does not know about sizes fails, and nothing gets out of step', async () => {
        const tee = await sized({ S: 2, M: 1, L: 0 });
        await expect(db.businessProduct.update({ where: { id: tee.id }, data: { stockQty: { decrement: 1 } } })).rejects.toThrow(/sizeStock_check/);
        const order = await db.businessOrder.create({ data: { businessProfileId: shop.biz.id, customerId: ama.id, title: 'Old', orderRef: `O-${unique()}`, currency: 'GHS', amountGhs: '45.00', status: 'AWAITING_PAYMENT' } });
        const line = { orderId: order.id, productId: tee.id, name: 'Tee', quantity: 1, unitPriceGhs: '45.00', lineTotalGhs: '45.00' };
        await expect(db.businessOrderItem.create({ data: line })).rejects.toThrow(/STOCK_SIZE_REQUIRED/);
        expect(await now(tee)).toEqual([3, { S: 2, M: 1, L: 0 }]);
    });
});
