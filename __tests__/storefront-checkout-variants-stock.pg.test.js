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
});
