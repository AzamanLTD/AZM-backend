/**
 * Store rewards over HTTP: who may do what, and the JSON the app and the
 * portal will read. The real routes, controller, services, auth and
 * business-actor resolution run; Prisma is the schema-driven in-memory store
 * (it refuses columns the schema lacks). Rights are the existing keys.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');

const OWNER = 1; const STAFF_TILL = 2; const STAFF_NONE = 3; const ANA = 10; const STRANGER = 20;
const BIZ = 'biz-1';

function build() {
    const prisma = createStore({
        user: [OWNER, STAFF_TILL, STAFF_NONE, ANA, STRANGER].map((id) => ({ id, username: `u${id}`, role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null })),
        businessProfile: [{ id: BIZ, userId: OWNER, businessName: 'Kofi Kitchen', kybStatus: 'VERIFIED', createdAt: new Date('2026-01-01') },
            { id: 'biz-9', userId: STRANGER, businessName: 'Stranger Shop', kybStatus: 'VERIFIED', createdAt: new Date('2026-01-01') }],
        businessEmployee: [
            { id: 'e1', businessProfileId: BIZ, userId: STAFF_TILL, status: 'ACTIVE', role: 'STAFF', permissions: ['orders.manage'] },
            { id: 'e2', businessProfileId: BIZ, userId: STAFF_NONE, status: 'ACTIVE', role: 'STAFF', permissions: ['inventory.view'] },
        ],
        adminRoleAssignment: [],
    });
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
    a.use('/api/store-rewards', require('../routes/storeRewardsRoutes'));
    return { a, prisma };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const as = (a, id) => ({
    get: (u) => request(a).get(u).set('Authorization', token(id)),
    post: (u, b = {}, h = {}) => request(a).post(u).set('Authorization', token(id)).set(h).send(b),
    put: (u, b = {}) => request(a).put(u).set('Authorization', token(id)).send(b),
});
const biz = `/api/store-rewards/business/${BIZ}`;

async function setUp(a, prisma) {
    const owner = as(a, OWNER);
    expect((await owner.put(`${biz}/program`, { timezone: 'Africa/Accra' })).status).toBe(200);
    const reward = (await owner.post(`${biz}/rewards`, { type: 'DISCOUNT_PERCENT', title: '20% off', percentOff: '20.00', faceValueCedi: '10.00', validDays: 3 })).body.reward;
    const rule = (await owner.post(`${biz}/rules`, { kind: 'ORDER_COUNT', threshold: 2, rewardId: reward.id })).body.rule;
    expect((await owner.put(`${biz}/program`, { enabled: true })).body.program.enabled).toBe(true);
    // The rule counts from the moment it was created: back-date it so the seeded orders count.
    prisma.tables.storeRewardRule.find((r) => r.id === rule.id).countFrom = new Date('2020-01-01T00:00:00Z');
    return { reward, rule };
}

const paid = (prisma, id, customerId = ANA) => prisma.tables.businessOrder.push({
    id, businessProfileId: BIZ, customerId, status: 'COMPLETED', amountGhs: '40.00', createdAt: new Date('2026-12-10T10:00:00Z'),
});

describe('who may set up and run the program', () => {
    test('a stranger and a customer are refused and nothing is written', async () => {
        const { a, prisma } = build();
        for (const who of [STRANGER, ANA]) {
            expect((await as(a, who).put(`${biz}/program`, { enabled: true })).status).toBe(403);
            expect((await as(a, who).post(`${biz}/rewards`, { type: 'FREE_ITEM', title: 'x' })).status).toBe(403);
            expect((await as(a, who).post(`${biz}/redeem`, { code: 'ABCDEFGH' })).status).toBe(403);
            expect((await as(a, who).get(`${biz}/grants`)).status).toBe(403);
        }
        expect(prisma.tables.storeRewardProgram).toHaveLength(0);
        expect(prisma.tables.storeRewardEvent).toHaveLength(0);
    });

    test('an unauthenticated caller gets 401', async () => {
        const { a } = build();
        expect((await request(a).get('/api/store-rewards/me/grants')).status).toBe(401);
        expect((await request(a).post(`${biz}/redeem`).send({ code: 'x' })).status).toBe(401);
    });

    test('staff who take orders may redeem but not change the program; staff with neither may do nothing', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        expect((await as(a, STAFF_TILL).put(`${biz}/program`, { termsText: 'x' })).status).toBe(403);
        expect((await as(a, STAFF_TILL).post(`${biz}/redeem`, { code: 'ABCDEFGH' })).status).toBe(404); // allowed in; the code is just wrong
        expect((await as(a, STAFF_NONE).post(`${biz}/redeem`, { code: 'ABCDEFGH' })).status).toBe(403);
        expect((await as(a, STAFF_NONE).get(`${biz}/program`)).status).toBe(403);
    });

    test('the owner sees the program with the limits that bound it', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        const res = await as(a, OWNER).get(`${biz}/program`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, program: { enabled: true, version: expect.any(Number) }, limits: { maxPercentOff: '30.00', maxValidDays: 14 } });
        expect(res.body.rules).toHaveLength(1);
        expect(res.body.rewards[0]).toMatchObject({ type: 'DISCOUNT_PERCENT', percentOff: '20.00', faceValueCedi: '10.00', validDays: 3 });
    });

    test('a value outside the admin limits is a 400 naming the limit', async () => {
        const { a } = build();
        await as(a, OWNER).put(`${biz}/program`, {});
        const res = await as(a, OWNER).post(`${biz}/rewards`, { type: 'DISCOUNT_PERCENT', title: 'x', percentOff: '55.00', faceValueCedi: '10.00', validDays: 3 });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'LIMIT_EXCEEDED', detail: { limit: 'maxPercentOff', max: '30.00' } });
    });

    test('the admin routes refuse an ordinary user', async () => {
        const { a, prisma } = build();
        for (const [method, url] of [['get', '/api/store-rewards/admin/limits'], ['put', '/api/store-rewards/admin/limits'], ['post', '/api/store-rewards/admin/draws'], ['get', '/api/store-rewards/admin/draws'], ['post', '/api/store-rewards/admin/grants/x/revoke']]) {
            const res = await as(a, OWNER)[method](url, { killSwitch: true });
            expect(res.status).toBe(403);
        }
        expect(prisma.tables.storeRewardLimits).toHaveLength(0);
    });
});

describe('the customer and the till, end to end', () => {
    test('progress, a voucher, a code, the till, then "used" only after the server says so', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        const ana = as(a, ANA);

        // Before any order: a known 0 of 2, and nothing invented.
        let res = await ana.get(`/api/store-rewards/me/stores/${BIZ}/progress`);
        expect(res.status).toBe(200);
        expect(res.body.progress).toMatchObject({ programState: 'ACTIVE', excluded: null, vouchersAvailable: 0 });
        expect(res.body.progress.rules[0].progress).toMatchObject({ unit: 'orders', current: 0, target: 2, remaining: 2 });
        expect(res.body.newVouchers).toBe(0);

        paid(prisma, 'o1'); paid(prisma, 'o2');
        res = await ana.get(`/api/store-rewards/me/stores/${BIZ}/progress`);
        expect(res.body.newVouchers).toBe(1);
        expect(res.body.progress).toMatchObject({ orderCount: 2, spendCedi: '80.00', vouchersAvailable: 1 });
        // Reading again issues nothing more.
        expect((await ana.get(`/api/store-rewards/me/stores/${BIZ}/progress`)).body.newVouchers).toBe(0);

        res = await ana.get('/api/store-rewards/me/grants');
        expect(res.body.grants).toHaveLength(1);
        const grant = res.body.grants[0];
        expect(grant).toMatchObject({ status: 'AVAILABLE', businessName: 'Kofi Kitchen', reward: { title: '20% off', percentOff: '20.00' }, codeActive: false });
        expect(JSON.stringify(grant)).not.toMatch(/usdc/i);

        const codeRes = await ana.post(`/api/store-rewards/me/grants/${grant.id}/code`);
        expect(codeRes.status).toBe(200);
        expect(codeRes.body.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);

        // Another customer cannot make a code for Ana's voucher.
        expect((await as(a, STRANGER).post(`/api/store-rewards/me/grants/${grant.id}/code`)).status).toBe(404);

        // Not used until the till confirms.
        expect((await ana.get('/api/store-rewards/me/grants')).body.grants[0].status).toBe('AVAILABLE');
        const till = as(a, STAFF_TILL);
        const done = await till.post(`${biz}/redeem`, { code: codeRes.body.code }, { 'Idempotency-Key': 'press-1' });
        expect(done.status).toBe(200);
        expect(done.body.redemption).toMatchObject({ status: 'REDEEMED', replayed: false, customer: { username: 'u10' } });
        const again = await till.post(`${biz}/redeem`, { code: codeRes.body.code }, { 'Idempotency-Key': 'press-1' });
        expect(again.body.redemption).toMatchObject({ replayed: true, status: 'REDEEMED' });
        expect((await till.post(`${biz}/redeem`, { code: codeRes.body.code }, { 'Idempotency-Key': 'press-2' })).status).toBe(404);
        expect((await ana.get('/api/store-rewards/me/grants')).body.grants[0].status).toBe('REDEEMED');
    });

    test('the owner cannot earn at their own store: progress says why', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        paid(prisma, 'o1', OWNER); paid(prisma, 'o2', OWNER);
        const res = await as(a, OWNER).get(`/api/store-rewards/me/stores/${BIZ}/progress`);
        expect(res.body.progress).toMatchObject({ excluded: 'OWNER', orderCount: null, rules: [] });
        expect(res.body.newVouchers).toBe(0);
        expect(prisma.tables.storeRewardGrant).toHaveLength(0);
    });

    test('your stores lists only stores with a program where you hold a voucher or have paid', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        let res = await as(a, ANA).get('/api/store-rewards/me/stores');
        expect(res.body.stores).toEqual([]);
        paid(prisma, 'o1');
        res = await as(a, ANA).get('/api/store-rewards/me/stores');
        expect(res.body.stores).toHaveLength(1);
        expect(res.body.stores[0]).toMatchObject({ businessProfileId: BIZ, businessName: 'Kofi Kitchen', orderCount: 1 });
    });

    test('preferences: the customer controls being named; nothing else may be set', async () => {
        const { a } = build();
        const ana = as(a, ANA);
        expect((await ana.get('/api/store-rewards/me/preferences')).body.preferences).toEqual({ nameInDraw: false, notify: true });
        expect((await ana.put('/api/store-rewards/me/preferences', { nameInDraw: true })).body.preferences).toEqual({ nameInDraw: true, notify: true });
        expect((await ana.put('/api/store-rewards/me/preferences', { nameInDraw: 'yes' })).status).toBe(400);
        expect((await ana.put('/api/store-rewards/me/preferences', {})).status).toBe(400);
    });

    test('the business lists its own customers by activity, with no ranking and no dollar figure', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        paid(prisma, 'o1'); paid(prisma, 'o2');
        await as(a, ANA).get(`/api/store-rewards/me/stores/${BIZ}/progress`);
        const res = await as(a, OWNER).get(`${biz}/customers`);
        expect(res.status).toBe(200);
        expect(res.body.customers).toEqual([{ userId: ANA, orderCount: 2, lastOrderAt: expect.any(String), username: 'u10', vouchersHeld: 1 }]);
        expect(JSON.stringify(res.body)).not.toMatch(/rank|usdc|spend/i);
    });

    test('the business can cancel a voucher with a reason, and the customer sees it as cancelled', async () => {
        const { a, prisma } = build();
        await setUp(a, prisma);
        paid(prisma, 'o1'); paid(prisma, 'o2');
        await as(a, ANA).get(`/api/store-rewards/me/stores/${BIZ}/progress`);
        const grantId = prisma.tables.storeRewardGrant[0].id;
        expect((await as(a, OWNER).post(`${biz}/grants/${grantId}/revoke`, {})).status).toBe(400);
        expect((await as(a, OWNER).post(`${biz}/grants/${grantId}/revoke`, { reason: 'Issued in error' })).body).toMatchObject({ success: true, status: 'REVOKED' });
        expect((await as(a, ANA).get('/api/store-rewards/me/grants')).body.grants[0].status).toBe('REVOKED');
        // Another business's owner cannot touch it.
        expect((await as(a, STRANGER).post(`/api/store-rewards/business/biz-9/grants/${grantId}/revoke`, { reason: 'x' })).status).toBe(404);
    });
});

describe('a database without the new tables', () => {
    test('answers 503 not installed, never a guess', async () => {
        const { a, prisma } = build();
        prisma.storeRewardProgram.findUnique = async () => { throw Object.assign(new Error('The table does not exist'), { code: 'P2021' }); };
        const res = await as(a, ANA).get(`/api/store-rewards/me/stores/${BIZ}/progress`);
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ success: false, code: 'NOT_INSTALLED' });
    });
});
