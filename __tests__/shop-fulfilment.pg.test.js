'use strict';

// =============================================================================
// Shop fulfilment on real PostgreSQL (services/shopFulfilmentService.js and
// the checkout in routes/storefrontRoutes.js):
//   1. Saved addresses: the first is the default, a new default replaces the
//      old one, deleting the default promotes another, and nobody reaches
//      another customer's address.
//   2. Checkout with delivery copies the customer's own address onto the
//      order; editing the address later leaves the order alone. Delivery
//      without an address, with someone else's, or at a store that does not
//      deliver is refused and writes nothing. Omitted fulfilment is a pickup.
//   3. Steps go forward only, follow the fulfilment, and a foreign business
//      cannot move them.
//   4. Handover: no code, a wrong code, or an uncollected pay-at-the-store
//      payment are refused; the right code (typed or the scanned QR)
//      completes the order and records who handed it over.
//   5. Staff reads never carry the pickup code; the customer's read does,
//      only while the order is open.
//   6. The store's own pickup/delivery switches merge into businessMeta.
// =============================================================================

jest.mock('uuid', () => ({
    v4: () => `pg-ful-${Math.random().toString(36).slice(2, 10)}`,
}));

const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('shop fulfilment (PostgreSQL)', () => {
    let prisma;
    let ama, kofi, biz, owner, other;
    const service = require('../services/shopFulfilmentService');

    const integrityRouter = require('../routes/storefrontCheckoutIntegrityRoutes');
    const legacyRouter = require('../routes/storefrontRoutes');
    const handlerOf = (router, routePath) => {
        const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods.post);
        if (!layer) throw new Error(`route not mounted: ${routePath}`);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const checkoutBoundary = handlerOf(integrityRouter, '/:businessProfileId/checkout');
    const checkoutLegacy = handlerOf(legacyRouter, '/:businessProfileId/checkout');

    const app = {
        settings: {},
        get(k) { return this.settings[k]; },
        set(k, v) { this.settings[k] = v; },
    };
    const checkout = (userId, body, bizId = biz.id) => new Promise((resolve, reject) => {
        const req = {
            method: 'POST', headers: {}, params: { businessProfileId: bizId }, query: {}, body,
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
        Promise.resolve(checkoutBoundary(req, res, (err) => {
            if (err) return reject(err);
            return Promise.resolve(checkoutLegacy(req, res)).catch(reject);
        })).catch(reject);
    });

    let product;
    const cart = (extra = {}) => ({ items: [{ productId: product.id, quantity: 1 }], paymentMode: 'DIRECT', ...extra });
    const expectRefusal = async (promise, status, code) => {
        await expect(promise).rejects.toMatchObject({ status, code });
    };

    beforeAll(async () => {
        process.env.PICKUP_CODE_SECRET = 'pg-test-pickup-secret';
        prisma = new PrismaClient();
        app.set('prisma', prisma);
        app.set('socketio', null);
        ama = await seedUser(prisma);
        kofi = await seedUser(prisma);
        ({ biz, owner } = await seedBusiness(prisma));
        ({ biz: other } = await seedBusiness(prisma));
        product = await prisma.businessProduct.create({
            data: {
                businessProfileId: biz.id, name: 'Tecno Spark 20', priceUsdc: '120.00',
                slug: `ful-${Date.now()}`, isActive: true, isAvailable: true,
            },
        });
    });

    afterAll(async () => {
        if (prisma) {
            const ids = [biz?.id, other?.id].filter(Boolean);
            const rows = await prisma.businessOrder.findMany({ where: { businessProfileId: { in: ids } }, select: { id: true } });
            if (rows.length) {
                await prisma.businessOrderItem.deleteMany({ where: { orderId: { in: rows.map(r => r.id) } } });
                await prisma.businessOrder.deleteMany({ where: { id: { in: rows.map(r => r.id) } } });
            }
            await prisma.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
            await prisma.customerAddress.deleteMany({ where: { userId: { in: [ama?.id, kofi?.id].filter(Boolean) } } });
            await prisma.$disconnect();
        }
    });

    it('keeps saved addresses per customer, with one default', async () => {
        const home = await service.createAddress(prisma, ama.id, { label: 'Home', line1: '12 Oxford St', area: 'Osu', city: 'Accra', phone: '+233 24 000 0000' });
        expect(home.isDefault).toBe(true);
        const work = await service.createAddress(prisma, ama.id, { label: 'Work', line1: '4 Liberation Rd', isDefault: true });
        expect(work.isDefault).toBe(true);
        let list = await service.listAddresses(prisma, ama.id);
        expect(list.map(a => [a.label, a.isDefault])).toEqual([['Work', true], ['Home', false]]);

        await expectRefusal(service.createAddress(prisma, ama.id, { line1: '  ' }), 400, 'ADDRESS_LINE_REQUIRED');
        await expectRefusal(service.createAddress(prisma, ama.id, { line1: 'x', phone: 'call me' }), 400, 'ADDRESS_PHONE_INVALID');
        await expectRefusal(service.updateAddress(prisma, kofi.id, home.id, { line1: 'Mine now' }), 404, 'ADDRESS_NOT_FOUND');
        await expectRefusal(service.deleteAddress(prisma, kofi.id, home.id), 404, 'ADDRESS_NOT_FOUND');
        expect(await service.listAddresses(prisma, kofi.id)).toEqual([]);

        await service.deleteAddress(prisma, ama.id, work.id);
        list = await service.listAddresses(prisma, ama.id);
        expect(list.map(a => [a.label, a.isDefault])).toEqual([['Home', true]]);
    });

    it('copies the delivery address onto the order, and refuses a delivery it cannot make', async () => {
        const [home] = await service.listAddresses(prisma, ama.id);
        const before = await prisma.businessOrder.count({ where: { businessProfileId: biz.id } });

        const noAddress = await checkout(ama.id, cart({ fulfilment: 'DELIVERY' }));
        expect(noAddress).toMatchObject({ status: 400, body: { code: 'ADDRESS_REQUIRED' } });
        const theirs = await checkout(kofi.id, cart({ fulfilment: 'DELIVERY', addressId: home.id }));
        expect(theirs).toMatchObject({ status: 404, body: { code: 'ADDRESS_NOT_FOUND' } });
        const odd = await checkout(ama.id, cart({ fulfilment: 'DRONE' }));
        expect(odd).toMatchObject({ status: 400, body: { code: 'INVALID_FULFILMENT' } });
        expect(await prisma.businessOrder.count({ where: { businessProfileId: biz.id } })).toBe(before);

        const res = await checkout(ama.id, cart({ fulfilment: 'delivery', addressId: home.id, idempotencyKey: `del-${Date.now()}` }));
        expect(res.status).toBe(201);
        const orderId = res.body.data.order.id;
        await service.updateAddress(prisma, ama.id, home.id, { line1: '99 New Rd' });
        const row = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { fulfilment: true, deliveryAddress: true } });
        expect(row.fulfilment).toBe('DELIVERY');
        expect(row.deliveryAddress).toMatchObject({ addressId: home.id, line1: '12 Oxford St', area: 'Osu', city: 'Accra' });

        const pickup = await checkout(kofi.id, cart());
        expect(pickup.status).toBe(201);
        const pickupRow = await prisma.businessOrder.findUnique({ where: { id: pickup.body.data.order.id }, select: { fulfilment: true, deliveryAddress: true } });
        expect(pickupRow).toEqual({ fulfilment: 'PICKUP', deliveryAddress: null });

        // A store that turned delivery off.
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: { shopFulfilment: { delivery: false } } } });
        const off = await checkout(ama.id, cart({ fulfilment: 'DELIVERY', addressId: home.id }));
        expect(off).toMatchObject({ status: 409, body: { code: 'DELIVERY_UNAVAILABLE' } });
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: {} } });
    });

    it('moves steps forward only, by the fulfilment, for its own business', async () => {
        const res = await checkout(kofi.id, cart({ fulfilment: 'PICKUP' }));
        const orderId = res.body.data.order.id;

        const accepted = await service.moveStage(prisma, { businessProfileId: biz.id, orderId, stage: 'accepted' });
        expect(accepted).toMatchObject({ stage: 'ACCEPTED', payment: 'AT_STORE', nextStages: ['PACKED', 'READY'] });
        await expectRefusal(service.moveStage(prisma, { businessProfileId: biz.id, orderId, stage: 'ACCEPTED' }), 409, 'STAGE_NOT_FORWARD');
        await expectRefusal(service.moveStage(prisma, { businessProfileId: biz.id, orderId, stage: 'OUT_FOR_DELIVERY' }), 409, 'WRONG_STAGE_FOR_FULFILMENT');
        await expectRefusal(service.moveStage(prisma, { businessProfileId: biz.id, orderId, stage: 'HANDED_OVER' }), 400, 'INVALID_STAGE');
        await expectRefusal(service.moveStage(prisma, { businessProfileId: other.id, orderId, stage: 'PACKED' }), 404, 'ORDER_NOT_FOUND');

        const ready = await service.moveStage(prisma, { businessProfileId: biz.id, orderId, stage: 'READY' });
        expect(ready.stage).toBe('READY');
        expect(ready.steps.map(s => [s.stage, s.done])).toEqual([
            ['PLACED', true], ['ACCEPTED', true], ['PACKED', true], ['READY', true], ['HANDED_OVER', false],
        ]);
        expect(ready).not.toHaveProperty('pickupCode');

        const listed = await service.listStaffOrders(prisma, { businessProfileId: biz.id });
        const mine = listed.find(o => o.id === orderId);
        expect(mine).toBeDefined();
        expect(JSON.stringify(listed)).not.toContain(service.pickupCodeFor(orderId));
        expect((await service.listStaffOrders(prisma, { businessProfileId: other.id })).find(o => o.id === orderId)).toBeUndefined();
    });

    it('hands over only with the right code, and only once', async () => {
        const res = await checkout(kofi.id, cart());
        const orderId = res.body.data.order.id;

        const mine = await service.customerOrder(prisma, { userId: kofi.id, orderId });
        expect(mine.pickupCode).toMatch(/^\d{6}$/);
        expect(mine.pickupQr).toBe(`azaman-pickup:v1:${orderId}:${mine.pickupCode}`);
        await expectRefusal(service.customerOrder(prisma, { userId: ama.id, orderId }), 404, 'ORDER_NOT_FOUND');

        const wrong = mine.pickupCode === '000000' ? '111111' : '000000';
        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: '' }), 400, 'PICKUP_CODE_REQUIRED');
        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: wrong, collected: true }), 409, 'PICKUP_CODE_MISMATCH');
        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: mine.pickupCode }), 409, 'PAYMENT_NOT_COLLECTED');
        await expectRefusal(service.handOver(prisma, { businessProfileId: other.id, orderId, code: mine.pickupCode, collected: true }), 404, 'ORDER_NOT_FOUND');

        // The scanned QR names the order itself.
        const done = await service.handOver(prisma, { businessProfileId: biz.id, orderId: null, code: mine.pickupQr, collected: true, actorId: owner.id });
        expect(done).toMatchObject({ id: orderId, status: 'COMPLETED', stage: 'HANDED_OVER', canHandOver: false, nextStages: [] });
        const row = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { handedOverById: true, completedAt: true } });
        expect(row.handedOverById).toBe(owner.id);
        expect(row.completedAt).not.toBeNull();

        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: mine.pickupCode, collected: true }), 409, 'ALREADY_HANDED_OVER');
        const after = await service.customerOrder(prisma, { userId: kofi.id, orderId });
        expect(after.pickupCode).toBeNull();
        expect(after.pickupQr).toBeNull();
        expect((await service.listStaffOrders(prisma, { businessProfileId: biz.id, view: 'done' })).map(o => o.id)).toContain(orderId);
        expect((await service.listStaffOrders(prisma, { businessProfileId: biz.id })).map(o => o.id)).not.toContain(orderId);
    });

    it('the store turns pickup or delivery off, never both, keeping its other settings', async () => {
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: { stayCheckIn: { allowIdCheck: true } } } });
        expect(await service.readStoreOptions(prisma, biz.id)).toEqual({ pickup: true, delivery: true });
        expect(await service.writeStoreOptions(prisma, biz.id, { delivery: false })).toEqual({ pickup: true, delivery: false });
        await expectRefusal(service.writeStoreOptions(prisma, biz.id, { pickup: false }), 409, 'FULFILMENT_NEEDS_ONE');
        await expectRefusal(service.writeStoreOptions(prisma, biz.id, { pickup: 'no' }), 400, 'INVALID_OPTION');
        const meta = (await prisma.businessProfile.findUnique({ where: { id: biz.id }, select: { businessMeta: true } })).businessMeta;
        expect(meta.stayCheckIn).toEqual({ allowIdCheck: true });
        expect(meta.shopFulfilment).toMatchObject({ pickup: true, delivery: false });
        await service.writeStoreOptions(prisma, biz.id, { delivery: true });
        await expectRefusal(service.readStoreOptions(prisma, 'no-such-store'), 404, 'STORE_NOT_FOUND');
    });

    it('a QR for one order does not open another', async () => {
        const a = (await checkout(kofi.id, cart())).body.data.order.id;
        const b = (await checkout(kofi.id, cart())).body.data.order.id;
        await expectRefusal(
            service.handOver(prisma, { businessProfileId: biz.id, orderId: b, code: service.pickupQrFor(a), collected: true }),
            409, 'PICKUP_CODE_WRONG_ORDER',
        );
    });
});
