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
//   7. Only shop orders with a stored paymentMode DIRECT are pay-at-the-store:
//      a cedi ESCROW order before its escrow attaches, and an order with no
//      fulfilment, are never worked on or handed over.
//   8. Five wrong codes lock the handover (even to the right code) until the
//      customer gets a new code; the old code then stops working.
//   9. A paid handover is one write: DELIVERED and HANDED_OVER together.
//  10. The single-item order sets fulfilment and DIRECT, and shows in the
//      customer's shop orders.
//  11. The new-order buzz is sent once, after the promotion, with the cedi
//      amount the customer pays.
// =============================================================================

jest.mock('uuid', () => ({
    v4: () => `pg-ful-${Math.random().toString(36).slice(2, 10)}`,
}));

const { PrismaClient } = require('@prisma/client');
const live = require('../src/sockets/liveChannels');
const priceSvc = require('../services/businessPriceService');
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
    const orderBoundary = handlerOf(integrityRouter, '/:businessProfileId/order');
    const orderLegacy = handlerOf(legacyRouter, '/:businessProfileId/order');

    const app = {
        settings: {},
        get(k) { return this.settings[k]; },
        set(k, v) { this.settings[k] = v; },
    };
    const checkout = (userId, body, bizId = biz.id, [boundary, legacy] = [checkoutBoundary, checkoutLegacy]) => new Promise((resolve, reject) => {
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
        Promise.resolve(boundary(req, res, (err) => {
            if (err) return reject(err);
            return Promise.resolve(legacy(req, res)).catch(reject);
        })).catch(reject);
    });
    const singleOrder = (userId, body) => checkout(userId, body, biz.id, [orderBoundary, orderLegacy]);
    // An order written straight to the table, as another path would leave it.
    const rawOrder = (data) => prisma.businessOrder.create({
        data: {
            businessProfileId: biz.id, customerId: kofi.id, status: 'AWAITING_PAYMENT',
            orderRef: `ORD-RAW-${Math.random().toString(36).slice(2, 10)}`, title: 'Raw', amountUsdc: '10',
            ...data,
        },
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
            await prisma.businessPromotion.deleteMany({ where: { businessProfileId: { in: ids } } });
            await prisma.businessPrice.deleteMany({ where: { businessProductId: product?.id } }).catch(() => {});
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

        // Unassigned legacy orders do not need a delivery plan.
        const sent = await service.moveStage(prisma, { businessProfileId: biz.id, orderId, stage: 'OUT_FOR_DELIVERY' });
        expect(sent.history[0]).not.toHaveProperty('courier');
        expect(sent.stage).toBe('OUT_FOR_DELIVERY');

        // A store that turned delivery off.
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: { shopFulfilment: { delivery: false } } } });
        const off = await checkout(ama.id, cart({ fulfilment: 'DELIVERY', addressId: home.id }));
        expect(off).toMatchObject({ status: 409, body: { code: 'DELIVERY_UNAVAILABLE' } });
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: {} } });
    });

    it('requires the buyer to approve a separate rider fee again after a courier switch', async () => {
        const order = await rawOrder({ currency: 'GHS', amountGhs: '80', amountUsdc: null,
            fulfilment: 'DELIVERY', paymentMode: 'DIRECT', awaitingShop: false });
        const args = { businessProfileId: biz.id, orderId: order.id };
        const courier = { kind: 'IN_HOUSE' };
        const backup = { kind: 'COURIER', name: 'Parcel Desk' };
        const charge = { courier, amountGhs: '6.50', version: 0 };
        const send = (input, extra = {}) => service.deliveryFee(prisma, { ...args, userId: owner.id, input, ...extra });
        const answer = (input, userId = kofi.id) => service.deliveryFee(prisma, {
            orderId: order.id, userId, deciding: true, input: { ...input, decision: input.decision ?? 'ACCEPTED' },
        });
        const dispatch = expectedCourier => service.moveStage(prisma, { ...args, stage: 'OUT_FOR_DELIVERY', expectedCourier, actorId: owner.id });
        await service.writeStoreOptions(prisma, biz.id, { delivery: true, deliveryPlan: { inHouse: true, couriers: [backup.name] } });
        try {
            await service.chooseCourier(prisma, { ...args, courier, previous: null });
            expect((await service.staffOrder(prisma, args)).canOfferDeliveryFee).toBe(true);
            await expectRefusal(send(charge, { businessProfileId: other.id }), 404, 'ORDER_NOT_FOUND');
            await expectRefusal(send({ ...charge, amountGhs: '6.501' }), 400, 'INVALID_DELIVERY_FEE');
            const first = await send(charge);
            expect(first.fee).toMatchObject({ version: 1, amountGhs: '6.50', status: 'PENDING' });
            expect((await send(charge)).repeated).toBe(true);
            const review = { ...charge, version: 1 };
            await expectRefusal(answer(review, ama.id), 404, 'ORDER_NOT_FOUND');
            await expectRefusal(answer({ ...review, amountGhs: '0.00' }), 409, 'FEE_CHANGED');
            await expectRefusal(service.handOver(prisma, {
                ...args, code: service.pickupCodeFor(order.id), collected: true, actorId: owner.id,
            }), 409, 'DELIVERY_REVIEW');
            await expectRefusal(dispatch(courier), 409, 'DELIVERY_REVIEW');
            expect((await answer({ ...review, decision: 'DECLINED' })).fee.status).toBe('DECLINED');
            await expectRefusal(dispatch(courier), 409, 'DELIVERY_REVIEW');
            await send(review);
            await expectRefusal(answer(review), 409, 'FEE_CHANGED');
            const second = { ...charge, version: 2 };
            const pair = await Promise.all([answer(second), answer(second)]);
            expect(pair.filter(r => r.repeated)).toHaveLength(1);
            await service.chooseCourier(prisma, { ...args, courier: backup, previous: courier });
            await expectRefusal(dispatch(backup), 409, 'DELIVERY_REVIEW');
            const next = { courier: backup, version: 2, amountGhs: '0.00' };
            await send(next);
            await prisma.deliveryFeeOffer.updateMany({ where: { orderId: order.id, version: 3 },
                data: { createdAt: new Date(Date.now() - 60000), expiresAt: new Date(Date.now() - 1000) } });
            await expectRefusal(answer({ ...next, version: 3 }), 409, 'FEE_CHANGED');
            await send({ ...next, version: 3 });
            await answer({ ...next, version: 4 });
            await dispatch(backup);
            const mine = await service.customerOrder(prisma, { orderId: order.id, userId: kofi.id });
            expect(mine.deliveryFee).toMatchObject({ status: 'ACCEPTED', courier: backup, version: 4, amountGhs: '0.00' });
            expect(String((await prisma.businessOrder.findUnique({ where: { id: order.id } })).amountGhs)).toBe('80');
        } finally {
            await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: {} } });
            await prisma.businessOrder.delete({ where: { id: order.id } });
        }
    });

    it('requires the exact delivery fee reviewed by staff before dispatch or switching service', async () => {
        const order = await rawOrder({ currency: 'GHS', amountGhs: '80', amountUsdc: null,
            fulfilment: 'DELIVERY', paymentMode: 'DIRECT', awaitingShop: false });
        const args = { businessProfileId: biz.id, orderId: order.id };
        const courier = { kind: 'IN_HOUSE' };
        const backup = { kind: 'COURIER', name: 'Parcel Desk' };
        const change = expectedDeliveryFeeVersion => service.chooseCourier(prisma, {
            ...args, previous: courier, courier: backup, expectedDeliveryFeeVersion,
        });
        const dispatch = expectedDeliveryFeeVersion => service.moveStage(prisma, {
            ...args, stage: 'OUT_FOR_DELIVERY', actorId: owner.id, expectedCourier: courier, expectedDeliveryFeeVersion,
        });
        await service.writeStoreOptions(prisma, biz.id, { delivery: true, deliveryPlan: { inHouse: true, couriers: [backup.name] } });
        try {
            await service.chooseCourier(prisma, { ...args, courier, previous: null, expectedDeliveryFeeVersion: null });
            const quote = { courier, amountGhs: '6.50' };
            for (const version of [0, 1]) {
                await service.deliveryFee(prisma, { ...args, userId: owner.id, input: { ...quote, version } });
            }
            await service.deliveryFee(prisma, { orderId: order.id, userId: kofi.id, deciding: true,
                input: { ...quote, version: 2, decision: 'ACCEPTED' } });
            for (const action of [change, dispatch]) {
                await expectRefusal(action('2'), 400, 'INVALID_DELIVERY_FEE');
                await expectRefusal(action(null), 409, 'FEE_CHANGED');
                await expectRefusal(action(1), 409, 'FEE_CHANGED');
            }
            const saved = await service.staffOrder(prisma, args);
            expect(saved).toMatchObject({ courier, deliveryFee: { version: 2, status: 'ACCEPTED' }, history: [] });
            expect((await dispatch(2)).stage).toBe('OUT_FOR_DELIVERY');
        } finally {
            await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: {} } });
            await prisma.businessOrder.delete({ where: { id: order.id } });
        }
    });

    it('chooses only configured services and prevents competing assignments and customer leaks', async () => {
        const home = await service.createAddress(prisma, ama.id, { line1: '13 West Rd' });
        const res = await checkout(ama.id, cart({ fulfilment: 'DELIVERY', addressId: home.id }));
        expect(res.status).toBe(201);
        const orderId = res.body.data.order.id;
        const args = { businessProfileId: biz.id, orderId };
        const own = { kind: 'IN_HOUSE' };
        const courier = { kind: 'COURIER', name: 'Parcel Desk' };
        const choose = (choice, previous = null, extra = {}) =>
            service.chooseCourier(prisma, { ...args, previous, courier: choice, ...extra });
        await service.writeStoreOptions(prisma, biz.id, { deliveryPlan: { inHouse: true, couriers: [courier.name] } });
        try {
            const initial = await service.staffOrder(prisma, args);
            expect(initial.courierOptions).toEqual([own, courier]);
            await expectRefusal(service.moveStage(prisma, { ...args, stage: 'OUT_FOR_DELIVERY', expectedCourier: null }), 409, 'COURIER_REQUIRED');
            await expectRefusal(choose({ kind: 'COURIER', name: 'Unknown' }), 409, 'COURIER_UNAVAILABLE');
            await expectRefusal(choose({ ...own, secret: 'extra' }), 409, 'COURIER_UNAVAILABLE');
            const pickup = await checkout(kofi.id, cart());
            await expectRefusal(choose(own, null, { orderId: pickup.body.data.order.id }), 409, 'DELIVERY_REQUIRED');
            await expectRefusal(choose(own, null, { orderId: 'missing' }), 404, 'ORDER_NOT_FOUND');
            const results = await Promise.allSettled([choose(own), choose(courier)]);
            expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
            expect(results.find(r => r.status === 'rejected').reason.code).toBe('ORDER_CHANGED');
            const saved = await service.staffOrder(prisma, args);
            const backup = saved.courier.kind === 'IN_HOUSE' ? courier : own;
            expect((await choose(saved.courier)).courier).toEqual(saved.courier);
            expect((await choose(backup, saved.courier)).courier).toEqual(backup);
            const mine = await service.customerOrder(prisma, { orderId, userId: ama.id });
            expect(mine).not.toHaveProperty('courier');
            expect(mine).not.toHaveProperty('courierOptions');
            const legacy = require('../services/businessOrderService');
            expect(await legacy.getOrder(prisma, { orderId })).not.toHaveProperty('shopCourier');
            const history = await legacy.listOrdersForCustomer(prisma, { customerId: ama.id });
            expect(history.orders.find(order => order.id === orderId)).not.toHaveProperty('shopCourier');
            const dispatch = (expectedCourier = backup) => service.moveStage(prisma, { ...args, stage: 'OUT_FOR_DELIVERY', actorId: owner.id, expectedCourier });
            await expectRefusal(dispatch(null), 409, 'ORDER_CHANGED');
            await expectRefusal(dispatch(saved.courier), 409, 'ORDER_CHANGED');
            const reverse = () => service.stepBack(prisma, { ...args, from: 'OUT_FOR_DELIVERY', actorId: owner.id });
            const withoutBackup = { inHouse: backup.kind !== 'IN_HOUSE', couriers: backup.kind === 'IN_HOUSE' ? [courier.name] : [] };
            await service.writeStoreOptions(prisma, biz.id, { deliveryPlan: withoutBackup });
            await expectRefusal(dispatch(), 409, 'COURIER_UNAVAILABLE');
            expect((await service.staffOrder(prisma, args)).history).toEqual([]);
            await service.writeStoreOptions(prisma, biz.id, { deliveryPlan: { inHouse: true, couriers: [courier.name] } });
            const sends = await Promise.allSettled([dispatch(), dispatch()]);
            expect(sends.filter(r => r.status === 'fulfilled')).toHaveLength(1);
            expect((await service.staffOrder(prisma, args)).history).toMatchObject([{ step: 'OUT_FOR_DELIVERY', courier: backup }]);
            await expectRefusal(choose(saved.courier, backup), 409, 'ALREADY_SENT');
            await reverse();
            await choose(saved.courier, backup);
            await expectRefusal(dispatch(backup), 409, 'ORDER_CHANGED');
            const sent = await dispatch(saved.courier);
            expect(sent.history).toMatchObject([
                { step: 'OUT_FOR_DELIVERY', courier: backup }, { step: 'TAKEN_BACK' },
                { step: 'OUT_FOR_DELIVERY', courier: saved.courier },
            ]);
            const customer = await service.customerOrder(prisma, { orderId, userId: ama.id });
            expect(customer).not.toHaveProperty('history');
            expect(JSON.stringify(customer)).not.toContain(courier.name);
            await reverse();
            await service.writeStoreOptions(prisma, biz.id, { delivery: false });
            await expectRefusal(choose(saved.courier, backup), 409, 'COURIER_UNAVAILABLE');
            await service.writeStoreOptions(prisma, biz.id, { delivery: true });
            await prisma.businessOrder.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
            await expectRefusal(choose(saved.courier, backup), 409, 'ORDER_CLOSED');
        } finally {
            await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: {} } });
        }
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

    it('works on pay-at-the-store orders only when checkout stored DIRECT', async () => {
        const direct = (await checkout(kofi.id, cart())).body.data.order.id;
        expect((await prisma.businessOrder.findUnique({ where: { id: direct } })).paymentMode).toBe('DIRECT');

        // A cedi ESCROW order in the moment before its escrow attaches.
        const gap = await rawOrder({ fulfilment: 'PICKUP', paymentMode: 'ESCROW', currency: 'GHS', amountGhs: '50', amountUsdc: null });
        // An older order: no stored mode.
        const legacyRow = await rawOrder({ fulfilment: 'PICKUP', paymentMode: null });
        // Not a shop order at all (no fulfilment).
        const plain = await rawOrder({ paymentMode: 'DIRECT' });

        const open = (await service.listStaffOrders(prisma, { businessProfileId: biz.id })).map(o => o.id);
        expect(open).toContain(direct);
        for (const o of [gap, legacyRow, plain]) expect(open).not.toContain(o.id);

        for (const o of [gap, legacyRow]) {
            const code = service.pickupCodeFor(o.id);
            await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId: o.id, code, collected: true }), 409, 'ORDER_NOT_PAID');
            await expectRefusal(service.moveStage(prisma, { businessProfileId: biz.id, orderId: o.id, stage: 'PACKED' }), 409, 'ORDER_NOT_PAID');
            expect((await prisma.businessOrder.findUnique({ where: { id: o.id } })).status).toBe('AWAITING_PAYMENT');
        }
        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId: plain.id, code: service.pickupCodeFor(plain.id), collected: true }), 404, 'ORDER_NOT_FOUND');
        await expectRefusal(service.customerOrder(prisma, { userId: kofi.id, orderId: plain.id }), 404, 'ORDER_NOT_FOUND');
    });

    it('locks the handover after five wrong codes until the customer gets a new code', async () => {
        const orderId = (await checkout(kofi.id, cart())).body.data.order.id;
        const mine = await service.customerOrder(prisma, { userId: kofi.id, orderId });
        const wrong = mine.pickupCode === '000000' ? '111111' : '000000';
        const logger = require('../src/config/logger');
        const warn = jest.spyOn(logger, 'warn');
        try {
            for (let i = 1; i <= 4; i += 1) {
                await expect(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: wrong, collected: true }))
                    .rejects.toMatchObject({ status: 409, code: 'PICKUP_CODE_MISMATCH', message: expect.stringContaining(`${5 - i} tr`) });
            }
            await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: wrong, collected: true }), 423, 'PICKUP_LOCKED');
            const failures = warn.mock.calls.filter(([, msg]) => msg === '[shopFulfilment] wrong pickup code');
            expect(failures).toHaveLength(5);
            expect(failures[4][0]).toMatchObject({ orderId, businessProfileId: biz.id, attempts: 5, locked: true });
        } finally {
            warn.mockRestore();
        }
        // Locked even to the right code, and the staff read says so.
        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: mine.pickupCode, collected: true }), 423, 'PICKUP_LOCKED');
        expect((await service.listStaffOrders(prisma, { businessProfileId: biz.id })).find(o => o.id === orderId).pickupLocked).toBe(true);

        // Only the customer, and only their own order, gets a new code.
        await expectRefusal(service.refreshPickupCode(prisma, { userId: ama.id, orderId }), 404, 'ORDER_NOT_FOUND');
        const fresh = await service.refreshPickupCode(prisma, { userId: kofi.id, orderId });
        expect(fresh.pickupCode).toMatch(/^\d{6}$/);
        expect(fresh.pickupCode).not.toBe(mine.pickupCode);
        expect(fresh.pickupLocked).toBe(false);
        const row = await prisma.businessOrder.findUnique({ where: { id: orderId } });
        expect(row).toMatchObject({ pickupCodeVersion: 1, pickupFailedAttempts: 0, pickupLockedAt: null });

        // The old code no longer works; the new one does.
        await expectRefusal(service.handOver(prisma, { businessProfileId: biz.id, orderId, code: mine.pickupCode, collected: true }), 409, 'PICKUP_CODE_MISMATCH');
        const done = await service.handOver(prisma, { businessProfileId: biz.id, orderId: null, code: fresh.pickupQr, collected: true, actorId: owner.id });
        expect(done).toMatchObject({ status: 'COMPLETED', stage: 'HANDED_OVER' });
        await expectRefusal(service.refreshPickupCode(prisma, { userId: kofi.id, orderId }), 409, 'ORDER_CLOSED');
    });

    // Complete another request after the staff read, before its write. Use a
    // real second query instead of timing a race with sleep.
    const afterRead = (id, change) => {
        let ran = false;
        return prisma.$extends({ query: { businessOrder: {
            async findFirst({ args, query }) {
                const row = await query(args);
                if (!ran && row?.id === id) {
                    ran = true;
                    await change();
                }
                return row;
            },
        } } });
    };

    it.each([
        ['AWAITING_PAYMENT', 'PICKUP', true],
        ['AWAITING_PAYMENT', 'DELIVERY', true],
        ['PAID', 'PICKUP', true],
        ['AWAITING_PAYMENT', 'PICKUP', false],
    ])('code renewal wins over an in-flight %s %s handover, correct code %s', async (status, fulfilment, correct) => {
        const order = await rawOrder({ fulfilment, paymentMode: 'DIRECT', status });
        const orderId = order.id;
        const staff = afterRead(orderId, () => service.refreshPickupCode(prisma, { userId: kofi.id, orderId }));
        const original = service.pickupCodeFor(orderId);
        const code = correct ? original : (original === '000000' ? '111111' : '000000');
        await expectRefusal(service.handOver(staff, {
            businessProfileId: biz.id, orderId, code, actorId: owner.id, collected: true,
        }), 409, 'ORDER_CHANGED');
        expect(await prisma.businessOrder.findUnique({ where: { id: orderId } })).toMatchObject({
            status, pickupCodeVersion: 1, pickupFailedAttempts: 0, pickupLockedAt: null, handedOverById: null, deliveredAt: null,
        });
    });

    it.each(['PAID', 'AWAITING_PAYMENT'])('requires dispatch again after a free delivery is recalled (%s)', async status => {
        const courier = { kind: 'IN_HOUSE' };
        const settings = await prisma.businessProfile.findUnique({ where: { id: biz.id } });
        await service.writeStoreOptions(prisma, biz.id, { delivery: true, deliveryPlan: { inHouse: true, couriers: [] } });
        try {
            const order = await rawOrder({ fulfilment: 'DELIVERY', paymentMode: 'DIRECT', status, shopCourier: courier });
            const args = { orderId: order.id, businessProfileId: biz.id, actorId: owner.id };
            const deliver = () => service.handOver(prisma, { ...args, collected: true, code: service.pickupCodeFor(order.id) });
            const dispatch = () => service.moveStage(prisma, { ...args, stage: 'OUT_FOR_DELIVERY', expectedCourier: courier });
            await expectRefusal(deliver(), 409, 'DISPATCH_REQUIRED');
            expect((await dispatch()).dispatchRequired).toBe(false);
            expect((await service.stepBack(prisma, { ...args, from: 'OUT_FOR_DELIVERY' })).dispatchRequired).toBe(true);
            await expectRefusal(deliver(), 409, 'DISPATCH_REQUIRED');
            await dispatch();
            expect((await deliver()).stage).toBe('HANDED_OVER');

            const legacy = await rawOrder({ fulfilment: 'DELIVERY', paymentMode: 'DIRECT', status });
            const old = await service.handOver(prisma, { ...args, orderId: legacy.id, collected: true, code: service.pickupCodeFor(legacy.id) });
            expect(old.stage).toBe('HANDED_OVER');
        } finally {
            await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: settings.businessMeta ?? {} } });
        }
    });

    it('stops a handover if another worker reassigned a delivery after the review', async () => {
        const order = await rawOrder({ fulfilment: 'DELIVERY', paymentMode: 'DIRECT', shopCourier: { kind: 'IN_HOUSE' } });
        const rider = { kind: 'COURIER', name: 'Parcel Desk' };
        const staff = afterRead(order.id, () => prisma.businessOrder.update({
            where: { id: order.id }, data: { shopCourier: rider },
        }));
        await expectRefusal(service.handOver(staff, {
            businessProfileId: biz.id, orderId: order.id, code: service.pickupCodeFor(order.id), actorId: owner.id, collected: true,
        }), 409, 'ORDER_CHANGED');
        expect(await prisma.businessOrder.findUnique({ where: { id: order.id } })).toMatchObject({
            status: 'AWAITING_PAYMENT', shopCourier: rider, handedOverById: null, deliveredAt: null,
        });
    });

    it('hands a paid order over in one write: delivered and handed over together', async () => {
        const paid = await rawOrder({ fulfilment: 'PICKUP', paymentMode: 'DIRECT', status: 'PAID' });
        const code = service.pickupCodeFor(paid.id);
        const done = await service.handOver(prisma, { businessProfileId: biz.id, orderId: paid.id, code, actorId: owner.id });
        expect(done).toMatchObject({ status: 'DELIVERED', stage: 'HANDED_OVER' });
        const row = await prisma.businessOrder.findUnique({ where: { id: paid.id } });
        expect(row).toMatchObject({ status: 'DELIVERED', shopStage: 'HANDED_OVER', handedOverById: owner.id });
        expect(row.deliveredAt).not.toBeNull();
        expect(row.shopStageAt).not.toBeNull();
        expect((await service.listStaffOrders(prisma, { businessProfileId: biz.id, view: 'done' })).map(o => o.id)).toContain(paid.id);

        // If the delivered claim fails, the handover step is not written either.
        const stale = await rawOrder({ fulfilment: 'PICKUP', paymentMode: 'DIRECT', status: 'PAID' });
        const { markDelivered } = require('../services/businessOrderService');
        await prisma.businessOrder.update({ where: { id: stale.id }, data: { status: 'REFUNDED' } });
        await expect(markDelivered(prisma, {
            orderId: stale.id, businessProfileId: biz.id, extraData: { shopStage: 'HANDED_OVER', shopStageAt: new Date() },
        })).rejects.toThrow(/PAID status/);
        expect((await prisma.businessOrder.findUnique({ where: { id: stale.id } })).shopStage).toBeNull();
    });

    it('the single-item order is a shop order too', async () => {
        const res = await singleOrder(kofi.id, { productId: product.id, quantity: 1, fulfilment: 'PICKUP' });
        expect(res.status).toBe(201);
        const id = res.body.data.order.id;
        const row = await prisma.businessOrder.findUnique({ where: { id } });
        expect(row).toMatchObject({ fulfilment: 'PICKUP', paymentMode: 'DIRECT' });
        expect((await service.customerOrders(prisma, { userId: kofi.id })).map(o => o.id)).toContain(id);

        const omitted = await singleOrder(kofi.id, { productId: product.id, quantity: 1 });
        expect((await prisma.businessOrder.findUnique({ where: { id: omitted.body.data.order.id } })).fulfilment).toBe('PICKUP');
        const bad = await singleOrder(kofi.id, { productId: product.id, quantity: 1, fulfilment: 'DELIVERY' });
        expect(bad).toMatchObject({ status: 400, body: { code: 'ADDRESS_REQUIRED' } });
    });

    it('buzzes the staff once, after the promotion, with the cedi amount paid', async () => {
        await prisma.$transaction((tx) => priceSvc.setPrice(tx, {
            businessProductId: product.id, amountGhs: '100.00', confirmedByType: 'BUSINESS', confirmedById: 'owner', confirm: true,
        }));
        await prisma.businessPromotion.create({
            data: {
                businessProfileId: biz.id, code: 'SHOPTEN', name: 'Ten off', discountType: 'PERCENT', discountValue: '10',
                scope: 'ORDER', applicableProductIds: [], startDate: new Date(Date.now() - 86400000),
                endDate: new Date(Date.now() + 86400000), usageLimit: 5,
            },
        });
        const sent = [];
        const target = { to() { return target; }, emit: (event, payload) => sent.push([event, payload]) };
        live.setLiveIO({ to: () => target });
        let res;
        try {
            res = await checkout(kofi.id, cart({ currency: 'GHS', promotionCode: 'SHOPTEN' }));
        } finally {
            live.setLiveIO(null);
        }
        expect(res.status).toBe(201);
        const order = await prisma.businessOrder.findUnique({ where: { id: res.body.data.order.id } });
        expect(order.amountGhs.toFixed(2)).toBe('90.00');
        const buzzes = sent.filter(([event]) => event === 'shop_order_new');
        expect(buzzes).toHaveLength(1);
        expect(buzzes[0][1]).toMatchObject({ orderId: order.id, currency: 'GHS', amount: '90.00', fulfilment: 'PICKUP' });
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
