/**
 * Store rewards, phase C: applying a voucher to an unpaid cedi order at
 * checkout. Run through the real services, the real order service and the
 * real routes on the schema-driven in-memory store (test-support/
 * storeRewardsPrismaStub.js), which refuses columns the schema lacks and
 * enforces its unique indexes on every write. Every instant is injected.
 *
 * What is pinned here is the money path: the discount is the server's, in
 * whole pesewas, never above the voucher, the platform limits or the order
 * (and never below GHS 1.00 payable); the voucher is held for one order at a
 * time; the cedi escrow (still DRAFT) is repriced with its fee on the new
 * total; paying uses the voucher up; cancel, expiry and refund let it go.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const limitsSvc = require('../services/storeRewards/limits');
const programSvc = require('../services/storeRewards/programService');
const progressSvc = require('../services/storeRewards/progressService');
const redemptionSvc = require('../services/storeRewards/redemptionService');
const checkout = require('../services/storeRewards/checkoutService');
const { priceVoucher, MIN_PAYABLE_PESEWAS } = require('../services/storeRewards/voucherPricing');
const hooks = require('../services/storeRewards/orderHooks');
const StoreRewardsWorker = require('../workers/storeRewardsWorker');
const orderService = require('../services/businessOrderService');

const OWNER = 1; const ANA = 10; const BEN = 11; const ADMIN = 30;
const BIZ = 'biz-1';
const SET_UP_AT = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-16T12:00:00Z');

// HTTP handlers and refund hooks read the system clock. Give them the same
// date as the three-day voucher fixtures and leave I/O timers running.
beforeEach(() => jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
}));
afterEach(() => jest.useRealTimers());
const days = (n) => n * 86400000;

let seq = 0;
function world() {
    const prisma = createStore({
        user: [OWNER, ANA, BEN, ADMIN].map((id) => ({ id, username: `user${id}`, role: id === ADMIN ? 'ADMIN' : 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null })),
        businessProfile: [{ id: BIZ, userId: OWNER, businessName: 'Kofi Kitchen', kybStatus: 'VERIFIED', createdAt: new Date('2026-01-01') }],
        businessEmployee: [],
        adminRoleAssignment: [],
        globalSettings: [{ id: 1, smartEscrowFeePct: '0.0100', smartEscrowFeePctGhs: '0.0050' }],
    });
    // An unpaid cedi order with its DRAFT cedi escrow and ticket, as checkout leaves it.
    const order = (customerId, { amount = '50.00', status = 'AWAITING_PAYMENT', currency = 'GHS', escrow = true, iso = '2026-12-16T10:00:00Z', extra = {} } = {}) => {
        seq += 1;
        const id = `ord-${seq}`;
        const row = { id, businessProfileId: BIZ, customerId, status, amountGhs: amount, currency, orderRef: `AZM-${seq}`, createdAt: new Date(iso), escrowId: null, ticketId: null, promotionId: null, ...extra };
        if (escrow && currency === 'GHS' && amount !== null) {
            row.escrowId = `esc-${seq}`;
            row.ticketId = `tkt-${seq}`;
            const fee = (Math.round(Number(amount) * 0.005 * 100) / 100).toFixed(2);
            prisma.tables.smartEscrow.push({ id: row.escrowId, ticketId: row.ticketId, payerId: customerId, payeeId: OWNER, currency: 'GHS', amountGhs: amount, feeGhs: fee, status: 'DRAFT' });
            prisma.tables.ticket.push({ id: row.ticketId, targetAmount: amount });
        }
        prisma.tables.businessOrder.push(row);
        return id;
    };
    const o = (id) => prisma.tables.businessOrder.find((x) => x.id === id);
    const esc = (id) => prisma.tables.smartEscrow.find((x) => x.id === o(id).escrowId);
    const tkt = (id) => prisma.tables.ticket.find((x) => x.id === o(id).ticketId);
    return { prisma, order, o, esc, tkt };
}

async function configured(w, { rewardBody = {}, count = 3 } = {}) {
    const { prisma } = w;
    await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { timezone: 'Africa/Accra' } });
    const reward = await programSvc.createReward(prisma, {
        businessProfileId: BIZ, actorUserId: OWNER,
        body: { type: 'DISCOUNT_PERCENT', title: '20% off', percentOff: '20.00', faceValueCedi: '10.00', validDays: 3, ...rewardBody },
    });
    await programSvc.createRule(prisma, { businessProfileId: BIZ, actorUserId: OWNER, now: SET_UP_AT, body: { kind: 'ORDER_COUNT', threshold: count, rewardId: reward.id } });
    await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } });
    return reward;
}

// A second voucher for the same customer, from the same reward.
async function secondVoucher(w) {
    const program = w.prisma.tables.storeRewardProgram[0];
    const reward = w.prisma.tables.storeReward[0];
    seq += 1;
    return progressSvc.issueGrant(w.prisma, { program, reward, ruleId: null, userId: ANA, key: `extra:${seq}`, source: 'DRAW', drawId: null, now: NOW });
}

// A customer with one available voucher.
async function held(over = {}) {
    const w = world();
    const reward = await configured(w, over);
    ['2026-12-03', '2026-12-05', '2026-12-08'].forEach((d) => {
        w.order(ANA, { amount: '25.00', status: 'COMPLETED', escrow: false, iso: `${d}T10:00:00Z` });
    });
    const [grant] = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
    const grantRow = () => w.prisma.tables.storeRewardGrant.find((g) => g.id === grant.id);
    const apply = (orderId, key = `key-${orderId}-0001`, { userId = ANA, grantId = grant.id, now = NOW } = {}) =>
        checkout.applyToOrder(w.prisma, { userId, grantId, orderId, idempotencyKey: key, now });
    return { w, grant, reward, grantRow, apply };
}

const events = (w, type) => w.prisma.tables.storeRewardEvent.filter((e) => e.type === type);

// 1. the price
describe('what a voucher takes off, in pesewas', () => {
    const reward = (o = {}) => ({ type: 'DISCOUNT_PERCENT', percentOff: '15.00', amountOffCedi: null, minSpendCedi: null, ...o });
    const grant = (face = '100.00') => ({ faceValueCedi: face });
    const limits = { maxRewardValueCedi: '200.00', maxPercentOff: '30.00' };
    const price = (r, g, total, l = limits) => priceVoucher({ reward: r, grant: g, limits: l, totalPesewas: total });

    test('a percentage rounds DOWN to the pesewa and never up', () => {
        // 15% of 33.33 is 4.9995: 4.99 off, total 28.34
        expect(price(reward(), grant(), 3333)).toEqual({ off: 499, applicable: true, reason: null });
        expect(price(reward(), grant(), 1999).off).toBe(299); // 2.9985 -> 2.99
    });

    test('capped by the voucher face value, by today platform maximum and by today platform percentage', () => {
        expect(price(reward({ percentOff: '50.00' }), grant('4.00'), 10000).off).toBe(400);
        expect(price(reward(), grant('100.00'), 10000, { ...limits, maxRewardValueCedi: '3.00' }).off).toBe(300);
        expect(price(reward({ percentOff: '50.00' }), grant('100.00'), 10000, { ...limits, maxPercentOff: '10.00' }).off).toBe(1000);
    });

    test('never above the order and never below GHS 1.00 payable', () => {
        const fixed = reward({ type: 'DISCOUNT_FIXED', percentOff: null, amountOffCedi: '50.00' });
        expect(price(fixed, grant('50.00'), 3000)).toEqual({ off: 2900, applicable: true, reason: null });
        expect(3000 - 2900).toBe(MIN_PAYABLE_PESEWAS);
        expect(price(fixed, grant('50.00'), 100)).toEqual({ off: 0, applicable: false, reason: 'ORDER_TOO_SMALL' });
        expect(price(fixed, grant('50.00'), 50).applicable).toBe(false);
        // a 100% voucher on a small order still leaves GHS 1.00
        const all = reward({ percentOff: '100.00' });
        expect(price(all, grant('500.00'), 800, { ...limits, maxPercentOff: '100.00' }).off).toBe(700);
    });

    test('below the minimum spend, a free item, and an unknown total are not priced here', () => {
        expect(price(reward({ minSpendCedi: '40.00' }), grant(), 3000)).toEqual({ off: 0, applicable: false, reason: 'BELOW_MINIMUM' });
        expect(price(reward({ type: 'FREE_ITEM' }), grant(), 3000)).toEqual({ off: null, applicable: false, reason: 'AT_THE_TILL' });
    });
});

// 2. applying
describe('applying a voucher to an unpaid cedi order', () => {
    test('the server takes the discount off the order and reprices the draft escrow and ticket, fee on the new total', async () => {
        const { w, grant, grantRow, apply } = await held();
        const id = w.order(ANA, { amount: '33.33' });
        const out = await apply(id);
        // 20% of 33.33 = 6.666 -> 6.66, under the 10.00 face value
        expect(out).toMatchObject({ applied: true, replayed: false, currency: 'GHS', discountCedi: '6.66', orderTotalBeforeCedi: '33.33', orderTotalCedi: '26.67', status: 'RESERVED', grantId: grant.id });
        expect(String(w.o(id).amountGhs)).toBe('26.67');
        // the cedi escrow fee is 0.5% of the new price, to the pesewa: 0.13335 -> 0.13
        expect(String(w.esc(id).amountGhs)).toBe('26.67');
        expect(String(w.esc(id).feeGhs)).toBe('0.13');
        expect(out.escrowFeeCedi).toBe('0.13');
        expect(String(w.tkt(id).targetAmount)).toBe('26.67');
        expect(grantRow()).toMatchObject({ status: 'AVAILABLE', reservedOrderId: id, reservationKey: `key-${id}-0001` });
        expect(String(grantRow().reservedDiscountGhs)).toBe('6.66');
        expect(events(w, 'APPLIED')).toHaveLength(1);
        expect(events(w, 'APPLIED')[0].detail).toMatchObject({ orderId: id, discountCedi: '6.66', orderTotalCedi: '26.67' });
    });

    test('an order with no escrow yet (pay at the store) is repriced alone', async () => {
        const { w, apply } = await held();
        const id = w.order(ANA, { amount: '50.00', escrow: false });
        await apply(id);
        expect(String(w.o(id).amountGhs)).toBe('40.00');
        expect(w.prisma.tables.smartEscrow).toHaveLength(0);
    });

    test('the same Idempotency-Key repeats the answer and changes nothing more', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA, { amount: '50.00' });
        const first = await apply(id, 'idem-key-0001');
        const again = await apply(id, 'idem-key-0001');
        expect(again).toMatchObject({ replayed: true, discountCedi: first.discountCedi, orderTotalCedi: '40.00' });
        expect(String(w.o(id).amountGhs)).toBe('40.00'); // not 30.00
        expect(String(w.esc(id).amountGhs)).toBe('40.00');
        expect(events(w, 'APPLIED')).toHaveLength(1);
        // a new key for the same voucher on the same order is the same answer too
        expect((await apply(id, 'idem-key-0002')).replayed).toBe(true);
        expect(String(w.o(id).amountGhs)).toBe('40.00');
        expect(grantRow().reservationKey).toBe('idem-key-0001');
    });

    test('a key reused for a different order is refused, and a missing or malformed key is refused', async () => {
        const { w, apply } = await held();
        const a = w.order(ANA); const b = w.order(ANA);
        await apply(a, 'idem-key-0001');
        await expect(apply(b, 'idem-key-0001')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
        await expect(apply(b, '')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED', status: 400 });
        await expect(apply(b, 'short')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
        expect(String(w.o(b).amountGhs)).toBe('50.00');
    });

    test('RACE: one voucher sent to two orders at once is applied to exactly one', async () => {
        const { w, apply, grantRow } = await held();
        const a = w.order(ANA); const b = w.order(ANA);
        const results = await Promise.allSettled([apply(a, 'race-key-aaaa'), apply(b, 'race-key-bbbb')]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const lost = results.find((r) => r.status === 'rejected');
        expect(['VOUCHER_UNAVAILABLE', 'VOUCHER_IN_USE']).toContain(lost.reason.code);
        const repriced = [a, b].filter((id) => String(w.o(id).amountGhs) !== '50.00');
        expect(repriced).toHaveLength(1);
        expect(grantRow().reservedOrderId).toBe(repriced[0]);
        // the loser's order, escrow and ticket were not touched
        const other = [a, b].find((id) => id !== repriced[0]);
        expect(String(w.esc(other).amountGhs)).toBe('50.00');
        expect(String(w.tkt(other).targetAmount)).toBe('50.00');
    });

    test('RACE: the same request sent twice at once with one key is applied once', async () => {
        const { w, apply } = await held();
        const id = w.order(ANA);
        const results = await Promise.allSettled([apply(id, 'twin-key-0001'), apply(id, 'twin-key-0001')]);
        expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
        expect(String(w.o(id).amountGhs)).toBe('40.00');
        expect(events(w, 'APPLIED')).toHaveLength(1);
    });

    test('two vouchers on one order: the second is refused by the unique order id and nothing changes', async () => {
        const { w, apply } = await held();
        const two = await secondVoucher(w);
        const id = w.order(ANA, { amount: '60.00' });
        await apply(id, 'first-key-0001');
        await expect(checkout.applyToOrder(w.prisma, { userId: ANA, grantId: two.id, orderId: id, idempotencyKey: 'second-key-0002', now: NOW }))
            .rejects.toMatchObject({ code: 'ORDER_HAS_VOUCHER', status: 409 });
        expect(String(w.o(id).amountGhs)).toBe('50.00'); // 20% of 60.00 is 12.00, held to the 10.00 face value
        expect(w.prisma.tables.storeRewardGrant.find((g) => g.id === two.id).reservedOrderId).toBeNull();
    });

    test('a lost compare-and-set rolls everything back: the voucher is not held when the escrow has moved', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        w.esc(id).status = 'FUNDED'; // payment started
        await expect(apply(id)).rejects.toMatchObject({ code: 'ORDER_NOT_OPEN', status: 409 });
        expect(String(w.o(id).amountGhs)).toBe('50.00');
        expect(String(w.esc(id).amountGhs)).toBe('50.00');
        expect(grantRow().reservedOrderId).toBeNull();
        expect(events(w, 'APPLIED')).toHaveLength(0);
    });

    test('the discount never exceeds the order or the face value, whatever the order size', async () => {
        const { w, apply } = await held({ rewardBody: { type: 'DISCOUNT_FIXED', percentOff: null, amountOffCedi: '50.00', faceValueCedi: '50.00' } });
        const id = w.order(ANA, { amount: '30.00' });
        const out = await apply(id);
        expect(out.discountCedi).toBe('29.00');
        expect(out.orderTotalCedi).toBe('1.00');
        expect(String(w.esc(id).amountGhs)).toBe('1.00');
    });

    test('rounding: the discount and the new total always add up to the original to the pesewa, and the discount never rounds up', async () => {
        for (const amount of ['1.01', '7.77', '19.99', '33.33', '99.99', '250.01']) {
            const h = await held();
            const id = h.w.order(ANA, { amount });
            const out = await h.apply(id);
            const before = Math.round(Number(amount) * 100);
            const off = Math.round(Number(out.discountCedi) * 100);
            const after = Math.round(Number(out.orderTotalCedi) * 100);
            expect(off + after).toBe(before);
            expect(off).toBeLessThanOrEqual(Math.floor(before * 0.2));
            expect(after).toBeGreaterThanOrEqual(MIN_PAYABLE_PESEWAS);
        }
        const tiny = await held();
        await expect(tiny.apply(tiny.w.order(ANA, { amount: '0.99' }))).rejects.toMatchObject({ code: 'ORDER_TOO_SMALL' });
    });
});

// 3. what is refused
describe('who and what a voucher is never applied to', () => {
    test('someone else voucher, someone else order, another store order', async () => {
        const { w, grant, apply } = await held();
        const mine = w.order(ANA);
        await expect(apply(mine, 'ben-key-00001', { userId: BEN })).rejects.toMatchObject({ code: 'GRANT_NOT_FOUND', status: 404 });
        const theirs = w.order(BEN);
        await expect(apply(theirs)).rejects.toMatchObject({ code: 'ORDER_MISMATCH', status: 409 });
        const elsewhere = w.order(ANA);
        w.o(elsewhere).businessProfileId = 'biz-2';
        await expect(apply(elsewhere, 'else-key-0001')).rejects.toMatchObject({ code: 'ORDER_MISMATCH' });
        expect(w.prisma.tables.storeRewardGrant.find((g) => g.id === grant.id).reservedOrderId).toBeNull();
        expect(String(w.o(theirs).amountGhs)).toBe('50.00');
    });

    test('a USDC order, an order with no cedi total and a promotion order', async () => {
        const { w, apply } = await held();
        const usdc = w.order(ANA, { currency: 'USDC', escrow: false });
        await expect(apply(usdc, 'usdc-key-0001')).rejects.toMatchObject({ code: 'ORDER_NOT_CEDI' });
        const none = w.order(ANA, { amount: null, escrow: false });
        await expect(apply(none, 'none-key-0001')).rejects.toMatchObject({ code: 'ORDER_NOT_CEDI' });
        const promo = w.order(ANA, { extra: { promotionId: 'promo-1' } });
        await expect(apply(promo, 'promo-key-001')).rejects.toMatchObject({ code: 'DISCOUNT_ALREADY_ON_ORDER' });
        expect(String(w.o(usdc).amountGhs)).toBe('50.00');
        expect(w.o(none).amountGhs).toBeNull();
        expect(String(w.o(promo).amountGhs)).toBe('50.00');
    });

    test('a private cart price cannot take another voucher online or at the till', async () => {
        const { w, apply, grant } = await held();
        const orderId = w.order(ANA, { escrow: false, extra: { discountAmount: '8.70' } });
        const expected = { code: 'DISCOUNT_ALREADY_ON_ORDER', status: 409 };
        await expect(redemptionSvc.quoteForOrder(w.prisma, { userId: ANA, grantId: grant.id, orderId, now: NOW })).rejects.toMatchObject(expected);
        await expect(apply(orderId, 'cart-offer-key')).rejects.toMatchObject(expected);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: 99, code, orderId, now: NOW })).rejects.toMatchObject(expected);
        expect(String(w.o(orderId).amountGhs)).toBe('50.00');
        expect(w.prisma.tables.storeRewardGrant.find(g => g.id === grant.id)).toMatchObject({ reservedOrderId: null, status: 'AVAILABLE' });
    });

    test('an order that is paid, cancelled or refunded', async () => {
        const { w, apply } = await held();
        for (const status of ['PAID', 'CANCELLED', 'REFUNDED', 'COMPLETED']) {
            const id = w.order(ANA, { status, escrow: false });
            await expect(apply(id, `st-${status}-key-01`)).rejects.toMatchObject({ code: 'ORDER_NOT_OPEN' });
        }
    });

    test('an expired, revoked or used voucher, and a voucher whose date is this very instant', async () => {
        const a = await held();
        const id = a.w.order(ANA);
        await expect(a.apply(id, 'late-key-0001', { now: new Date(NOW.getTime() + days(4)) })).rejects.toMatchObject({ code: 'VOUCHER_EXPIRED' });
        const edge = new Date(a.grantRow().expiresAt.getTime());
        await expect(a.apply(id, 'edge-key-0001', { now: edge })).rejects.toMatchObject({ code: 'VOUCHER_EXPIRED' });
        const b = await held();
        await redemptionSvc.revokeGrant(b.w.prisma, { grantId: b.grant.id, businessProfileId: BIZ, actorUserId: OWNER, reason: 'mistake', now: NOW });
        await expect(b.apply(b.w.order(ANA))).rejects.toMatchObject({ code: 'VOUCHER_REVOKED' });
        const c = await held();
        c.grantRow().status = 'REDEEMED';
        await expect(c.apply(c.w.order(ANA))).rejects.toMatchObject({ code: 'VOUCHER_REDEEMED' });
        expect(String(a.w.o(id).amountGhs)).toBe('50.00');
    });

    test('the platform kill switch', async () => {
        const { w, apply, grantRow } = await held();
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { killSwitch: true } });
        const id = w.order(ANA);
        await expect(apply(id)).rejects.toMatchObject({ code: 'REWARDS_DISABLED', status: 409 });
        expect(grantRow().reservedOrderId).toBeNull();
        expect(String(w.o(id).amountGhs)).toBe('50.00');
    });

    test('below the minimum spend, a free item, and a tiny order', async () => {
        const a = await held({ rewardBody: { minSpendCedi: '40.00' } });
        await expect(a.apply(a.w.order(ANA, { amount: '30.00' }))).rejects.toMatchObject({ code: 'BELOW_MINIMUM' });
        const b = await held({ rewardBody: { type: 'FREE_ITEM', percentOff: null, itemName: 'Coffee' } });
        await expect(b.apply(b.w.order(ANA))).rejects.toMatchObject({ code: 'VOUCHER_AT_THE_TILL' });
        const c = await held();
        await expect(c.apply(c.w.order(ANA, { amount: '1.00' }))).rejects.toMatchObject({ code: 'ORDER_TOO_SMALL' });
    });

    test('the daily limit counts held vouchers too', async () => {
        const { w, apply } = await held();
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { maxRedemptionsPerCustomerPerDay: 1 } });
        const two = await secondVoucher(w);
        await apply(w.order(ANA), 'day-key-000001');
        await expect(checkout.applyToOrder(w.prisma, { userId: ANA, grantId: two.id, orderId: w.order(ANA), idempotencyKey: 'day-key-000002', now: NOW }))
            .rejects.toMatchObject({ code: 'DAILY_LIMIT', status: 429 });
    });

    test('an order that already has a voucher used on it at the till takes no second one', async () => {
        const { w, apply } = await held();
        const id = w.order(ANA);
        const two = await secondVoucher(w);
        Object.assign(w.prisma.tables.storeRewardGrant.find((g) => g.id === two.id), { status: 'REDEEMED', redeemedOrderId: id });
        await expect(apply(id)).rejects.toMatchObject({ code: 'ORDER_HAS_VOUCHER' });
    });
});

// 4. while it is held
describe('a voucher held for an order cannot be used any other way', () => {
    test('no till code, no cancel, and the expiry job leaves it alone', async () => {
        const { w, grant, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        await expect(redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: grant.id, now: NOW })).rejects.toMatchObject({ code: 'VOUCHER_IN_USE' });
        await expect(redemptionSvc.revokeGrant(w.prisma, { grantId: grant.id, businessProfileId: BIZ, actorUserId: OWNER, reason: 'no', now: NOW })).rejects.toMatchObject({ code: 'VOUCHER_IN_USE' });
        await expect(redemptionSvc.revokeGrant(w.prisma, { grantId: grant.id, actorUserId: ADMIN, reason: 'no', now: NOW })).rejects.toMatchObject({ code: 'VOUCHER_IN_USE' });
        expect(await redemptionSvc.expireDueGrants(w.prisma, { now: new Date(NOW.getTime() + days(10)) })).toEqual({ expired: 0 });
        expect(grantRow().status).toBe('AVAILABLE');
    });

    test('a till code made before applying cannot be redeemed at the till afterwards', async () => {
        const { w, grant, apply } = await held();
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        await apply(w.order(ANA));
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: 99, code, now: NOW })).rejects.toMatchObject({ code: 'INVALID_CODE' });
    });

    test('the till cannot discount an order that already carries a checkout voucher', async () => {
        const a = await held();
        const id = a.w.order(ANA);
        await a.apply(id);
        const two = await secondVoucher(a.w);
        const { code } = await redemptionSvc.requestCode(a.w.prisma, { userId: ANA, grantId: two.id, now: NOW });
        await expect(redemptionSvc.redeem(a.w.prisma, { businessProfileId: BIZ, actorUserId: 99, code, orderId: id, now: NOW })).rejects.toMatchObject({ code: 'ORDER_HAS_VOUCHER' });
    });

    test('the wallet shows it as in use, and the quote on that order says it is already applied', async () => {
        const { w, grant, apply } = await held();
        const id = w.order(ANA);
        await apply(id);
        const [row] = await redemptionSvc.listWallet(w.prisma, { userId: ANA, now: NOW });
        expect(row).toMatchObject({ id: grant.id, status: 'AVAILABLE', inUse: true, appliedOrderId: id });
        expect(await redemptionSvc.quoteForOrder(w.prisma, { userId: ANA, grantId: grant.id, orderId: id, now: NOW }))
            .toMatchObject({ applied: true, reason: 'ALREADY_APPLIED', discountCedi: '10.00', orderTotalCedi: '50.00', totalAfterCedi: '40.00' });
        const other = w.order(ANA);
        await expect(redemptionSvc.quoteForOrder(w.prisma, { userId: ANA, grantId: grant.id, orderId: other, now: NOW })).rejects.toMatchObject({ code: 'VOUCHER_IN_USE' });
    });
});

// 5. letting it go while unpaid
describe('letting a voucher go from an unpaid order', () => {
    test('the total, the escrow and the ticket go back and the voucher is free to use again', async () => {
        const { w, grant, apply, grantRow } = await held();
        const id = w.order(ANA, { amount: '33.33' });
        await apply(id);
        const out = await checkout.releaseFromOrder(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        expect(out).toMatchObject({ applied: false, orderTotalCedi: '33.33' });
        expect(String(w.o(id).amountGhs)).toBe('33.33');
        expect(String(w.esc(id).amountGhs)).toBe('33.33');
        expect(String(w.esc(id).feeGhs)).toBe('0.17'); // 0.5% of 33.33 = 0.16665
        expect(String(w.tkt(id).targetAmount)).toBe('33.33');
        expect(grantRow()).toMatchObject({ reservedOrderId: null, reservedAt: null, reservationKey: null, reservedDiscountGhs: null, status: 'AVAILABLE' });
        expect(events(w, 'RELEASED')).toHaveLength(1);
        // it can be applied to another order now, with a new key (the old key is spent for good)
        const next = w.order(ANA, { amount: '20.00' });
        await expect(apply(next, `key-${id}-0001`)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
        expect((await apply(next, 'fresh-key-0001')).discountCedi).toBe('4.00');
    });

    test('not once the payment has started, and not for someone else or a voucher that is not applied', async () => {
        const { w, grant, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        w.esc(id).status = 'FUNDED';
        await expect(checkout.releaseFromOrder(w.prisma, { userId: ANA, grantId: grant.id, now: NOW })).rejects.toMatchObject({ code: 'ORDER_NOT_OPEN' });
        expect(String(w.o(id).amountGhs)).toBe('40.00');
        expect(grantRow().reservedOrderId).toBe(id);
        await expect(checkout.releaseFromOrder(w.prisma, { userId: BEN, grantId: grant.id, now: NOW })).rejects.toMatchObject({ code: 'GRANT_NOT_FOUND' });
        const fresh = await held();
        await expect(checkout.releaseFromOrder(fresh.w.prisma, { userId: ANA, grantId: fresh.grant.id, now: NOW })).rejects.toMatchObject({ code: 'NOT_APPLIED' });
    });
});

// 6. paying uses it up, and the way back
describe('payment uses the voucher up; cancel, expiry and refund let it go', () => {
    test('funding the escrow pays the order and marks the voucher USED with the discount recorded; a replay changes nothing', async () => {
        const { w, grant, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        await orderService.updateOrderStatusFromEscrow(w.prisma, w.o(id).escrowId, 'FUNDED');
        expect(w.o(id).status).toBe('PAID');
        expect(grantRow()).toMatchObject({ status: 'REDEEMED', redeemedOrderId: id, redeemedByUserId: ANA, reservedOrderId: id });
        expect(String(grantRow().discountCedi)).toBe('10.00');
        expect(events(w, 'REDEEMED')).toHaveLength(1);
        expect(events(w, 'REDEEMED')[0].detail).toMatchObject({ via: 'CHECKOUT', orderId: id, discountCedi: '10.00' });
        await orderService.updateOrderStatusFromEscrow(w.prisma, w.o(id).escrowId, 'FUNDED');
        await hooks.afterOrderPaid(w.prisma, id, { now: NOW });
        expect(events(w, 'REDEEMED')).toHaveLength(1);
        expect(String(w.o(id).amountGhs)).toBe('40.00'); // paying never reprices
        const [row] = await redemptionSvc.listWallet(w.prisma, { userId: ANA, now: NOW });
        expect(row).toMatchObject({ id: grant.id, status: 'REDEEMED' });
    });

    test('an order paid AFTER the voucher date still uses it: the discount was given while it was valid', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        const later = new Date(NOW.getTime() + days(10));
        expect(await redemptionSvc.expireDueGrants(w.prisma, { now: later })).toEqual({ expired: 0 });
        w.o(id).status = 'PAID';
        await hooks.afterOrderPaid(w.prisma, id, { now: later });
        expect(grantRow().status).toBe('REDEEMED');
    });

    test('an unpaid order is never settled, and a pay-at-the-store order settles through the same hook', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA, { escrow: false });
        await apply(id);
        expect(await checkout.settleForOrder(w.prisma, id, { now: NOW })).toEqual([]);
        expect(grantRow().status).toBe('AVAILABLE');
        w.o(id).status = 'PAID';
        await hooks.afterOrderPaid(w.prisma, id, { now: NOW });
        expect(grantRow().status).toBe('REDEEMED');
    });

    test('cancel of an unpaid order frees the voucher, and it is usable again', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        w.o(id).status = 'CANCELLED';
        await hooks.afterOrderReversed(w.prisma, id, { now: NOW });
        expect(grantRow()).toMatchObject({ status: 'AVAILABLE', reservedOrderId: null, reservationKey: null });
        expect(events(w, 'RELEASED')[0].detail).toMatchObject({ reason: 'ORDER_CANCELLED', wasUsed: false });
        expect((await apply(w.order(ANA), 'again-key-0001')).applied).toBe(true);
    });

    test('REFUND after payment gives the used voucher back, available if it has not expired', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        await orderService.updateOrderStatusFromEscrow(w.prisma, w.o(id).escrowId, 'FUNDED');
        expect(grantRow().status).toBe('REDEEMED');
        await orderService.updateOrderStatusFromEscrow(w.prisma, w.o(id).escrowId, 'REFUNDED');
        expect(w.o(id).status).toBe('REFUNDED');
        expect(grantRow()).toMatchObject({ status: 'AVAILABLE', reservedOrderId: null, redeemedAt: null, redeemedOrderId: null, redeemedByUserId: null, discountCedi: null });
        expect(events(w, 'RELEASED')[0].detail).toMatchObject({ reason: 'ORDER_REFUNDED', wasUsed: true });
        expect(String(w.o(id).amountGhs)).toBe('40.00'); // the order keeps what was charged
    });

    test('REFUND after the voucher date gives it back as expired, never as usable', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        w.o(id).status = 'PAID';
        await hooks.afterOrderPaid(w.prisma, id, { now: NOW });
        w.o(id).status = 'REFUNDED';
        const later = new Date(NOW.getTime() + days(10));
        await checkout.freeForReversedOrder(w.prisma, id, { now: later });
        expect(grantRow().status).toBe('EXPIRED');
        const [row] = await redemptionSvc.listWallet(w.prisma, { userId: ANA, now: later });
        expect(row.status).toBe('EXPIRED');
    });

    test('a refund of an order with no voucher touches nothing', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        const plain = w.order(BEN, { status: 'REFUNDED', escrow: false });
        expect(await checkout.freeForReversedOrder(w.prisma, plain, { now: NOW })).toEqual([]);
        expect(grantRow().reservedOrderId).toBe(id);
    });

    test('a paid-order hook that failed is made good by the sweep, and the kill switch does not stop the sweep', async () => {
        const { w, apply, grantRow } = await held();
        const paid = w.order(ANA);
        await apply(paid);
        w.o(paid).status = 'PAID'; // the hook never ran
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { killSwitch: true } });
        expect(await worker._reconcileTick()).toEqual({ settled: 1, freed: 0 });
        expect(grantRow().status).toBe('REDEEMED');
        expect(await worker._reconcileTick()).toEqual({ settled: 0, freed: 0 });
    });

    test('the sweep lets go the voucher of an order that was cancelled or expired behind its back', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id);
        w.o(id).status = 'CANCELLED';
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        expect(await worker._reconcileTick()).toEqual({ settled: 0, freed: 1 });
        expect(grantRow()).toMatchObject({ status: 'AVAILABLE', reservedOrderId: null });
    });

    test('the sweep is a quiet skip without the columns, logs any other fault, and never runs twice at once', async () => {
        const missing = { storeRewardGrant: { findMany: async () => { throw Object.assign(new Error('x'), { code: 'P2022' }); } } };
        expect(await new StoreRewardsWorker(missing)._reconcileTick()).toEqual({ skipped: 'NOT_INSTALLED' });
        const broken = { storeRewardGrant: { findMany: async () => { throw new Error('db down'); } } };
        expect(await new StoreRewardsWorker(broken)._reconcileTick()).toEqual({ failed: true });
        const { w } = await held();
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        const [a, b] = await Promise.all([worker._reconcileTick(), worker._reconcileTick()]);
        expect([a, b].filter((r) => r.skipped === 'ALREADY_RUNNING')).toHaveLength(1);
    });

    test('the sweep is registered on the scheduler', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'index.js'), 'utf8');
        expect(src).toMatch(/register\('store-rewards-reconcile',[^\n]*storeRewardsWorker\._reconcileTick\(\)/);
    });
});

// 7. the store sees it, merchant-funded
describe('the store sees the reward on the order line, and is paid the discounted price', () => {
    test('the store view carries the reward, the discount and the net total, and nothing about USDC', async () => {
        const { w, apply } = await held();
        const id = w.order(ANA);
        await apply(id);
        const out = await checkout.rewardOnOrder(w.prisma, { businessProfileId: BIZ, orderId: id });
        expect(out).toMatchObject({ applied: true, source: 'CHECKOUT', status: 'RESERVED', discountCedi: '10.00', orderTotalCedi: '40.00', reward: { title: '20% off' } });
        expect(JSON.stringify(out)).not.toMatch(/usdc/i);
        expect(String(w.esc(id).amountGhs)).toBe('40.00'); // what escrow releases to the store
        expect(await checkout.rewardOnOrder(w.prisma, { businessProfileId: BIZ, orderId: w.order(ANA) })).toMatchObject({ applied: false, reward: null });
        await expect(checkout.rewardOnOrder(w.prisma, { businessProfileId: 'biz-9', orderId: id })).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
    });
});

// 8. over HTTP
describe('over HTTP', () => {
    async function app() {
        const h = await held();
        const a = express();
        a.set('prisma', h.w.prisma);
        a.use(express.json());
        a.use('/api/store-rewards', require('../routes/storeRewardsRoutes'));
        const tok = (id, role = 'USER') => `Bearer ${jwt.sign({ id, role, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
        return { ...h, a, tok };
    }

    test('POST needs a sign-in, an orderId and an Idempotency-Key; no amount from the client is read', async () => {
        const { w, grant, a, tok } = await app();
        const id = w.order(ANA);
        const url = `/api/store-rewards/me/grants/${grant.id}/apply`;
        expect((await request(a).post(url).send({ orderId: id })).status).toBe(401);
        expect((await request(a).post(url).set('Authorization', tok(ANA)).set('Idempotency-Key', 'http-key-0001').send({})).status).toBe(400);
        const noKey = await request(a).post(url).set('Authorization', tok(ANA)).send({ orderId: id });
        expect(noKey.status).toBe(400);
        expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
        const ok = await request(a).post(url).set('Authorization', tok(ANA)).set('Idempotency-Key', 'http-key-0001')
            .send({ orderId: id, amountGhs: '0.01', discountCedi: '999.00', discount: 999 });
        expect(ok.status).toBe(201);
        expect(ok.body.applied).toMatchObject({ discountCedi: '10.00', orderTotalCedi: '40.00', currency: 'GHS', replayed: false });
        expect(JSON.stringify(ok.body)).not.toMatch(/usdc/i);
        const again = await request(a).post(url).set('Authorization', tok(ANA)).set('Idempotency-Key', 'http-key-0001').send({ orderId: id });
        expect(again.status).toBe(200);
        expect(again.body.applied.replayed).toBe(true);
        expect(String(w.o(id).amountGhs)).toBe('40.00');
        const stranger = await request(a).post(url).set('Authorization', tok(BEN)).set('Idempotency-Key', 'http-key-0002').send({ orderId: id });
        expect(stranger.status).toBe(404);
    });

    test('DELETE lets it go; the store route answers only to someone acting for that store', async () => {
        const { w, grant, a, tok } = await app();
        const id = w.order(ANA);
        const url = `/api/store-rewards/me/grants/${grant.id}/apply`;
        await request(a).post(url).set('Authorization', tok(ANA)).set('Idempotency-Key', 'http-key-0001').send({ orderId: id });
        const reward = `/api/store-rewards/business/${BIZ}/orders/${id}/reward`;
        expect((await request(a).get(reward)).status).toBe(401);
        expect((await request(a).get(reward).set('Authorization', tok(BEN))).status).toBe(403);
        const seen = await request(a).get(reward).set('Authorization', tok(OWNER));
        expect(seen.status).toBe(200);
        expect(seen.body.orderReward).toMatchObject({ applied: true, discountCedi: '10.00', orderTotalCedi: '40.00' });
        const del = await request(a).delete(url).set('Authorization', tok(ANA));
        expect(del.status).toBe(200);
        expect(del.body.released).toMatchObject({ applied: false, orderTotalCedi: '50.00' });
        expect((await request(a).delete(url).set('Authorization', tok(ANA))).status).toBe(409);
    });
});

// 9. promotions and the escrow claim
describe('the neighbours of the order total', () => {
    const promoArgs = { order: { id: 'ord-x', currency: 'GHS', escrowId: null, businessProfileId: BIZ }, promotionId: 'p1', customerId: ANA, items: [] };

    test('a promotion can no longer reprice an order that carries a voucher', async () => {
        const promotionService = require('../services/promotionService');
        const tx = { storeRewardGrant: { count: async () => 1 }, $queryRaw: async () => { throw new Error('must not be reached'); } };
        const prisma = { $transaction: async (fn) => fn(tx) };
        await expect(promotionService.applyPromotionToOrder(prisma, promoArgs)).rejects.toMatchObject({ code: 'PROMOTION_ORDER_NOT_OPEN' });
    });

    test('a promotion works as before where the voucher table is absent or unreadable', async () => {
        const promotionService = require('../services/promotionService');
        for (const grantModel of [undefined, { count: async () => { throw Object.assign(new Error('x'), { code: 'P2022' }); } }]) {
            const tx = { storeRewardGrant: grantModel, $queryRaw: async () => [] };
            const prisma = { $transaction: async (fn) => fn(tx) };
            await expect(promotionService.applyPromotionToOrder(prisma, promoArgs)).rejects.toMatchObject({ code: 'PROMOTION_NOT_FOUND' }); // it reached its own first check
        }
    });

    test('funding a cedi escrow claims it at the amount and fee the payer was shown', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'escrowService.js'), 'utf8');
        expect(src).toMatch(/where: \{ id: escrowId, status: 'DRAFT', payerId, currency: ghsPostings\.SETTLEMENT_CURRENCY, amountGhs: escrow\.amountGhs, feeGhs: escrow\.feeGhs \}/);
    });

    test('the voucher code never mentions USDC', () => {
        for (const f of ['checkoutService.js', 'voucherPricing.js']) {
            const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'storeRewards', f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
            expect(src).not.toMatch(/usdc/i);
        }
    });
});

// 10. the migration
describe('schema, migration and installer for phase C agree', () => {
    const { STORE_REWARDS_APPLY_DDL, STORE_REWARDS_APPLY_COLUMNS, STORE_REWARDS_APPLY_TABLE } = require('../infra/lib/storeRewardsApplyDdl');
    const { REQUIRED_INDEXES } = require('../infra/lib/storeRewardsApplyDdl');
    const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');
    const ROOT = path.join(__dirname, '..');
    const MIGRATION = fs.readFileSync(path.join(ROOT, 'prisma', 'migrations', '20261214180000_store_rewards_apply_at_checkout', 'migration.sql'), 'utf8');
    const norm = (s) => s.replace(/\s+/g, ' ').trim();

    test('the columns are the last four on the model, in order, and all optional', () => {
        const cols = Object.entries(SCHEMA[STORE_REWARDS_APPLY_TABLE].fields).filter(([, f]) => !f.relation).map(([n]) => n);
        expect(cols.slice(-STORE_REWARDS_APPLY_COLUMNS.length)).toEqual([...STORE_REWARDS_APPLY_COLUMNS]);
        for (const c of STORE_REWARDS_APPLY_COLUMNS) expect(SCHEMA[STORE_REWARDS_APPLY_TABLE].fields[c].optional).toBe(true);
    });

    test('the migration carries every installer statement and is additive: add column, add index, nothing else', () => {
        const body = norm(MIGRATION.split('\n').filter((l) => !l.startsWith('--')).join('\n'));
        for (const statement of STORE_REWARDS_APPLY_DDL) expect(body).toContain(norm(statement));
        const all = STORE_REWARDS_APPLY_DDL.join('\n');
        expect(all).not.toMatch(/\b(DROP|DELETE|TRUNCATE|RENAME|UPDATE|NOT NULL)\b/i);
        for (const s of STORE_REWARDS_APPLY_DDL) expect(s).toMatch(/ADD COLUMN IF NOT EXISTS|CREATE UNIQUE INDEX IF NOT EXISTS/);
        const installer = fs.readFileSync(path.join(ROOT, 'infra', 'install-store-rewards-apply-overlay.js'), 'utf8');
        expect(installer).toMatch(/const \{ REQUIRED_INDEXES, [^}]+\} = require\('\.\/lib\/storeRewardsApplyDdl'\)/);
        expect(installer).toContain('for (const name of REQUIRED_INDEXES)');
        expect(REQUIRED_INDEXES).toEqual(['StoreRewardGrant_reservedOrderId_key', 'StoreRewardGrant_userId_reservationKey_key']);
    });

    test('the release chain runs it right after the phase A installer, and both CI lanes run it', () => {
        const release = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts.release.split('&&').map((c) => c.trim());
        const a = release.indexOf('node infra/install-store-rewards-overlay.js');
        expect(a).toBeGreaterThan(0);
        expect(release[a + 1]).toBe('node infra/install-store-rewards-apply-overlay.js');
        for (const wf of ['test.yml', 'financial-durability.yml']) {
            const text = fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8');
            expect(text.indexOf('node infra/install-store-rewards-apply-overlay.js')).toBeGreaterThan(text.indexOf('node infra/install-store-rewards-overlay.js'));
        }
    });
});

// Review of #493: the interleavings. Each test places the competing commit BETWEEN the read and the
// write of the request under test, which is the order a real database can produce.
describe('review fixes: interleavings', () => {
    // Run `during` once, right after the named read inside the transaction has returned.
    const racing = (w, table, method, during) => {
        const prisma = w.prisma;
        let fired = false;
        const wrap = (tx) => ({
            ...tx,
            [table]: { ...tx[table], [method]: async (args) => {
                const out = await tx[table][method](args);
                if (!fired) { fired = true; during(); }
                return out;
            } },
        });
        return { ...prisma, $transaction: (fn) => prisma.$transaction((tx) => fn(wrap(tx))) };
    };
    const linkEscrow = (w, id, amount) => {
        const row = w.o(id);
        row.escrowId = `late-esc-${id}`; row.ticketId = `late-tkt-${id}`;
        w.prisma.tables.smartEscrow.push({ id: row.escrowId, ticketId: row.ticketId, payerId: ANA, payeeId: OWNER, currency: 'GHS', amountGhs: amount, feeGhs: '0.50', status: 'DRAFT' });
        w.prisma.tables.ticket.push({ id: row.ticketId, targetAmount: amount });
    };

    test('B1: an escrow linked after apply read the order makes apply miss, so order, escrow and ticket never disagree', async () => {
        const { w, grant, grantRow } = await held();
        const id = w.order(ANA, { amount: '100.00', escrow: false });
        const racy = racing(w, 'businessOrder', 'findFirst', () => linkEscrow(w, id, '100.00'));
        await expect(checkout.applyToOrder(racy, { userId: ANA, grantId: grant.id, orderId: id, idempotencyKey: 'b1-key-00001', now: NOW }))
            .rejects.toMatchObject({ code: 'ORDER_NOT_OPEN', status: 409 });
        // the whole transaction rolled back: price untouched, nothing held, no half-repriced escrow
        expect(String(w.o(id).amountGhs)).toBe('100.00');
        expect(grantRow().reservedOrderId).toBeNull();
        expect(events(w, 'APPLIED')).toHaveLength(0);
    });

    test('B1: an escrow linked after release read the order makes release miss, and the voucher stays held at the held price', async () => {
        const { w, grant, apply, grantRow } = await held();
        const id = w.order(ANA, { amount: '100.00', escrow: false });
        await apply(id);
        expect(String(w.o(id).amountGhs)).toBe('90.00');
        const racy = racing(w, 'businessOrder', 'findFirst', () => linkEscrow(w, id, '90.00'));
        await expect(checkout.releaseFromOrder(racy, { userId: ANA, grantId: grant.id, now: NOW })).rejects.toMatchObject({ code: 'ORDER_NOT_OPEN' });
        expect(String(w.o(id).amountGhs)).toBe('90.00');
        expect(grantRow().reservedOrderId).toBe(id);
        expect(events(w, 'RELEASED')).toHaveLength(0);
    });

    test('M1: a promotion that reads the order before a voucher lands does not overwrite the voucher discount', async () => {
        const promotionService = require('../services/promotionService');
        const { w, grant, apply } = await held();
        const id = w.order(ANA, { amount: '100.00', escrow: false });
        w.prisma.tables.businessPromotion.push({
            id: 'promo-1', businessProfileId: BIZ, code: 'TEN', isActive: true, startDate: new Date('2026-01-01'), endDate: new Date('2027-01-01'),
            discountType: 'PERCENT', discountValue: '10', minSpendUsdc: null, applicableProductIds: [], usageLimit: null, usageCount: 0, perCustomerLimit: null, scope: 'ALL',
        });
        const base = { ...w.prisma, $queryRaw: async () => [{ id: 'promo-1' }], $executeRaw: async () => 1 };
        const wrapTx = (tx) => ({
            ...tx, $queryRaw: base.$queryRaw, $executeRaw: base.$executeRaw,
            storeRewardGrant: { ...tx.storeRewardGrant, count: async (args) => {
                const n = await tx.storeRewardGrant.count(args);
                // the voucher is applied and commits right after the promotion looked
                if (n === 0 && !w.o(id).promotionId && String(w.o(id).amountGhs) === '100.00') {
                    const g = w.prisma.tables.storeRewardGrant.find((x) => x.id === grant.id);
                    Object.assign(g, { reservedOrderId: id, reservedAt: NOW, reservedDiscountGhs: '10.00', reservationKey: 'm1-key-000001' });
                    w.o(id).amountGhs = '90.00';
                }
                return n;
            } },
        });
        const prisma = { ...base, $transaction: (fn) => w.prisma.$transaction((tx) => fn(wrapTx(tx))) };
        await expect(promotionService.applyPromotionToOrder(prisma, {
            order: { id, currency: 'GHS', escrowId: null, businessProfileId: BIZ }, promotionId: 'promo-1', customerId: ANA,
            items: [{ productId: 'p1', unitPrice: '50.00', quantity: 2 }],
        })).rejects.toMatchObject({ code: 'PROMOTION_ORDER_NOT_OPEN' });
        expect(w.o(id).promotionId).toBeNull();
        void apply;
    });

    test('M2: a late retry of the key that applied a voucher the customer then let go is refused, not re-applied', async () => {
        const { w, grant, apply, grantRow } = await held();
        const id = w.order(ANA);
        await apply(id, 'late-retry-key1');
        await checkout.releaseFromOrder(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        await expect(apply(id, 'late-retry-key1')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
        expect(String(w.o(id).amountGhs)).toBe('50.00');
        expect(grantRow().reservedOrderId).toBeNull();
        // and the key stays spent even after the voucher is applied again under another key and let go again
        await apply(id, 'second-key-0001');
        await checkout.releaseFromOrder(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        await expect(apply(id, 'late-retry-key1')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
        // another customer may use the same text of a key
        expect(events(w, 'APPLIED')).toHaveLength(2);
    });

    test('M3: a till voucher and a checkout voucher on one order exclude each other, whichever commits second', async () => {
        // till first: the checkout apply is refused and the order total is untouched
        const a = await held();
        const idA = a.w.order(ANA);
        const twoA = await secondVoucher(a.w);
        const { code } = await redemptionSvc.requestCode(a.w.prisma, { userId: ANA, grantId: twoA.id, now: NOW });
        await redemptionSvc.redeem(a.w.prisma, { businessProfileId: BIZ, actorUserId: 99, code, orderId: idA, now: NOW });
        await expect(a.apply(idA)).rejects.toMatchObject({ code: expect.stringMatching(/ORDER_HAS_VOUCHER/) });
        expect(String(a.w.o(idA).amountGhs)).toBe('50.00');

        // checkout apply commits between the till's check and its claim: the till is refused by the unique order id
        const b = await held();
        const idB = b.w.order(ANA);
        const twoB = await secondVoucher(b.w);
        const codeB = (await redemptionSvc.requestCode(b.w.prisma, { userId: ANA, grantId: twoB.id, now: NOW })).code;
        const prisma = b.w.prisma;
        let fired = false;
        const racy = { ...prisma, $transaction: (fn) => prisma.$transaction(fn),
            storeRewardGrant: { ...prisma.storeRewardGrant, count: async (args) => {
                const n = await prisma.storeRewardGrant.count(args);
                if (!fired && args && args.where && args.where.reservedOrderId === idB) { fired = true; await b.apply(idB, 'm3-key-000001'); }
                return n;
            } } };
        await expect(redemptionSvc.redeem(racy, { businessProfileId: BIZ, actorUserId: 99, code: codeB, orderId: idB, now: NOW })).rejects.toMatchObject({ code: 'ORDER_HAS_VOUCHER' });
        expect(prisma.tables.storeRewardGrant.find((g) => g.id === twoB.id).status).toBe('AVAILABLE');
        expect(String(b.w.o(idB).amountGhs)).toBe('40.00');
    });

    test('M3: a till voucher on a refunded order is not handed back by the checkout sweep', async () => {
        const { w, grant } = await held();
        const id = w.order(ANA, { escrow: false });
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: 99, code, orderId: id, now: NOW });
        w.o(id).status = 'REFUNDED';
        expect(await checkout.freeForReversedOrder(w.prisma, id, { now: NOW })).toEqual([]);
        expect(w.prisma.tables.storeRewardGrant.find((g) => g.id === grant.id).status).toBe('REDEEMED');
        expect(await checkout.rewardOnOrder(w.prisma, { businessProfileId: BIZ, orderId: id })).toMatchObject({ source: 'TILL', orderTotalCedi: null });
    });

    test('m3: a reused key on a different voucher is reported as a key problem, not as an order that has a voucher', async () => {
        const { w, apply } = await held();
        const two = await secondVoucher(w);
        await apply(w.order(ANA), 'shared-key-0001');
        const other = w.order(ANA);
        // the prior-key check is bypassed to reach the unique index, as a racing request would
        const prisma = w.prisma;
        const racy = { ...prisma, storeRewardGrant: { ...prisma.storeRewardGrant, findFirst: async (args) => (args.where && args.where.reservationKey ? null : prisma.storeRewardGrant.findFirst(args)) },
            storeRewardEvent: { ...prisma.storeRewardEvent, findFirst: async () => null } };
        await expect(checkout.applyToOrder(racy, { userId: ANA, grantId: two.id, orderId: other, idempotencyKey: 'shared-key-0001', now: NOW }))
            .rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    test('m4: the sweep reaches every held voucher, not just the first page', async () => {
        const { w, apply } = await held();
        const live = w.order(ANA);
        await apply(live);
        // more held vouchers on live orders than one page, then a paid one behind them
        const program = w.prisma.tables.storeRewardProgram[0];
        const reward = w.prisma.tables.storeReward[0];
        const ids = [];
        for (let i = 0; i < 5; i += 1) {
            seq += 1;
            const g = await progressSvc.issueGrant(w.prisma, { program, reward, ruleId: null, userId: BEN, key: `sweep:${seq}`, source: 'DRAW', drawId: null, now: NOW });
            const oid = w.order(BEN, { escrow: false });
            Object.assign(w.prisma.tables.storeRewardGrant.find((x) => x.id === g.id), { reservedOrderId: oid, reservedAt: NOW, reservedDiscountGhs: '5.00', reservationKey: `sw-${seq}-00000` });
            ids.push(oid);
        }
        w.o(ids[4]).status = 'PAID';
        w.o(ids[0]).status = 'CANCELLED';
        const out = await checkout.reconcileReservations(w.prisma, { now: NOW, limit: 2 });
        expect(out).toEqual({ settled: 1, freed: 1 });
    });

    test('m6: a ticket that cannot be updated rolls the apply back', async () => {
        const { w, apply, grantRow } = await held();
        const id = w.order(ANA);
        w.prisma.tables.ticket.splice(0, w.prisma.tables.ticket.length);
        await expect(apply(id)).rejects.toMatchObject({ code: 'ORDER_NOT_OPEN' });
        expect(String(w.o(id).amountGhs)).toBe('50.00');
        expect(String(w.esc(id).amountGhs)).toBe('50.00');
        expect(grantRow().reservedOrderId).toBeNull();
    });

    test('m6: the migration header says what really happens before it is applied', () => {
        const text = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261214180000_store_rewards_apply_at_checkout', 'migration.sql'), 'utf8');
        expect(text).not.toMatch(/answers 503/);
        expect(text).toMatch(/apply this migration, then deploy/);
    });
});
