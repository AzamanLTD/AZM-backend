/**
 * Store rewards, the second server step: the admin audit names draw winners,
 * paid orders issue vouchers (and refunds take back what only they earned),
 * a customer can quote a voucher against an unpaid order, and the scheduled
 * jobs. Run through the real services, the real order service and the real
 * routes on the schema-driven in-memory store (test-support/
 * storeRewardsPrismaStub.js), which refuses columns the schema lacks and
 * enforces its unique indexes. Every instant is injected.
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
const drawSvc = require('../services/storeRewards/drawService');
const hooks = require('../services/storeRewards/orderHooks');
const StoreRewardsWorker = require('../workers/storeRewardsWorker');

const OWNER = 1; const ANA = 10; const BEN = 11; const CY = 12; const ADMIN = 30;
const BIZ = 'biz-1';
const SET_UP_AT = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-16T12:00:00Z'); // a Wednesday; the week of 14 Dec is open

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
        user: [OWNER, ANA, BEN, CY, ADMIN].map((id) => ({ id, username: `user${id}`, role: id === ADMIN ? 'ADMIN' : 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null })),
        businessProfile: [{ id: BIZ, userId: OWNER, businessName: 'Kofi Kitchen', kybStatus: 'VERIFIED', createdAt: new Date('2026-01-01') }],
        businessEmployee: [],
        adminRoleAssignment: [],
    });
    const order = (customerId, iso, { amount = '25.00', status = 'COMPLETED', currency = 'GHS' } = {}) => {
        seq += 1;
        prisma.tables.businessOrder.push({ id: `ord-${seq}`, businessProfileId: BIZ, customerId, status, amountGhs: amount, currency, createdAt: new Date(iso) });
        return `ord-${seq}`;
    };
    const statusOf = (id) => prisma.tables.businessOrder.find((o) => o.id === id).status;
    const setStatus = (id, status) => { prisma.tables.businessOrder.find((o) => o.id === id).status = status; };
    return { prisma, order, statusOf, setStatus };
}

async function configured(w, { ruleBody = { kind: 'ORDER_COUNT', threshold: 3 }, rewardBody = {}, programBody = {} } = {}) {
    const { prisma } = w;
    await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { timezone: 'Africa/Accra', ...programBody } });
    const reward = await programSvc.createReward(prisma, {
        businessProfileId: BIZ, actorUserId: OWNER,
        body: { type: 'DISCOUNT_PERCENT', title: '20% off', percentOff: '20.00', faceValueCedi: '10.00', validDays: 3, ...rewardBody },
    });
    const rule = await programSvc.createRule(prisma, { businessProfileId: BIZ, actorUserId: OWNER, now: SET_UP_AT, body: { ...ruleBody, rewardId: reward.id } });
    await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } });
    return { reward, rule };
}

const grantsOf = (w, userId = ANA) => w.prisma.tables.storeRewardGrant.filter((g) => g.userId === userId);

// 1. the admin audit names the winners
describe('the admin draw audit names the winners', () => {
    async function drawn() {
        const w = world();
        await configured(w, { rewardBody: { drawPrize: true, faceValueCedi: '10.00' } });
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { drawEnabled: true, drawWeeklyBudgetCedi: '30.00', drawWinnersPerWeek: 2 } });
        [ANA, BEN, CY].forEach((u, i) => { for (let k = 0; k <= i; k += 1) w.order(u, `2026-12-${String(8 + k).padStart(2, '0')}T10:00:00Z`); });
        const { draw } = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 'seed', now: NOW });
        return { w, draw };
    }

    test('winners carry a username; the stored draw and its verification are unchanged', async () => {
        const { w, draw } = await drawn();
        const named = await drawSvc.withWinnerUsernames(w.prisma, draw);
        expect(named.winners).toHaveLength(2);
        for (const x of named.winners) expect(x.username).toBe(`user${x.userId}`);
        expect(named.verification).toEqual(draw.verification);
        expect(w.prisma.tables.storeRewardDraw[0].winners.every((x) => !('username' in x))).toBe(true);
    });

    test('a winner whose account is gone is null, never an invented name', async () => {
        const { w, draw } = await drawn();
        w.prisma.tables.user.splice(0, w.prisma.tables.user.length, ...w.prisma.tables.user.filter((u) => u.role === 'ADMIN'));
        const named = await drawSvc.withWinnerUsernames(w.prisma, draw);
        expect(named.winners.every((x) => x.username === null)).toBe(true);
    });

    test('over HTTP the admin list and run carry usernames, and a customer view still does not', async () => {
        const { w } = await drawn();
        const a = express();
        a.set('prisma', w.prisma);
        a.use(express.json());
        a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        a.use('/api/store-rewards', require('../routes/storeRewardsRoutes'));
        const tok = (id, role) => `Bearer ${jwt.sign({ id, role, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
        const list = await request(a).get('/api/store-rewards/admin/draws').set('Authorization', tok(ADMIN, 'ADMIN'));
        expect(list.status).toBe(200);
        expect(list.body.draws[0].winners.map((x) => x.username).sort()).toEqual(list.body.draws[0].winners.map((x) => `user${x.userId}`).sort());
        const again = await request(a).post('/api/store-rewards/admin/draws').set('Authorization', tok(ADMIN, 'ADMIN')).send({ businessProfileId: BIZ, weekKey: '2026-12-07' });
        expect(again.status).toBe(200);
        expect(again.body.draw.winners.every((x) => typeof x.username === 'string')).toBe(true);
        const asUser = await request(a).get('/api/store-rewards/admin/draws').set('Authorization', tok(ANA, 'USER'));
        expect(asUser.status).toBe(403);
        const mine = await request(a).get(`/api/store-rewards/me/stores/${BIZ}/draw`).set('Authorization', tok(ANA, 'USER'));
        expect(mine.status).toBe(200);
        expect(JSON.stringify(mine.body)).not.toMatch(/"username":"user/);
    });
});

// 2. paid orders issue vouchers
describe('the paid-order hook', () => {
    test('a paid order that completes a rule issues the voucher once, however many paths reach it', async () => {
        const w = world();
        await configured(w);
        ['2026-12-03', '2026-12-05'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const third = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'PAID' });
        expect(await hooks.afterOrderPaid(w.prisma, third, { now: NOW })).toHaveLength(1);
        expect(await hooks.afterOrderPaid(w.prisma, third, { now: NOW })).toHaveLength(0);
        await Promise.all([hooks.afterOrderPaid(w.prisma, third, { now: NOW }), hooks.afterOrderPaid(w.prisma, third, { now: NOW })]);
        expect(grantsOf(w)).toHaveLength(1);
    });

    test('an unpaid or cancelled order issues nothing', async () => {
        const w = world();
        await configured(w, { ruleBody: { kind: 'ORDER_COUNT', threshold: 2 } });
        w.order(ANA, '2026-12-03T10:00:00Z');
        const open = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        const gone = w.order(ANA, '2026-12-09T10:00:00Z', { status: 'CANCELLED' });
        expect(await hooks.afterOrderPaid(w.prisma, open, { now: NOW })).toEqual([]);
        expect(await hooks.afterOrderPaid(w.prisma, gone, { now: NOW })).toEqual([]);
        expect(grantsOf(w)).toHaveLength(0);
    });

    test('it never throws: a broken database, a missing table, no models, no id', async () => {
        const w = world();
        const broken = { storeRewardProgram: {}, storeRewardGrant: {}, businessOrder: { findUnique: async () => { throw new Error('db down'); } } };
        expect(await hooks.afterOrderPaid(broken, 'x')).toEqual([]);
        const missing = { storeRewardProgram: {}, storeRewardGrant: {}, businessOrder: { findUnique: async () => { throw Object.assign(new Error('no table'), { code: 'P2021' }); } } };
        expect(await hooks.afterOrderPaid(missing, 'x')).toEqual([]);
        expect(await hooks.afterOrderPaid({}, 'x')).toEqual([]);
        expect(await hooks.afterOrderPaid(w.prisma, null)).toEqual([]);
        expect(await hooks.afterOrderReversed(broken, 'x')).toEqual([]);
        expect(await hooks.afterOrderReversed({}, 'x')).toEqual([]);
    });

    test('the platform kill switch issues nothing', async () => {
        const w = world();
        await configured(w);
        ['2026-12-03', '2026-12-05'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const third = w.order(ANA, '2026-12-08T10:00:00Z');
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { killSwitch: true } });
        expect(await hooks.afterOrderPaid(w.prisma, third, { now: NOW })).toEqual([]);
    });
});

describe('the real order paths call the hook', () => {
    // businessOrderService.updateOrderStatusFromEscrow is what moves a store
    // order to PAID / COMPLETED / REFUNDED when its escrow does.
    const orderService = require('../services/businessOrderService');
    const link = (w, id, escrowId) => { w.prisma.tables.businessOrder.find((o) => o.id === id).escrowId = escrowId; };

    test('funding the escrow pays the order and issues the voucher; a replay changes nothing', async () => {
        const w = world();
        await configured(w);
        ['2026-12-03', '2026-12-05'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const third = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        link(w, third, 'esc-1');
        await orderService.updateOrderStatusFromEscrow(w.prisma, 'esc-1', 'FUNDED');
        expect(w.statusOf(third)).toBe('PAID');
        expect(grantsOf(w)).toHaveLength(1);
        await orderService.updateOrderStatusFromEscrow(w.prisma, 'esc-1', 'FUNDED');
        expect(grantsOf(w)).toHaveLength(1);
    });

    test('a rewards fault never changes the order transition', async () => {
        const w = world();
        const id = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        link(w, id, 'esc-2');
        w.prisma.storeRewardProgram.findUnique = async () => { throw new Error('rewards broke'); };
        const out = await orderService.updateOrderStatusFromEscrow(w.prisma, 'esc-2', 'FUNDED');
        expect(out.status).toBe('PAID');
    });

    test('a refunded escrow refunds the order and takes back the voucher only that order earned', async () => {
        const w = world();
        await configured(w);
        ['2026-12-03', '2026-12-05'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const third = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        link(w, third, 'esc-3');
        await orderService.updateOrderStatusFromEscrow(w.prisma, 'esc-3', 'FUNDED');
        expect(grantsOf(w)[0].status).toBe('AVAILABLE');
        await orderService.updateOrderStatusFromEscrow(w.prisma, 'esc-3', 'REFUNDED');
        expect(w.statusOf(third)).toBe('REFUNDED');
        expect(grantsOf(w)[0]).toMatchObject({ status: 'REVOKED', revokedReason: expect.stringMatching(/refunded or cancelled/) });
    });

    test('pay-at-the-store hand-over counts the order', async () => {
        const w = world();
        await configured(w, { ruleBody: { kind: 'ORDER_COUNT', threshold: 2 } });
        w.order(ANA, '2026-12-05T10:00:00Z');
        const id = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'shopFulfilmentService.js'), 'utf8');
        // The hook sits inside the pay-at-the-store branch of handOver, after the order is completed.
        const branch = src.slice(src.indexOf('if (collected !== true)'), src.indexOf('const fresh = await loadOwnOrder(prisma, businessProfileId, order.id);'));
        expect(branch).toMatch(/status: 'COMPLETED'/);
        expect(branch).toMatch(/storeRewards\/orderHooks'\)\.afterOrderPaid\(prisma, order\.id\)/);
        // And the hook does count a completed pay-at-the-store order.
        w.setStatus(id, 'COMPLETED');
        expect(await hooks.afterOrderPaid(w.prisma, id, { now: NOW })).toHaveLength(1);
    });

    test('the bulk status route calls the hook for the orders it moved', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'businessOSRoutes.js'), 'utf8');
        const at = src.indexOf("router.post('/orders/bulk-status'");
        const block = src.slice(at, src.indexOf("router.post('/orders/:id/refund'"));
        expect(block).toMatch(/orderHooks/);
        expect(block).toMatch(/afterOrderPaid/);
        // Cancelling moved to a service of its own, one order at a time, and takes the voucher back there.
        expect(block).toMatch(/shopOrderCancelService/);
        const cancelling = fs.readFileSync(path.join(__dirname, '..', 'services', 'shopOrderCancelService.js'), 'utf8');
        expect(cancelling).toMatch(/orderHooks'\)\.afterOrderReversed/);
    });
});

// 4. a refund or cancel takes back what only that order earned
describe('refund and cancel revoke an unused voucher the order earned', () => {
    async function earned() {
        const w = world();
        const c = await configured(w);
        ['2026-12-03', '2026-12-05'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const third = w.order(ANA, '2026-12-08T10:00:00Z');
        const [grant] = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        return { w, c, third, grant };
    }

    test('an unused voucher is cancelled, with an event, and the reward issue count is given back', async () => {
        const { w, c, third, grant } = await earned();
        expect(w.prisma.tables.storeReward.find((r) => r.id === c.reward.id).issuedCount).toBe(1);
        w.setStatus(third, 'REFUNDED');
        expect(await hooks.afterOrderReversed(w.prisma, third, { now: NOW })).toEqual([grant.id]);
        expect(grantsOf(w)[0]).toMatchObject({ status: 'REVOKED', codeHash: null });
        expect(w.prisma.tables.storeReward.find((r) => r.id === c.reward.id).issuedCount).toBe(0);
        expect(w.prisma.tables.storeRewardEvent.some((e) => e.type === 'REVOKED' && e.grantId === grant.id && e.detail.reason === 'ORDER_REVERSED' && e.detail.orderId === third)).toBe(true);
    });

    test('it is safe to run again', async () => {
        const { w, third } = await earned();
        w.setStatus(third, 'CANCELLED');
        await hooks.afterOrderReversed(w.prisma, third, { now: NOW });
        expect(await hooks.afterOrderReversed(w.prisma, third, { now: NOW })).toEqual([]);
        expect(grantsOf(w)).toHaveLength(1);
    });

    test('a used voucher is never taken back', async () => {
        const { w, third, grant } = await earned();
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: grant.id, now: NOW });
        await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: ADMIN, code, now: NOW });
        w.setStatus(third, 'REFUNDED');
        expect(await hooks.afterOrderReversed(w.prisma, third, { now: NOW })).toEqual([]);
        expect(grantsOf(w)[0].status).toBe('REDEEMED');
    });

    test('a voucher the customer would still hold without that order stays', async () => {
        const { w } = await earned();
        const extra = w.order(ANA, '2026-12-09T10:00:00Z'); // a fourth order: the first cycle never needed it
        w.setStatus(extra, 'REFUNDED');
        expect(await hooks.afterOrderReversed(w.prisma, extra, { now: NOW })).toEqual([]);
        expect(grantsOf(w)[0].status).toBe('AVAILABLE');
    });

    test('a paid order is not a reversal, and another customer voucher is untouched', async () => {
        const { w, third } = await earned();
        expect(await hooks.afterOrderReversed(w.prisma, third, { now: NOW })).toEqual([]);
        const other = w.order(BEN, '2026-12-09T10:00:00Z', { status: 'REFUNDED' });
        expect(await hooks.afterOrderReversed(w.prisma, other, { now: NOW })).toEqual([]);
        expect(grantsOf(w)[0].status).toBe('AVAILABLE');
    });

    test('after a refund the customer can earn the voucher again with a new order, once', async () => {
        const { w, third } = await earned();
        w.setStatus(third, 'REFUNDED');
        await hooks.afterOrderReversed(w.prisma, third, { now: NOW });
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        w.order(ANA, '2026-12-10T10:00:00Z');
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(1);
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        expect(grantsOf(w).map((g) => g.status).sort()).toEqual(['AVAILABLE', 'REVOKED']);
    });

    test('a draw prize is left alone: the draw is its own audited record', async () => {
        const w = world();
        await configured(w, { rewardBody: { drawPrize: true } });
        const o = w.order(ANA, '2026-12-08T10:00:00Z', { status: 'REFUNDED' });
        const reward = w.prisma.tables.storeReward[0];
        const program = w.prisma.tables.storeRewardProgram[0];
        await progressSvc.issueGrant(w.prisma, { program, reward, ruleId: null, userId: ANA, key: 'draw:d1:user:10', source: 'DRAW', drawId: null, now: NOW });
        expect(await hooks.afterOrderReversed(w.prisma, o, { now: NOW })).toEqual([]);
        expect(grantsOf(w)[0].status).toBe('AVAILABLE');
    });
});

// 3. the checkout quote
describe('quoting a voucher against an unpaid order', () => {
    async function held(over = {}) {
        const w = world();
        await configured(w, over);
        ['2026-12-03', '2026-12-05', '2026-12-08'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const [grant] = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        const open = (amount = '50.00', extra = {}) => {
            const id = w.order(ANA, '2026-12-16T10:00:00Z', { amount, status: 'AWAITING_PAYMENT' });
            Object.assign(w.prisma.tables.businessOrder.find((o) => o.id === id), extra);
            return id;
        };
        return { w, grant, open };
    }
    const quote = (w, grantId, orderId, userId = ANA, now = NOW) => redemptionSvc.quoteForOrder(w.prisma, { userId, grantId, orderId, now });

    test('the discount is worked out on the server from the order, in cedi, capped by the voucher face value', async () => {
        const { w, grant, open } = await held();
        const small = open('30.00');
        expect(await quote(w, grant.id, small)).toMatchObject({ applicable: true, currency: 'GHS', orderTotalCedi: '30.00', discountCedi: '6.00', totalAfterCedi: '24.00' });
        const big = open('500.00'); // 20% would be 100.00, the voucher face value is 10.00
        expect(await quote(w, grant.id, big)).toMatchObject({ discountCedi: '10.00', totalAfterCedi: '490.00' });
    });

    test('a quote writes nothing and uses nothing up', async () => {
        const { w, grant, open } = await held();
        const id = open();
        const before = JSON.stringify(w.prisma.tables);
        await quote(w, grant.id, id);
        expect(JSON.stringify(w.prisma.tables)).toBe(before);
    });

    test('today platform limits cap it: a lowered percentage and a lowered maximum value', async () => {
        const { w, grant, open } = await held();
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { maxPercentOff: '10.00' } });
        expect(await quote(w, grant.id, open('50.00'))).toMatchObject({ discountCedi: '5.00' });
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { maxRewardValueCedi: '3.00' } });
        expect(await quote(w, grant.id, open('50.00'))).toMatchObject({ discountCedi: '3.00' });
    });

    test('below the reward minimum spend it is not applicable, and says why', async () => {
        const { w, grant, open } = await held({ rewardBody: { minSpendCedi: '40.00' } });
        expect(await quote(w, grant.id, open('30.00'))).toMatchObject({ applicable: false, reason: 'BELOW_MINIMUM', discountCedi: '0.00', minSpendCedi: '40.00' });
        expect(await quote(w, grant.id, open('45.00'))).toMatchObject({ applicable: true });
    });

    test('never after it expired, was cancelled, or was used', async () => {
        const { w, grant, open } = await held();
        const id = open();
        await expect(quote(w, grant.id, id, ANA, new Date(NOW.getTime() + days(4)))).rejects.toMatchObject({ code: 'VOUCHER_EXPIRED', status: 409 });
        await redemptionSvc.revokeGrant(w.prisma, { grantId: grant.id, actorUserId: ADMIN, reason: 'test', now: NOW });
        await expect(quote(w, grant.id, id)).rejects.toMatchObject({ code: 'VOUCHER_REVOKED' });
        const second = await held();
        const { code } = await redemptionSvc.requestCode(second.w.prisma, { userId: ANA, grantId: second.grant.id, now: NOW });
        await redemptionSvc.redeem(second.w.prisma, { businessProfileId: BIZ, actorUserId: ADMIN, code, now: NOW });
        await expect(quote(second.w, second.grant.id, second.open())).rejects.toMatchObject({ code: 'VOUCHER_REDEEMED' });
    });

    test('only the customer own voucher, on their own open cedi order at that store', async () => {
        const { w, grant, open } = await held();
        const id = open();
        await expect(quote(w, grant.id, id, BEN)).rejects.toMatchObject({ code: 'GRANT_NOT_FOUND', status: 404 });
        const theirs = w.order(BEN, '2026-12-16T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        await expect(quote(w, grant.id, theirs)).rejects.toMatchObject({ code: 'ORDER_MISMATCH' });
        const paid = w.order(ANA, '2026-12-16T10:00:00Z', { status: 'PAID' });
        await expect(quote(w, grant.id, paid)).rejects.toMatchObject({ code: 'ORDER_NOT_OPEN' });
        const usdc = open('50.00', { currency: 'USDC' });
        await expect(quote(w, grant.id, usdc)).rejects.toMatchObject({ code: 'ORDER_NOT_CEDI' });
        const noAmount = open(null);
        await expect(quote(w, grant.id, noAmount)).rejects.toMatchObject({ code: 'ORDER_NOT_CEDI' });
    });

    test('a free-item voucher cannot be priced here: the till works it out, and the value is null, not 0', async () => {
        const { w, grant, open } = await held({ rewardBody: { type: 'FREE_ITEM', itemName: 'Coffee', percentOff: null } });
        expect(await quote(w, grant.id, open())).toMatchObject({ applicable: false, reason: 'AT_THE_TILL', discountCedi: null, totalAfterCedi: null });
    });

    test('the platform kill switch stops quoting', async () => {
        const { w, grant, open } = await held();
        const id = open();
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { killSwitch: true } });
        await expect(quote(w, grant.id, id)).rejects.toMatchObject({ code: 'REWARDS_DISABLED' });
    });

    test('over HTTP: GET only, orderId required, no amount from the client is read, USDC never appears', async () => {
        const { w, grant, open } = await held();
        const a = express();
        a.set('prisma', w.prisma);
        a.use(express.json());
        a.use('/api/store-rewards', require('../routes/storeRewardsRoutes'));
        const tok = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
        const id = open('50.00');
        const url = `/api/store-rewards/me/grants/${grant.id}/quote`;
        expect((await request(a).get(url)).status).toBe(401);
        expect((await request(a).get(url).set('Authorization', tok(ANA))).status).toBe(400);
        const ok = await request(a).get(`${url}?orderId=${id}&amountGhs=0.01&discountCedi=999`).set('Authorization', tok(ANA));
        expect(ok.status).toBe(200);
        expect(ok.body.quote).toMatchObject({ discountCedi: '10.00', totalAfterCedi: '40.00', currency: 'GHS' });
        expect(JSON.stringify(ok.body)).not.toMatch(/usdc/i);
        const stranger = await request(a).get(`${url}?orderId=${id}`).set('Authorization', tok(BEN));
        expect(stranger.status).toBe(404);
        expect((await request(a).post(url).set('Authorization', tok(ANA)).send({ orderId: id })).status).toBe(404);
    });
});

// 5. the scheduled jobs
describe('the scheduled jobs', () => {
    test('expiry writes EXPIRED onto lapsed vouchers only', async () => {
        const w = world();
        await configured(w);
        ['2026-12-03', '2026-12-05', '2026-12-08'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        expect(await worker._expiryTick()).toEqual({ expired: 0 });
        const later = new StoreRewardsWorker(w.prisma, { clock: () => new Date(NOW.getTime() + days(4)) });
        expect(await later._expiryTick()).toEqual({ expired: 1 });
        expect(grantsOf(w)[0].status).toBe('EXPIRED');
        expect(await later._expiryTick()).toEqual({ expired: 0 });
    });

    async function drawWorld() {
        const w = world();
        await configured(w, { rewardBody: { drawPrize: true, faceValueCedi: '10.00' } });
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { drawEnabled: true, drawWeeklyBudgetCedi: '30.00', drawWinnersPerWeek: 1 } });
        w.order(ANA, '2026-12-08T10:00:00Z');
        w.order(BEN, '2026-12-09T10:00:00Z');
        return w;
    }

    test('the draw runs once for the closed week and an hourly repeat changes nothing', async () => {
        const w = await drawWorld();
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        expect(await worker._drawTick()).toMatchObject({ checked: 1, ran: 1, alreadyRun: 0, failed: 0 });
        expect(await worker._drawTick()).toMatchObject({ checked: 1, ran: 0, alreadyRun: 1 });
        expect(w.prisma.tables.storeRewardDraw).toHaveLength(1);
        expect(w.prisma.tables.storeRewardGrant.filter((g) => g.source === 'DRAW')).toHaveLength(1);
        expect(w.prisma.tables.storeRewardDraw[0]).toMatchObject({ weekKey: '2026-12-07', triggeredById: null, status: 'DONE' });
    });

    test('a business with its program paused or ended is passed over without an error', async () => {
        const w = await drawWorld();
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: false } });
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        expect(await worker._drawTick()).toEqual({ checked: 0, ran: 0, alreadyRun: 0, notRun: 0, failed: 0 });
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true, endsAt: '2026-12-10T00:00:00.000Z' } });
        expect(await worker._drawTick()).toMatchObject({ checked: 1, ran: 0, notRun: 1, failed: 0 });
    });

    test('the platform kill switch stops both jobs', async () => {
        const w = await drawWorld();
        await limitsSvc.updateLimits(w.prisma, { adminId: ADMIN, body: { killSwitch: true } });
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => new Date(NOW.getTime() + days(30)) });
        expect(await worker._drawTick()).toEqual({ skipped: 'KILL_SWITCH' });
        expect(await worker._expiryTick()).toEqual({ skipped: 'KILL_SWITCH' });
        expect(w.prisma.tables.storeRewardDraw).toHaveLength(0);
    });

    test('a database without the tables is a quiet skip, and any other fault is logged, never thrown', async () => {
        const missing = { storeRewardLimits: { findUnique: async () => { throw Object.assign(new Error('x'), { code: 'P2021' }); } } };
        expect(await new StoreRewardsWorker(missing)._drawTick()).toEqual({ skipped: 'NOT_INSTALLED' });
        const broken = { storeRewardLimits: { findUnique: async () => { throw new Error('db down'); } } };
        expect(await new StoreRewardsWorker(broken)._expiryTick()).toEqual({ failed: true });
    });

    test('a tick that is still running is not started twice', async () => {
        const w = await drawWorld();
        const worker = new StoreRewardsWorker(w.prisma, { clock: () => NOW });
        const [a, b] = await Promise.all([worker._drawTick(), worker._drawTick()]);
        expect([a, b].filter((r) => r.skipped === 'ALREADY_RUNNING')).toHaveLength(1);
    });

    test('both jobs are registered on the scheduler, and the handlers exist on the worker class', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'index.js'), 'utf8');
        expect(src).toMatch(/register\('store-rewards-expiry',[^\n]*storeRewardsWorker\._expiryTick\(\)/);
        expect(src).toMatch(/register\('store-rewards-draw',[^\n]*storeRewardsWorker\._drawTick\(\)/);
        expect(src).toMatch(/const storeRewardsWorker = new StoreRewardsWorker\(/);
        expect(typeof StoreRewardsWorker.prototype._expiryTick).toBe('function');
        expect(typeof StoreRewardsWorker.prototype._drawTick).toBe('function');
    });
});
