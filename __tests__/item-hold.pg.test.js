'use strict';

/**
 * Holding an item for a buyer, on real PostgreSQL through the real checkout: the
 * last one is theirs for five minutes, then until somebody else wants it, and
 * money that comes after that is handed over for or sent back.
 *
 * Needs the stock triggers of infra/install-retail-checkout-integrity.js, as
 * storefront-checkout-variants-stock.pg.test.js does.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `hold-${Date.now()}-${(mockUuid += 1)}` }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');
const { installPaymentHistory, removePaymentHistory } = require('./helpers/paymentHistoryDatabase');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

run('holding an item (PostgreSQL)', () => {
    let db; let app; let owner; let biz; let ama; let kofi; let esi; let bag; let notices; let emitted;
    const key = process.env.ENCRYPTION_KEY;

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
        db = new PrismaClient();
        await installPaymentHistory(db);
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('logger', { info() {}, warn() {}, error() {} });
        app.set('notificationService', { sendNotification: async (n) => { notices.push(n); return { id: 'n' }; } });
        const io = { to: (room) => ({ to: (more) => io.to(`${room},${more}`), emit: (event, payload) => emitted.push({ room, event, payload }) }) };
        app.set('socketio', io);
        require('../src/sockets/liveChannels').setLiveIO(io);
        app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
        app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
        app.use('/api/storefront', require('../routes/storefrontRoutes'));
        [ama, kofi, esi] = await Promise.all([1, 2, 3].map(() => seedUser(db, { availableBalance: 0 })));
    }, 120000);
    afterAll(async () => {
        require('../src/sockets/liveChannels').setLiveIO(null);
        await db.orderExpirySetting.deleteMany({ where: { windowKey: 'shop.itemHoldMinutes' } });
        // Nothing is left for suites that read every shop.
        await db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await removePaymentHistory(db);
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    }, 120000);
    beforeEach(async () => {
        notices = []; emitted = [];
        await db.orderExpirySetting.deleteMany({ where: { windowKey: 'shop.itemHoldMinutes' } });
        const seeded = await seedBusiness(db, { owner: { availableBalance: 0 } });
        owner = seeded.owner;
        biz = await db.businessProfile.update({ where: { id: seeded.biz.id }, data: { category: 'RETAIL' } });
        await db.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Shop', address: 'Accra' } });
        bag = await product('Bag', 1);
        const shop = require('../services/shopReceipts');
        const method = { channel: 'MOMO', provider: 'MTN MoMo', accountName: 'SHOP', accountNumber: '0240000001' };
        const { revision } = await db.$transaction((tx) => shop.configure(tx, owner.id, biz.id, { method }));
        await db.$transaction((tx) => shop.approve(tx, 0, biz.id, revision, true));
    });

    async function product(name, stockQty) {
        const row = await db.businessProduct.create({
            data: { businessProfileId: biz.id, name, slug: `hold-${name}-${biz.id}`.toLowerCase(), priceUsdc: null, isActive: true, isAvailable: true, stockQty },
        });
        await db.$transaction((tx) => require('../services/businessPriceService').setPrice(tx, {
            businessProductId: row.id, amountGhs: '45.00', confirmedByType: 'BUSINESS', confirmedById: 'owner', confirm: true,
        }));
        return row;
    }

    const token = (user) => jwt.sign({ id: user.id, role: user.role, tokenVersion: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const call = (user, method, path) => request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token(user)}`);
    const buy = async (user, items = [[bag, 1]], route = 'checkout') => {
        const res = await call(user, 'post', `/storefront/${biz.id}/${route}`).send({
            currency: 'GHS', idempotencyKey: `hold-${user.id}-${Date.now()}-${Math.random()}`,
            ...(route === 'order' ? { productId: items[0][0].id, quantity: items[0][1] } : { paymentMode: 'DIRECT', items: items.map(([p, quantity]) => ({ productId: p.id, quantity })) }),
        });
        return { status: res.status, code: res.body.code, order: res.body.data?.order };
    };
    const at = (order) => `/external-payments/bills/ORDER/${order.id}`;
    const see = async (user, order) => (await call(user, 'get', at(order))).body.payment;
    const accept = async order => {
        const branch = await db.businessLocation.findFirst({ where: { businessProfileId: biz.id } });
        await call(owner, 'post', `/external-payments/shop/orders/${order.id}/accept`).send({ outlet: branch.id, amount: '45.00' }).expect(200);
    };
    const prove = async (user, order, more = {}) => {
        const now = await see(user, order);
        return call(user, 'post', `${at(order)}/proof/details`).send({
            version: now.version, revision: now.details?.revision, amount: '45.00', transactionId: '40012345678', readBy: 'TYPED', ...more,
        });
    };
    const late = (user, order, more = {}) => prove(user, order, { late: true, ...more });
    const answer = async (order, body) => {
        const now = await see(owner, order);
        return call(owner, 'post', `${at(order)}/review`).send({ version: now.version, type: 'CONFIRM', received: '45.00', checkedExternally: true, ...body });
    };
    /** As if the order had been made this long ago. */
    const aged = (order, ms) => db.businessOrder.update({ where: { id: order.id }, data: { heldUntil: new Date(Date.now() - ms + 5 * MIN) } });
    const state = async (order) => (await db.businessOrder.findUnique({ where: { id: order.id } }));
    const stock = async (p = bag) => (await db.businessProduct.findUnique({ where: { id: p.id } })).stockQty;
    const until = async (test) => { for (let i = 0; i < 100 && !test(); i += 1) await new Promise((r) => { setTimeout(r, 30); }); };

    test('the last one is held for five minutes, a platform setting', async () => {
        const { order } = await buy(ama);
        expect(await stock()).toBe(0);
        const seconds = (new Date((await state(order)).heldUntil) - Date.now()) / 1000;
        expect(seconds).toBeGreaterThan(280);
        expect(seconds).toBeLessThanOrEqual(300);
        expect(await see(ama, order)).toMatchObject({ details: null, hold: null, blocked: { code: 'WAITING_FOR_SHOP' } });
        expect((await prove(ama, order, { revision: 'old' })).status).toBe(409);
        await accept(order);
        expect((await see(ama, order)).hold).toMatchObject({ state: 'HELD' });
        expect(await buy(kofi)).toMatchObject({ status: 409, code: 'INSUFFICIENT_STOCK' });

        const settings = require('../services/orderExpirySettingsService');
        await expect(settings.setWindow(db, { key: 'shop.itemHoldMinutes', minutes: 2 })).rejects.toMatchObject({ code: 'OUT_OF_BOUNDS' });
        await expect(settings.setWindow(db, { key: 'shop.itemHoldMinutes', minutes: 9, businessProfileId: biz.id })).rejects.toMatchObject({ code: 'PLATFORM_ONLY' });
        await settings.setWindow(db, { key: 'shop.itemHoldMinutes', minutes: 10 });
        const scarf = await product('Scarf', 1);
        const second = await buy(ama, [[scarf, 1]], 'order');
        expect(second.order.awaitingShop).toBe(true);
        expect((new Date((await state(second.order)).heldUntil) - Date.now()) / 1000).toBeGreaterThan(580);
        // Nothing counted, nothing held.
        const beads = await product('Beads', null);
        expect((await state((await buy(ama, [[beads, 1]])).order)).heldUntil).toBeNull();
    });

    test('at 4:59 nobody can take it; at 5:01 the next buyer does, and the first is told at once', async () => {
        const { order } = await buy(ama);
        await accept(order);
        // To the second, by the database's own clock; the buying itself with room for a slow machine.
        const { takeableUnits } = require('../services/itemHold');
        await aged(order, 4 * MIN + 59 * 1000);
        expect((await takeableUnits(db, [bag.id])).get(bag.id)).toBeUndefined();
        await aged(order, 5 * MIN + 1000);
        expect((await takeableUnits(db, [bag.id])).get(bag.id)).toBe(1);
        expect((await takeableUnits(db, [bag.id], { buyer: ama.id })).size).toBe(0);
        await aged(order, 4 * MIN + 30 * 1000);
        expect((await buy(kofi)).code).toBe('INSUFFICIENT_STOCK');
        expect((await state(order)).status).toBe('AWAITING_PAYMENT');

        await aged(order, 5 * MIN + 1000);
        expect((await see(ama, order)).hold.state).toBe('UNTIL_WANTED');
        // Her own second order does not take the first.
        expect((await buy(ama)).code).toBe('INSUFFICIENT_STOCK');
        const next = await buy(kofi);
        expect(next.status).toBe(201);
        expect(await state(order)).toMatchObject({ status: 'CANCELLED', cancelReason: 'TAKEN_OVER' });
        expect(await stock()).toBe(0);
        const page = await see(ama, order);
        expect(page).toMatchObject({ state: 'CLOSED', closed: { reason: 'TAKEN' }, details: null, hold: null, next: ['ALREADY_PAID'] });
        await until(() => notices.some((n) => n.userId === ama.id));
        expect(notices.find((n) => n.userId === ama.id)).toMatchObject({ title: 'Somebody else bought it', actionPayload: { kind: 'ORDER', billId: order.id, state: 'CLOSED' } });
        expect(emitted.some((e) => e.event === 'outside_payment_updated' && e.room === `user_${ama.id}` && e.payload.state === 'CLOSED')).toBe(true);
        // What was sent by hand after that is refused: she must say it was already paid.
        expect((await prove(ama, order, { revision: 'x' })).body.code).toBe('BILL_CLOSED');
    });

    test('two buyers at the last item: exactly one gets it', async () => {
        const first = await Promise.all([buy(ama), buy(kofi)]);
        expect(first.map((r) => r.status).sort()).toEqual([201, 409]);
        const { order } = first.find((r) => r.order);
        await aged(order, 6 * MIN);
        const holder = order.customerId === ama.id ? kofi : ama;
        const second = await Promise.all([buy(holder), buy(esi), buy(holder), buy(esi)]);
        expect(second.filter((r) => r.status === 201)).toHaveLength(1);
        expect(second.filter((r) => r.code === 'INSUFFICIENT_STOCK')).toHaveLength(3);
        expect(await stock()).toBe(0);
        expect(await db.businessOrder.count({ where: { businessProfileId: biz.id, status: 'AWAITING_PAYMENT' } })).toBe(1);
    });

    test('proof stops the clock, also when it arrives together with the next buyer', async () => {
        const { order } = await buy(ama);
        await accept(order);
        await aged(order, 6 * MIN);
        await prove(ama, order);
        expect((await see(ama, order)).hold).toEqual({ until: null, state: 'KEPT' });
        expect((await buy(kofi)).code).toBe('INSUFFICIENT_STOCK');
        await call(owner, 'post', `${at(order)}/review`).send({ version: 1, type: 'PROBLEM', reason: 'NOT_RECEIVED' });
        expect((await buy(kofi)).code).toBe('INSUFFICIENT_STOCK');

        for (let i = 0; i < 5; i += 1) {
            const item = await product(`Race${i}`, 1);
            const { order: mine } = await buy(ama, [[item, 1]]);
            await accept(mine);
            await aged(mine, 6 * MIN);
            const { revision } = (await see(ama, mine)).details;
            const [proof, taken] = await Promise.all([prove(ama, mine, { version: 0, revision, transactionId: `RACE.${i}` }), buy(kofi, [[item, 1]])]);
            // One or the other, never both.
            expect([proof.status === 200, taken.status === 201].filter(Boolean)).toHaveLength(1);
            expect((await state(mine)).status).toBe(proof.status === 200 ? 'AWAITING_PAYMENT' : 'CANCELLED');
            expect(await stock(item)).toBe(0);
        }
    }, 120000);

    test('oldest first, only as many as needed, and nobody loses anything for an order that fails', async () => {
        const cups = await product('Cups', 6);
        const [a, b, c] = [await buy(ama, [[cups, 2]]), await buy(kofi, [[cups, 2]]), await buy(ama, [[cups, 2]])].map((r) => r.order);
        for (const [order, age] of [[a, 8], [b, 9], [c, 7]]) await aged(order, age * MIN);
        await db.businessOrder.update({ where: { id: b.id }, data: { createdAt: new Date(Date.now() - HOUR) } });
        expect((await buy(esi, [[cups, 7]])).code).toBe('INSUFFICIENT_STOCK');
        expect(await Promise.all([a, b, c].map(async (o) => (await state(o)).status))).toEqual(Array(3).fill('AWAITING_PAYMENT'));
        expect((await buy(esi, [[cups, 2]])).status).toBe(201);
        expect(await Promise.all([a, b, c].map(async (o) => (await state(o)).status))).toEqual(['AWAITING_PAYMENT', 'CANCELLED', 'AWAITING_PAYMENT']);
        // A cart that also needs something still held fails as a whole.
        expect((await buy(ama, [[bag, 1]])).status).toBe(201);
        expect((await buy(esi, [[cups, 2], [bag, 1]])).code).toBe('INSUFFICIENT_STOCK');
        expect((await state(a)).status).toBe('AWAITING_PAYMENT');
    });

    test('never taken: an order the shop works on, and one from before this rule', async () => {
        const { order } = await buy(ama);
        await aged(order, 6 * MIN);
        await db.businessOrder.update({ where: { id: order.id }, data: { shopStage: 'PACKED' } });
        expect((await buy(kofi)).code).toBe('INSUFFICIENT_STOCK');
        await db.businessOrder.update({ where: { id: order.id }, data: { shopStage: null, heldUntil: null } });
        expect((await buy(kofi)).code).toBe('INSUFFICIENT_STOCK');
    });

    test('the shelf offers it again once others may take it', async () => {
        const shelf = async () => (await request(app).get(`/api/storefront/${biz.id}/products`)).body.data;
        const listed = async () => { const body = await shelf(); return (Array.isArray(body) ? body : body.products).find((p) => p.id === bag.id); };
        const { order } = await buy(ama);
        expect(await listed()).toMatchObject({ soldOut: true, stockState: 'SOLD_OUT' });
        await aged(order, 6 * MIN);
        expect(await listed()).toMatchObject({ soldOut: false, stockState: 'LOW', stockLeft: 1 });
        await accept(order);
        await prove(ama, order);
        expect(await listed()).toMatchObject({ soldOut: true });
    });

    test('an old app: the five minutes start when the shop accepts, because only then it shows where to pay', async () => {
        const { order } = await buy(ama);
        await aged(order, 20 * MIN);
        const branch = await db.businessLocation.findFirst({ where: { businessProfileId: biz.id } });
        await call(owner, 'post', `/external-payments/shop/orders/${order.id}/accept`).send({ outlet: branch.id, amount: '45.00' }).expect(200);
        expect((await buy(kofi)).code).toBe('INSUFFICIENT_STOCK');
        expect((await see(ama, order)).hold.state).toBe('HELD');
    });

    // ── Money that comes too late ────────────────────────────────────────────

    const lost = async () => {
        const { order } = await buy(ama);
        await accept(order);
        await aged(order, 6 * MIN);
        const next = await buy(kofi);
        return { order, next: next.order };
    };

    test('"I had already paid": the shop owes it back, sends it, and the customer closes it', async () => {
        const { order } = await lost();
        const sent = await late(ama, order);
        expect(sent.body.payment).toMatchObject({ state: 'WAITING', closed: { reason: 'TAKEN' }, details: null });
        const shop = await see(owner, order);
        expect(shop).toMatchObject({ next: ['CONFIRM', 'PROBLEM'], then: ['HAND_OVER', 'REFUND'], closed: { reason: 'TAKEN' } });
        expect((await answer(order, {})).body.code).toBe('BILL_CLOSED');
        expect((await answer(order, { then: 'HAND_OVER' })).body.code).toBe('NOTHING_LEFT');
        expect((await state(order)).status).toBe('CANCELLED');

        const owed = await answer(order, { then: 'REFUND', received: '50.00' });
        expect(owed.body.payment).toMatchObject({ state: 'REFUND', refund: { state: 'OWED', amount: '50.00', sentAt: null }, next: ['REFUND_SENT'] });
        expect((await answer(order, { then: 'REFUND' })).body.code).toBe('REFUND_OPEN');
        expect(await db.businessLedgerEntry.count({ where: { businessProfileId: biz.id } })).toBe(0);

        const { openRefunds } = require('../services/outsidePayments/refunds');
        const queued = async (now) => (await openRefunds(db, { now })).refunds.find((r) => r.billId === order.id);
        expect(await queued(Date.now())).toMatchObject({ state: 'OWED', amount: '50.00', long: false, billReference: order.orderRef, business: { id: biz.id }, customer: { id: ama.id } });
        expect(await queued(Date.now() + 49 * HOUR)).toMatchObject({ long: true, openForHours: 49 });
        const payments = require('../services/outsidePayments');
        const later = await payments.read(db, { user: ama.id, actorFor: () => ama.id }, { kind: 'ORDER', id: order.id, now: Date.now() + 49 * HOUR });
        expect(later.payment.next).toEqual(['REFUND_RECEIVED', 'ASK_AZAMAN']);

        const step = (user, name, body = {}) => see(user, order).then((now) => call(user, 'post', `${at(order)}/refund/${name}`).send({ version: now.version, ...body }));
        expect((await step(ama, 'sent')).status).toBe(403);
        expect((await call(owner, 'post', `${at(order)}/refund/received`).send({ version: 3 })).status).toBe(404);
        expect((await step(owner, 'sent', { reference: 'MP 77' })).body.payment.refund).toMatchObject({ state: 'SENT', reference: 'MP 77' });
        expect((await db.outsidePayment.findFirst({ where: { billId: order.id } })).refundReference).toMatch(/^enc:v1:/);
        expect(await see(ama, order)).toMatchObject({ state: 'REFUND', refund: { reference: 'MP 77' }, next: ['REFUND_RECEIVED', 'REFUND_MISSING'] });
        const now = await see(ama, order);
        const both = await Promise.all([1, 2].map(() => call(ama, 'post', `${at(order)}/refund/received`).send({ version: now.version })));
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(both.filter((r) => r.body.already)).toHaveLength(1);
        expect(await see(ama, order)).toMatchObject({ state: 'REFUNDED', refund: { state: 'RECEIVED' }, next: [], askAzaman: null });
        expect(await queued(Date.now())).toBeUndefined();
        const { history } = (await call(owner, 'get', `${at(order)}/history`)).body;
        expect(history.map((h) => h.action)).toEqual(['ACCEPTED', 'TAKEN_OVER', 'ISSUED', 'LATE_PROOF_SENT', 'REFUND_OWED', 'REFUND_SENT', 'REFUND_RECEIVED']);
    });

    test('the shop has another one: the order comes back, paid, with its item counted again', async () => {
        const { order } = await lost();
        await late(ama, order);
        await db.businessProduct.update({ where: { id: bag.id }, data: { stockQty: 1 } });
        expect((await answer(order, { then: 'HAND_OVER', received: '40.00' })).body.code).toBe('AMOUNT_DIFFERS');
        expect((await answer(order, { then: 'HAND_OVER' })).body.payment).toMatchObject({ state: 'PAID', closed: null });
        expect(await state(order)).toMatchObject({ status: 'AWAITING_PAYMENT', cancelReason: null, cancelledAt: null });
        expect(await stock()).toBe(0);
        const fulfilment = require('../services/shopFulfilmentService');
        await fulfilment.handOver(db, { businessProfileId: biz.id, orderId: order.id, code: fulfilment.pickupCodeFor(order.id, 0), requireExternalReceipt: true });
        expect((await state(order)).status).toBe('COMPLETED');
        expect((await db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id } })).map((e) => e.amountGhs.toFixed(2))).toEqual(['45.00']);
    });

    test('late proof the shop did not find, and one after thirty days', async () => {
        const { order } = await lost();
        await late(ama, order);
        await answer(order, { type: 'PROBLEM', reason: 'NOT_RECEIVED', received: undefined, checkedExternally: undefined });
        expect((await see(ama, order)).next).toEqual(['ALREADY_PAID', 'ASK_AZAMAN']);
        expect((await late(ama, order, { transactionId: 'AGAIN.1' })).status).toBe(200);

        const second = await product('Hat', 1);
        const { order: old } = await buy(ama, [[second, 1]]);
        await db.businessOrder.update({ where: { id: old.id }, data: { status: 'CANCELLED', cancelReason: 'UNPAID_TIMEOUT', cancelledAt: new Date(Date.now() - 31 * 24 * HOUR) } });
        expect(await see(ama, old)).toMatchObject({ closed: { reason: 'NOT_PAID_IN_TIME' }, next: [] });
        expect((await late(ama, old)).body.code).toBe('BILL_CLOSED');
    });

    test('a cancelled room and a cancelled invoice: money back only', async () => {
        const invoice = await db.businessInvoice.create({
            data: { businessProfileId: biz.id, customerId: ama.id, invoiceRef: `INV-H-${Date.now()}`, status: 'VOIDED', voidedAt: new Date(), currency: 'GHS', billTotalGhs: '45.00', subtotalUsdc: 0, billTotalUsdc: 0 },
        });
        const room = await db.reservation.create({
            data: {
                reservationRef: `RES-H-${Date.now()}`, businessProfileId: biz.id, customerId: ama.id, startDatetime: new Date(), endDatetime: new Date(Date.now() + HOUR),
                amountUsdc: 0, currency: 'GHS', amountGhs: '45.00', status: 'CANCELLED_BUSINESS', cancelledAt: new Date(),
            },
        });
        for (const [kind, bill] of [['INVOICE', invoice], ['STAY', room]]) {
            const path = `/external-payments/bills/${kind}/${bill.id}`;
            await call(ama, 'post', `${path}/proof/details`).send({ version: 0, late: true, amount: '45.00', transactionId: `L.${kind}`, readBy: 'TYPED' }).expect(200);
            const seen = (await call(owner, 'get', path)).body.payment;
            expect(seen.then).toEqual(['REFUND']);
            const say = (then) => call(owner, 'post', `${path}/review`).send({ version: 1, type: 'CONFIRM', received: '45.00', checkedExternally: true, then });
            expect((await say('HAND_OVER')).body.code).toBe('BILL_CLOSED');
            expect((await say('REFUND')).body.payment.state).toBe('REFUND');
        }
    });
});
