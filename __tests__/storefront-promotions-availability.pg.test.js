'use strict';

// =============================================================================
// Storefront checkout on real PostgreSQL: sold-out and serving-window
// refusals, and promotions applied through the real route chain
// (storefrontCheckoutIntegrityRoutes boundary -> legacy storefrontRoutes
// handler), with the usage count and order columns read back from the DB.
// =============================================================================

jest.mock('uuid', () => ({
    v4: () => `pg-test-${Math.random().toString(36).slice(2, 10)}`,
}));

const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('storefront promotions and menu availability (PostgreSQL)', () => {
    let prisma;
    let alice, bob, carol;
    let biz, product, soldOut, breakfast, section;

    const integrityRouter = require('../routes/storefrontCheckoutIntegrityRoutes');
    const legacyRouter = require('../routes/storefrontRoutes');
    const handlerOf = (router, routePath) => {
        const layer = router.stack.find((l) => l.route && l.route.path === routePath);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const checkoutBoundary = handlerOf(integrityRouter, '/:businessProfileId/checkout');
    const checkoutLegacy = handlerOf(legacyRouter, '/:businessProfileId/checkout');

    const app = { settings: {}, get(k) { return this.settings[k]; }, set(k, v) { this.settings[k] = v; } };
    const mkRes = () => ({
        app, locals: {}, statusCode: 200, headersSent: false,
        status(c) { this.statusCode = c; return this; },
        json(b) { if (!this.headersSent) { this.headersSent = true; this.body = b; } return this; },
        setHeader() {}, end() { this.headersSent = true; return this; },
    });
    const checkout = ({ userId, body }) => new Promise((resolve, reject) => {
        const req = {
            method: 'POST', headers: {}, params: { businessProfileId: biz.id }, query: {}, body,
            app, get: (k) => app.get(k), user: { id: userId },
        };
        const res = mkRes();
        const originalJson = res.json.bind(res);
        res.json = (b) => { originalJson(b); resolve({ status: res.statusCode, body: res.body }); return res; };
        Promise.resolve(checkoutBoundary(req, res, (err) => {
            if (err) return reject(err);
            return Promise.resolve(checkoutLegacy(req, res)).catch(reject);
        })).catch(reject);
    });

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        prisma = new PrismaClient();
        app.set('prisma', prisma);
        app.set('socketio', null);
        app.set('logger', console);
        alice = await seedUser(prisma);
        bob = await seedUser(prisma);
        carol = await seedUser(prisma);
        const seeded = await seedBusiness(prisma);
        biz = seeded.biz;
        product = await prisma.businessProduct.update({
            where: { id: seeded.product.id },
            data: { priceUsdc: '12.50', isActive: true, isAvailable: true, stockQty: null },
        });
        const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        soldOut = await prisma.businessProduct.create({
            data: { businessProfileId: biz.id, name: 'Kelewele', priceUsdc: 3, slug: `promo-pg-86-${stamp}`, isActive: true, isAvailable: false },
        });
        // A section that is never serving: a one-minute window 12 hours away.
        const h = (new Date().getUTCHours() + 12) % 24;
        const hh = String(h).padStart(2, '0');
        section = await prisma.catalogSection.create({
            data: { businessProfileId: biz.id, name: 'Breakfast', availableFrom: `${hh}:00`, availableTo: `${hh}:01` },
        });
        breakfast = await prisma.businessProduct.create({
            data: { businessProfileId: biz.id, name: 'Waakye', priceUsdc: 4, slug: `promo-pg-bf-${stamp}`, isActive: true, isAvailable: true, catalogSectionId: section.id },
        });
    });

    afterAll(async () => {
        if (biz) {
            const orders = await prisma.businessOrder.findMany({ where: { businessProfileId: biz.id }, select: { id: true } });
            const ids = orders.map((o) => o.id);
            await prisma.businessOrderItem.deleteMany({ where: { orderId: { in: ids } } });
            await prisma.businessOrder.deleteMany({ where: { id: { in: ids } } });
            await prisma.businessPromotion.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessProduct.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.catalogSection.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.businessProfile.deleteMany({ where: { id: biz.id } });
        }
        await prisma?.$disconnect();
    });

    it('refuses a sold-out dish and one outside its serving window', async () => {
        const a = await checkout({ userId: alice.id, body: { items: [{ productId: soldOut.id, quantity: 1 }] } });
        expect(a.status).toBe(409);
        expect(a.body.code).toBe('ITEM_SOLD_OUT');
        const b = await checkout({ userId: alice.id, body: { items: [{ productId: breakfast.id, quantity: 1 }] } });
        expect(b.status).toBe(409);
        expect(b.body.code).toBe('ITEM_OUTSIDE_SERVING_HOURS');
    });

    it('applies a code, records it on the order and counts the use once', async () => {
        const promo = await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'PGTEN', name: 'Ten off', discountType: 'PERCENT', discountValue: '10',
                scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000),
                endDate: new Date(Date.now() + 86400000), usageLimit: 1,
            },
        });
        const first = await checkout({ userId: alice.id, body: { items: [{ productId: product.id, quantity: 2 }], promotionCode: 'pgten' } });
        expect(first.status).toBe(201);
        const order = await prisma.businessOrder.findUnique({ where: { id: first.body.data.order.id } });
        expect(order.amountUsdc.toString()).toBe('22.5');
        expect(order.discountAmount.toString()).toBe('2.5');
        expect(order.promotionCode).toBe('PGTEN');
        expect(order.promotionId).toBe(promo.id);
        expect((await prisma.businessPromotion.findUnique({ where: { id: promo.id } })).usageCount).toBe(1);

        // The limit of one is now used.
        const second = await checkout({ userId: bob.id, body: { items: [{ productId: product.id, quantity: 1 }], promotionCode: 'PGTEN' } });
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('PROMOTION_LIMIT_REACHED');
    });

    const promoData = (code, extra = {}) => ({
        businessProfileId: biz.id, code, name: code, discountType: 'PERCENT', discountValue: '10',
        scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000),
        endDate: new Date(Date.now() + 86400000), ...extra,
    });

    it('a retried checkout gets its order back even after the dish sold out', async () => {
        const dish = await prisma.businessProduct.create({
            data: { businessProfileId: biz.id, name: 'Jollof', priceUsdc: 5, stockQty: null, slug: `promo-pg-retry-${Date.now()}`, isActive: true, isAvailable: true },
        });
        const body = { idempotencyKey: `retry-86-${Date.now()}`, items: [{ productId: dish.id, quantity: 1 }] };
        const first = await checkout({ userId: alice.id, body: { ...body } });
        expect(first.status).toBe(201);
        await prisma.businessProduct.update({ where: { id: dish.id }, data: { isAvailable: false } });
        const retry = await checkout({ userId: alice.id, body: { ...body } });
        expect(retry.status).toBe(200);
        expect(retry.body.data.idempotent).toBe(true);
        expect(retry.body.data.order.id).toBe(first.body.data.order.id);
    });

    it('a retry finishes a discount the first attempt did not apply', async () => {
        const promo = await prisma.businessPromotion.create({ data: promoData('PGRETRY') });
        const body = { idempotencyKey: `retry-promo-${Date.now()}`, items: [{ productId: product.id, quantity: 2 }], promotionCode: 'PGRETRY' };
        const first = await checkout({ userId: carol.id, body: { ...body } });
        expect(first.status).toBe(201);
        const id = first.body.data.order.id;
        // As if the discount step had failed after the order was written.
        await prisma.businessOrder.update({ where: { id }, data: { promotionId: null, promotionCode: null, discountAmount: null, amountUsdc: '25' } });
        await prisma.businessPromotion.update({ where: { id: promo.id }, data: { usageCount: 0 } });

        const retry = await checkout({ userId: carol.id, body: { ...body } });
        expect(retry.status).toBe(200);
        const order = await prisma.businessOrder.findUnique({ where: { id } });
        expect(order.promotionId).toBe(promo.id);
        expect(order.amountUsdc.toString()).toBe('22.5');
        expect((await prisma.businessPromotion.findUnique({ where: { id: promo.id } })).usageCount).toBe(1);
        // A further retry changes nothing.
        await checkout({ userId: carol.id, body: { ...body } });
        expect((await prisma.businessPromotion.findUnique({ where: { id: promo.id } })).usageCount).toBe(1);
    });

    it('a refused code releases the idempotency key: a retry is refused again, never a success', async () => {
        const promo = await prisma.businessPromotion.create({ data: promoData('PGGONE', { usageLimit: 1 }) });
        const key = `retry-gone-${Date.now()}`;
        const body = { idempotencyKey: key, items: [{ productId: product.id, quantity: 1 }], promotionCode: 'PGGONE' };
        const first = await checkout({ userId: bob.id, body: { ...body } });
        expect(first.status).toBe(201);
        const id = first.body.data.order.id;
        // Withdraw it as the refusal path does, then check the key is free.
        const promotionService = require('../services/promotionService');
        await prisma.businessOrder.update({ where: { id }, data: { promotionId: null } });
        await promotionService.withdrawUnpaidOrder(prisma, { id, escrowId: null });
        const withdrawn = await prisma.businessOrder.findUnique({ where: { id } });
        expect(withdrawn.status).toBe('CANCELLED');
        expect(withdrawn.idempotencyKey).toBeNull();

        const retry = await checkout({ userId: bob.id, body: { ...body } });
        expect(retry.status).toBe(409);
        expect(retry.body.code).toBe('PROMOTION_LIMIT_REACHED');
        expect(retry.body.success).toBe(false);
        expect(promo.id).toBeTruthy();
    });

    it('concurrent checkouts never use a single-use code twice', async () => {
        const promo = await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'PGRACE', name: 'Race', discountType: 'FLAT', discountValue: '1',
                scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000),
                endDate: new Date(Date.now() + 86400000), usageLimit: 1,
            },
        });
        const results = await Promise.all([alice, bob, carol].map((u) => checkout({
            userId: u.id, body: { items: [{ productId: product.id, quantity: 1 }], promotionCode: 'PGRACE' },
        })));
        expect(results.filter((r) => r.status === 201)).toHaveLength(1);
        expect((await prisma.businessPromotion.findUnique({ where: { id: promo.id } })).usageCount).toBe(1);
        const discounted = await prisma.businessOrder.count({ where: { promotionId: promo.id, status: 'AWAITING_PAYMENT' } });
        expect(discounted).toBe(1);
    });
});
