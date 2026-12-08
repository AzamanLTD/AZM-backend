'use strict';

// =============================================================================
// Online orders: chosen options and tracked stock, on real PostgreSQL.
//
// Through the production chain (storefrontCheckoutIntegrityRoutes boundary,
// then the storefrontRoutes handler) and the database objects installed by
// infra/install-retail-checkout-integrity.js:
//   1. A cart line is priced base + chosen options, exactly, and the options
//      are kept on the line (variants JSONB and the line name).
//   2. Tracked stock is held when the order is written; more than is on hand
//      is refused with 409 INSUFFICIENT_STOCK and nothing is written.
//   3. Two customers racing for the last unit: one order, one 409, stock 0.
//   4. Cancelled before delivery: the stock comes back, once.
//   5. Refunded after delivery: the stock does not come back.
//   6. The single-item /order route writes a line and holds stock too.
//   7. A new product is untracked (stockQty NULL) unless a count is given.
//   8. The owner's out-of-stock choice on the public reads: SHOW_SOLD_OUT
//      stays listed with soldOut: true, HIDE leaves the shelf, untracked
//      products are never hidden.
//   9. The installer's one-time switch: products still at 0 that no stock
//      count counted become untracked; counts are kept; a re-run is a no-op.
//  10. A promotion is chosen and applied on the server's line prices, options
//      included, never on the bare product price.
//  11. The public menu flags a dish the kitchen marked unavailable soldOut,
//      the same as one whose tracked stock ran out.
// =============================================================================

jest.mock('uuid', () => ({
    v4: () => `pg-test-${Math.random().toString(36).slice(2, 10)}`,
}));

const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('online order options and stock (PostgreSQL)', () => {
    let prisma;
    let alice, bob, biz;

    const integrityRouter = require('../routes/storefrontCheckoutIntegrityRoutes');
    const legacyRouter = require('../routes/storefrontRoutes');
    const handlerOf = (router, routePath) => {
        const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods.post);
        if (!layer) throw new Error(`route not mounted: ${routePath}`);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const checkoutBoundary = handlerOf(integrityRouter, '/:businessProfileId/checkout');
    const checkoutLegacy = handlerOf(legacyRouter, '/:businessProfileId/checkout');
    const orderBoundary = handlerOf(integrityRouter, '/:businessProfileId/order');
    const orderLegacy = handlerOf(legacyRouter, '/:businessProfileId/order');

    const app = {
        settings: {},
        get(k) { return this.settings[k]; },
        set(k, v) { this.settings[k] = v; },
    };

    const drive = (boundary, legacy, { userId, body }) => new Promise((resolve, reject) => {
        const req = {
            method: 'POST', headers: {}, params: { businessProfileId: biz.id }, query: {}, body,
            app, get: (k) => app.get(k), user: { id: userId },
        };
        const res = {
            app, locals: {}, statusCode: 200, headersSent: false,
            status(c) { this.statusCode = c; return this; },
            json(b) {
                if (!this.headersSent) { this.headersSent = true; this.body = b; }
                resolve({ status: this.statusCode, body: this.body });
                return this;
            },
            setHeader() {},
            end() { this.headersSent = true; return this; },
        };
        Promise.resolve(boundary(req, res, (err) => {
            if (err) return reject(err);
            return Promise.resolve(legacy(req, res)).catch(reject);
        })).catch(reject);
    });
    const checkout = (userId, body) => drive(checkoutBoundary, checkoutLegacy, { userId, body });
    const order = (userId, body) => drive(orderBoundary, orderLegacy, { userId, body });

    const makeProduct = (data) => prisma.businessProduct.create({
        data: {
            businessProfileId: biz.id,
            name: 'Tee',
            priceUsdc: '10.10',
            slug: `stock-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
            isActive: true,
            isAvailable: true,
            variants: [{ name: 'Small', priceDelta: 0 }, { name: 'Large', priceDelta: 0.2 }],
            modifierGroups: [{ name: 'Extras', maxSelection: 2, options: [{ name: 'Gift wrap', priceDelta: 0.1 }] }],
            ...data,
        },
    });
    const stockOf = async (id) => (await prisma.businessProduct.findUnique({ where: { id }, select: { stockQty: true } })).stockQty;
    const ordersFor = (productId) => prisma.businessOrderItem.findMany({ where: { productId }, select: { orderId: true } });

    beforeAll(async () => {
        prisma = new PrismaClient();
        app.set('prisma', prisma);
        app.set('socketio', null);
        app.set('logger', { error() {}, warn() {}, info() {} });
        alice = await seedUser(prisma);
        bob = await seedUser(prisma);
        ({ biz } = await seedBusiness(prisma));
    });

    afterAll(async () => {
        if (biz) {
            const rows = await prisma.businessOrder.findMany({ where: { businessProfileId: biz.id }, select: { id: true } });
            if (rows.length) {
                await prisma.businessOrderItem.deleteMany({ where: { orderId: { in: rows.map(r => r.id) } } });
                await prisma.businessOrder.deleteMany({ where: { id: { in: rows.map(r => r.id) } } });
            }
            await prisma.businessPromotion.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessProduct.deleteMany({ where: { businessProfileId: biz.id } });
        }
        await prisma?.$disconnect();
    });

    it('prices options exactly, keeps them on the line, and holds tracked stock', async () => {
        const product = await makeProduct({ stockQty: 10 });
        const res = await checkout(alice.id, {
            idempotencyKey: `opt-${Date.now()}`,
            items: [{ productId: product.id, quantity: 3, variants: { Size: 'Large', Extras: ['Gift wrap'] } }],
        });

        expect(res.status).toBe(201);
        const orderId = res.body.data.order.id;
        const [line] = await prisma.$queryRaw`
            SELECT "unitPrice"::text AS "unitPrice", "lineTotal"::text AS "lineTotal", name, variants, "stockReserved"
            FROM "BusinessOrderItem" WHERE "orderId" = ${orderId}`;
        expect(line.unitPrice).toBe('10.40000000');
        expect(line.lineTotal).toBe('31.20000000');
        expect(line.name).toBe('Tee — Size: Large · Extras: Gift wrap');
        expect(line.variants).toEqual({ Size: 'Large', Extras: ['Gift wrap'] });
        expect(line.stockReserved).toBe(true);
        const [row] = await prisma.$queryRaw`SELECT "amountUsdc"::text AS amount FROM "BusinessOrder" WHERE id = ${orderId}`;
        expect(row.amount).toBe('31.20000000');
        expect(await stockOf(product.id)).toBe(7);
    });

    it('a promotion is chosen and applied on the line prices with options, not the bare price', async () => {
        // Spend at least 31.00 for 10% off. Three at the bare price (10.10) is
        // 30.30 and would not qualify; three Large with gift wrap (10.40) is
        // 31.20, which does, and 10% of it is 3.12.
        const promo = await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'OPTSPEND', name: 'Spend 31', discountType: 'PERCENT', discountValue: '10',
                scope: 'MIN_SPEND', minSpendUsdc: '31', applicableProductIds: [],
                startDate: new Date(Date.now() - 86400000), endDate: new Date(Date.now() + 86400000),
            },
        });
        const product = await makeProduct({ stockQty: null });

        const bare = await checkout(bob.id, {
            items: [{ productId: product.id, quantity: 3, variants: { Size: 'Small' } }],
            promotionCode: 'OPTSPEND',
        });
        expect(bare.status).toBe(422);
        expect(bare.body.code).toBe('PROMOTION_MIN_SPEND_NOT_MET');

        const res = await checkout(alice.id, {
            idempotencyKey: `promo-${Date.now()}`,
            items: [{ productId: product.id, quantity: 3, variants: { Size: 'Large', Extras: ['Gift wrap'] } }],
            promotionCode: 'OPTSPEND',
        });
        expect(res.status).toBe(201);
        const [row] = await prisma.$queryRaw`
            SELECT "amountUsdc"::text AS amount, "discountAmount"::text AS discount, "promotionId"
            FROM "BusinessOrder" WHERE id = ${res.body.data.order.id}`;
        expect(Number(row.discount)).toBeCloseTo(3.12, 8);
        expect(Number(row.amount)).toBeCloseTo(28.08, 8);
        expect(row.promotionId).toBe(promo.id);
        expect(Number(res.body.data.order.amountUsdc)).toBeCloseTo(28.08, 8);
    });

    it('refuses more than is on hand with 409 and writes nothing', async () => {
        const product = await makeProduct({ stockQty: 2 });
        const res = await checkout(alice.id, {
            items: [
                { productId: product.id, quantity: 1, variants: { Size: 'Small' } },
                { productId: product.id, quantity: 2, variants: { Size: 'Large' } },
            ],
        });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('INSUFFICIENT_STOCK');
        expect(await stockOf(product.id)).toBe(2);
        expect(await ordersFor(product.id)).toHaveLength(0);
    });

    it('two customers racing for the last unit: one order, one 409, stock 0', async () => {
        const product = await makeProduct({ stockQty: 1 });
        const body = () => ({ items: [{ productId: product.id, quantity: 1, variants: { Size: 'Small' } }] });
        const results = await Promise.all([checkout(alice.id, body()), checkout(bob.id, body())]);
        const statuses = results.map(r => r.status).sort();
        expect(statuses).toEqual([201, 409]);
        expect(results.find(r => r.status === 409).body.code).toBe('INSUFFICIENT_STOCK');
        expect(await stockOf(product.id)).toBe(0);
        expect(await ordersFor(product.id)).toHaveLength(1);
    });

    it('cancelled before delivery: the stock comes back, exactly once', async () => {
        const product = await makeProduct({ stockQty: 5 });
        const res = await checkout(alice.id, { items: [{ productId: product.id, quantity: 2, variants: { Size: 'Small' } }] });
        expect(res.status).toBe(201);
        expect(await stockOf(product.id)).toBe(3);

        const id = res.body.data.order.id;
        await prisma.businessOrder.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
        expect(await stockOf(product.id)).toBe(5);
        // Another status write on the ended order gives nothing back again.
        await prisma.businessOrder.update({ where: { id }, data: { status: 'REFUNDED' } });
        expect(await stockOf(product.id)).toBe(5);
    });

    it('refunded after delivery: the goods left, the stock stays down', async () => {
        const product = await makeProduct({ stockQty: 5 });
        const res = await checkout(alice.id, { items: [{ productId: product.id, quantity: 2, variants: { Size: 'Small' } }] });
        const id = res.body.data.order.id;
        await prisma.businessOrder.update({ where: { id }, data: { status: 'PAID' } });
        await prisma.businessOrder.update({ where: { id }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
        await prisma.businessOrder.update({ where: { id }, data: { status: 'REFUNDED' } });
        expect(await stockOf(product.id)).toBe(3);
        const lines = await prisma.$queryRaw`SELECT "stockReserved" FROM "BusinessOrderItem" WHERE "orderId" = ${id}`;
        expect(lines.every(l => l.stockReserved === false)).toBe(true);
    });

    it('the single-item /order route writes a line with the options and holds stock', async () => {
        const product = await makeProduct({ stockQty: 3 });
        const res = await order(alice.id, { productId: product.id, quantity: 2, currency: 'USDC', variants: { Size: 'Large' } });
        expect(res.status).toBe(201);
        const [line] = await prisma.$queryRaw`
            SELECT "unitPrice"::text AS "unitPrice", variants, "stockReserved"
            FROM "BusinessOrderItem" WHERE "orderId" = ${res.body.data.order.id}`;
        expect(line.unitPrice).toBe('10.30000000');
        expect(line.variants).toEqual({ Size: 'Large' });
        expect(line.stockReserved).toBe(true);
        expect(await stockOf(product.id)).toBe(1);

        const over = await order(bob.id, { productId: product.id, quantity: 2, currency: 'USDC', variants: { Size: 'Large' } });
        expect(over.status).toBe(409);
        expect(over.body.code).toBe('INSUFFICIENT_STOCK');
        expect(await stockOf(product.id)).toBe(1);
    });

    it('a product created without a count is untracked and sells without limit', async () => {
        const product = await prisma.businessProduct.create({
            data: {
                businessProfileId: biz.id, name: 'Plain', priceUsdc: '2.00',
                slug: `plain-${Date.now()}-${Math.floor(Math.random() * 1e9)}`, isActive: true, isAvailable: true,
            },
        });
        expect(await stockOf(product.id)).toBeNull();
        const res = await checkout(alice.id, { items: [{ productId: product.id, quantity: 40 }] });
        expect(res.status).toBe(201);
        expect(await stockOf(product.id)).toBeNull();
    });
    describe('what the public sees when tracked stock runs out', () => {
        const getHandlerOf = (router, routePath) => {
            const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods.get);
            if (!layer) throw new Error(`route not mounted: ${routePath}`);
            return layer.route.stack[layer.route.stack.length - 1].handle;
        };
        const call = (handler, { params, query = {} }) => new Promise((resolve, reject) => {
            const req = { method: 'GET', headers: {}, params, query, body: {}, app, get: (k) => app.get(k) };
            const res = {
                app, locals: {}, statusCode: 200,
                status(c) { this.statusCode = c; return this; },
                json(b) { resolve({ status: this.statusCode, body: b }); return this; },
                setHeader() {},
            };
            Promise.resolve(handler(req, res, reject)).catch(reject);
        });

        let shown, hidden, untrackedHide, inStockHide;
        beforeAll(async () => {
            shown = await makeProduct({ name: 'Shown at zero', stockQty: 0 });
            hidden = await makeProduct({ name: 'Hidden at zero', stockQty: 0, outOfStockDisplay: 'HIDE' });
            untrackedHide = await makeProduct({ name: 'Untracked hide', stockQty: null, outOfStockDisplay: 'HIDE' });
            inStockHide = await makeProduct({ name: 'In stock hide', stockQty: 4, outOfStockDisplay: 'HIDE' });
        });

        const byId = (list) => new Map(list.map(p => [p.id, p]));
        const expectShelf = (list) => {
            const m = byId(list);
            expect(m.get(shown.id)).toBeDefined();
            expect(m.get(shown.id).soldOut).toBe(true);
            expect(m.has(hidden.id)).toBe(false);
            expect(m.get(untrackedHide.id).soldOut).toBe(false);
            expect(m.get(inStockHide.id).soldOut).toBe(false);
        };

        it('defaults to SHOW_SOLD_OUT and the database refuses other values', async () => {
            expect((await prisma.businessProduct.findUnique({ where: { id: shown.id } })).outOfStockDisplay).toBe('SHOW_SOLD_OUT');
            await expect(prisma.businessProduct.update({ where: { id: shown.id }, data: { outOfStockDisplay: 'VANISH' } }))
                .rejects.toThrow();
        });

        it('storefront products', async () => {
            const res = await call(getHandlerOf(legacyRouter, '/:businessProfileId/products'), { params: { businessProfileId: biz.id }, query: { limit: '100' } });
            expect(res.status).toBe(200);
            expectShelf(res.body.data.products);
        });

        it('public menu', async () => {
            const { getPublicMenu } = require('../controllers/catalogSectionController');
            const res = await call(getPublicMenu, { params: { bizId: biz.bizId } });
            expect(res.status).toBe(200);
            expectShelf([...res.body.sections.flatMap(sec => sec.products), ...res.body.uncategorised]);
        });

        it('public menu: a dish the kitchen marked unavailable stays listed, soldOut', async () => {
            const kitchenOff = await makeProduct({ name: 'Kitchen off', stockQty: null, isAvailable: false });
            const offInStock = await makeProduct({ name: 'Off with stock', stockQty: 5, isAvailable: false });
            const { getPublicMenu } = require('../controllers/catalogSectionController');
            const res = await call(getPublicMenu, { params: { bizId: biz.bizId } });
            expect(res.status).toBe(200);
            const m = byId([...res.body.sections.flatMap(sec => sec.products), ...res.body.uncategorised]);
            expect(m.get(kitchenOff.id).soldOut).toBe(true);
            expect(m.get(offInStock.id).soldOut).toBe(true);
            expect(m.get(inStockHide.id).soldOut).toBe(false);
            await prisma.businessProduct.deleteMany({ where: { id: { in: [kitchenOff.id, offInStock.id] } } });
        });

        it('public product list and the marketplace business page', async () => {
            const { listProductsByBizId } = require('../controllers/businessProductController');
            const list = await call(listProductsByBizId, { params: { bizId: biz.bizId }, query: { limit: '50' } });
            expect(list.status).toBe(200);
            expectShelf(list.body.products);

            const { getBusinessDetail } = require('../controllers/hotelMarketplaceController');
            const detail = await call(getBusinessDetail, { params: { bizId: biz.bizId } });
            expect(detail.status).toBe(200);
            expectShelf(detail.body.data.business.products);
        });

        it('a sold-out SHOW_SOLD_OUT product is still refused at checkout', async () => {
            const res = await checkout(alice.id, { items: [{ productId: shown.id, quantity: 1, variants: { Size: 'Small' } }] });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('INSUFFICIENT_STOCK');
        });
    });

    it('installer: products still at 0 that were never counted become untracked, once', async () => {
        const { installRetailCheckoutIntegrity } = require('../infra/install-retail-checkout-integrity');
        // A database from before the change: the column still has DEFAULT 0.
        await prisma.$executeRawUnsafe('ALTER TABLE "BusinessProduct" ALTER COLUMN "stockQty" SET DEFAULT 0');
        const neverCounted = await makeProduct({ name: 'Never counted', stockQty: 0 });
        const countedZero = await makeProduct({ name: 'Counted zero', stockQty: 0 });
        const positive = await makeProduct({ name: 'Positive', stockQty: 6 });
        const count = await prisma.stockCount.create({
            data: { businessProfileId: biz.id, countNumber: `SC-${Date.now()}`, createdById: alice.id, status: 'RECONCILED' },
        });
        await prisma.stockCountItem.create({ data: { stockCountId: count.id, productId: countedZero.id, systemQty: 3, countedQty: 0 } });

        try {
            await installRetailCheckoutIntegrity(prisma);
            expect(await stockOf(neverCounted.id)).toBeNull();
            expect(await stockOf(countedZero.id)).toBe(0);
            expect(await stockOf(positive.id)).toBe(6);
            const [col] = await prisma.$queryRaw`
                SELECT column_default FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'BusinessProduct' AND column_name = 'stockQty'`;
            expect(col.column_default).toBeNull();

            // The owner starts tracking at 0: a re-run leaves it alone.
            await prisma.businessProduct.update({ where: { id: neverCounted.id }, data: { stockQty: 0 } });
            await installRetailCheckoutIntegrity(prisma);
            expect(await stockOf(neverCounted.id)).toBe(0);
        } finally {
            await prisma.stockCountItem.deleteMany({ where: { stockCountId: count.id } });
            await prisma.stockCount.delete({ where: { id: count.id } });
            await prisma.$executeRawUnsafe('ALTER TABLE "BusinessProduct" ALTER COLUMN "stockQty" DROP DEFAULT');
        }
    });
});
