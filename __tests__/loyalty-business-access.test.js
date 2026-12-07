// =============================================================================
// Loyalty programmes belong to their business.
//
// The business-side loyalty routes checked only that the caller was signed
// in, and addStamp's ownership check compared the owner's user id with the
// business id (never true, and skipped whenever a business id was present).
// Any signed-in user could create, edit or delete any business's programmes
// and stamp any card. These routes now need the owner of the business in the
// URL, or its ACTIVE staff holding the right; everyone else gets 403 and
// nothing is written.
//
// The real routes, controller, service, auth and business-actor resolution
// run here; Prisma is an in-memory stand-in.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 400;
const STRANGER = 401;      // owns a business of their own
const STAFF = 402;         // works for the owner's business
const CUSTOMER = 403;
const MULTI_OWNER = 404;   // owns two businesses
const OWNERS_BIZ = 'biz-owner';
const STRANGERS_BIZ = 'biz-stranger';
const MULTI_OLD = 'biz-multi-old';
const MULTI_NEW = 'biz-multi-new';

function app({ staffPermissions = ['marketing.promotions.manage'] } = {}) {
    const businesses = [
        { id: OWNERS_BIZ, userId: OWNER, createdAt: new Date('2026-01-01') },
        { id: STRANGERS_BIZ, userId: STRANGER, createdAt: new Date('2026-01-01') },
        { id: MULTI_OLD, userId: MULTI_OWNER, createdAt: new Date('2025-01-01') },
        { id: MULTI_NEW, userId: MULTI_OWNER, createdAt: new Date('2026-06-01') },
    ];
    const programs = [
        { id: 'prog-1', businessProfileId: OWNERS_BIZ, name: 'Coffee', type: 'STAMP', stampsRequired: 3, isActive: true },
        { id: 'prog-off', businessProfileId: OWNERS_BIZ, name: 'Old', type: 'STAMP', stampsRequired: 3, isActive: false },
        { id: 'prog-multi', businessProfileId: MULTI_NEW, name: 'Bread', type: 'STAMP', stampsRequired: 5, isActive: true },
    ];
    const cards = [];
    const pick = (row, select) => (row && select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row || null);
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v);
    const sorted = (rows, orderBy) => (orderBy ? [...rows].sort((a, b) => a.createdAt - b.createdAt) : rows);
    const withProgram = (card) => card && { ...card, loyaltyProgram: programs.find((p) => p.id === card.loyaltyProgramId) };
    const cardKey = (where) => (where.loyaltyProgramId_userId
        ? cards.find((c) => c.loyaltyProgramId === where.loyaltyProgramId_userId.loyaltyProgramId && c.userId === where.loyaltyProgramId_userId.userId)
        : cards.find((c) => c.id === where.id));
    const prisma = {
        user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false })) },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
        businessProfile: {
            findFirst: jest.fn(async ({ where, select, orderBy } = {}) => pick(sorted(businesses, orderBy).find((b) => matches(b, where)), select)),
            findUnique: jest.fn(async ({ where, select } = {}) => pick(businesses.find((b) => matches(b, where)), select)),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where } = {}) => (where.userId === STAFF ? { businessProfileId: OWNERS_BIZ, businessProfile: { id: OWNERS_BIZ } } : null)),
            findUnique: jest.fn(async ({ where } = {}) => (where.businessProfileId_userId.userId === STAFF && where.businessProfileId_userId.businessProfileId === OWNERS_BIZ
                ? { permissions: staffPermissions, status: 'ACTIVE', role: 'STAFF' } : null)),
        },
        loyaltyProgram: {
            count: jest.fn(async ({ where }) => programs.filter((p) => matches(p, where)).length),
            create: jest.fn(async ({ data }) => { const row = { id: `prog-${programs.length + 1}`, isActive: true, ...data }; programs.push(row); return row; }),
            findMany: jest.fn(async ({ where }) => programs.filter((p) => matches(p, where))),
            findUnique: jest.fn(async ({ where, select }) => pick(programs.find((p) => p.id === where.id), select)),
            update: jest.fn(async ({ where, data }) => Object.assign(programs.find((p) => p.id === where.id), data)),
            delete: jest.fn(async ({ where }) => programs.splice(programs.findIndex((p) => p.id === where.id), 1)[0]),
        },
        loyaltyCard: {
            findUnique: jest.fn(async ({ where, include }) => { const c = cardKey(where); return include ? withProgram(c) : c || null; }),
            findMany: jest.fn(async ({ where }) => cards.filter((c) => matches(c, where)).map(withProgram)),
            create: jest.fn(async ({ data, include }) => {
                const row = { id: `card-${cards.length + 1}`, stampsCollected: 0, totalRewardsRedeemed: 0, ...data };
                cards.push(row);
                return include ? withProgram(row) : row;
            }),
            update: jest.fn(async ({ where, data, include }) => {
                const c = cardKey(where);
                if (data.stampsCollected && data.stampsCollected.increment) c.stampsCollected += data.stampsCollected.increment;
                if (data.lastStampAt) c.lastStampAt = data.lastStampAt;
                return include ? withProgram(c) : c;
            }),
            updateMany: jest.fn(async ({ where, data }) => {
                const c = cards.find((x) => x.id === where.id && x.userId === where.userId && x.stampsCollected >= where.stampsCollected.gte);
                if (!c) return { count: 0 };
                c.stampsCollected -= data.stampsCollected.decrement;
                c.totalRewardsRedeemed += 1;
                return { count: 1 };
            }),
        },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
    a.use('/api/loyalty', require('../routes/loyaltyRoutes'));
    return { a, programs, cards };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const as = (a, id) => ({
    post: (url, body = {}) => request(a).post(url).set('Authorization', token(id)).send(body),
    patch: (url, body = {}) => request(a).patch(url).set('Authorization', token(id)).send(body),
    del: (url) => request(a).delete(url).set('Authorization', token(id)),
    get: (url) => request(a).get(url).set('Authorization', token(id)),
});
const base = `/api/loyalty/business/${OWNERS_BIZ}/programs`;

describe('business-side loyalty: a stranger is refused', () => {
    test('create', async () => {
        const { a, programs } = app();
        const res = await as(a, STRANGER).post(base, { name: 'Free coffee', rewardDescription: 'One coffee' });
        expect(res.status).toBe(403);
        expect(programs.filter((p) => p.businessProfileId === OWNERS_BIZ)).toHaveLength(2);
    });

    test('update', async () => {
        const { a, programs } = app();
        const res = await as(a, STRANGER).patch(`${base}/prog-1`, { name: 'Hijacked' });
        expect(res.status).toBe(403);
        expect(programs.find((p) => p.id === 'prog-1').name).toBe('Coffee');
    });

    test('delete', async () => {
        const { a, programs } = app();
        const res = await as(a, STRANGER).del(`${base}/prog-1`);
        expect(res.status).toBe(403);
        expect(programs.find((p) => p.id === 'prog-1')).toBeTruthy();
    });

    test('stamp (including stamping their own card)', async () => {
        const { a, cards } = app();
        const res = await as(a, STRANGER).post(`${base}/prog-1/stamp`, { userId: STRANGER });
        expect(res.status).toBe(403);
        expect(cards).toEqual([]);
    });

    test('a plain customer cannot stamp themselves either', async () => {
        const { a, cards } = app();
        const res = await as(a, CUSTOMER).post(`${base}/prog-1/stamp`, { userId: CUSTOMER });
        expect(res.status).toBe(403);
        expect(cards).toEqual([]);
    });

    test('naming the stranger\'s own business in the URL does not reach another business\'s programme', async () => {
        const { a, programs, cards } = app();
        const upd = await as(a, STRANGER).patch(`/api/loyalty/business/${STRANGERS_BIZ}/programs/prog-1`, { name: 'Hijacked' });
        expect(upd.status).toBe(400);
        expect(programs.find((p) => p.id === 'prog-1').name).toBe('Coffee');
        const stamp = await as(a, STRANGER).post(`/api/loyalty/business/${STRANGERS_BIZ}/programs/prog-1/stamp`, { userId: STRANGER });
        expect(stamp.status).toBe(400);
        expect(cards).toEqual([]);
    });

    test('staff without the right are refused; staff of another business too', async () => {
        const { a } = app({ staffPermissions: ['shifts.view'] });
        expect((await as(a, STAFF).post(base, { name: 'X', rewardDescription: 'Y' })).status).toBe(403);
        expect((await as(a, STAFF).post(`${base}/prog-1/stamp`, { userId: CUSTOMER })).status).toBe(403);
        const { a: a2 } = app();
        expect((await as(a2, STAFF).post(`/api/loyalty/business/${STRANGERS_BIZ}/programs`, { name: 'X', rewardDescription: 'Y' })).status).toBe(403);
    });

    test('inactive programmes are not listed for a stranger', async () => {
        const { a } = app();
        const res = await as(a, STRANGER).get(`${base}?includeInactive=true`);
        expect(res.status).toBe(200);
        expect(res.body.data.map((p) => p.id)).toEqual(['prog-1']);
    });
});

describe('business-side loyalty: the owner and authorised staff succeed', () => {
    test('owner creates, updates, stamps and deletes', async () => {
        const { a, programs, cards } = app();
        const created = await as(a, OWNER).post(base, { name: 'Free coffee', rewardDescription: 'One coffee', businessProfileId: STRANGERS_BIZ });
        expect(created.status).toBe(201);
        expect(created.body.data.businessProfileId).toBe(OWNERS_BIZ);

        const upd = await as(a, OWNER).patch(`${base}/prog-1`, { name: 'Coffee club' });
        expect(upd.status).toBe(200);
        expect(programs.find((p) => p.id === 'prog-1').name).toBe('Coffee club');

        const stamp = await as(a, OWNER).post(`${base}/prog-1/stamp`, { userId: CUSTOMER });
        expect(stamp.status).toBe(200);
        expect(cards).toEqual([expect.objectContaining({ loyaltyProgramId: 'prog-1', userId: CUSTOMER, stampsCollected: 1 })]);

        const del = await as(a, OWNER).del(`${base}/prog-1`);
        expect(del.status).toBe(200);
        expect(programs.find((p) => p.id === 'prog-1')).toBeUndefined();
    });

    test('owner sees inactive programmes', async () => {
        const { a } = app();
        const res = await as(a, OWNER).get(`${base}?includeInactive=true`);
        expect(res.body.data.map((p) => p.id).sort()).toEqual(['prog-1', 'prog-off']);
    });

    test('staff holding the right manage programmes; counter staff (orders.manage) may stamp but not edit', async () => {
        const { a } = app();
        expect((await as(a, STAFF).post(base, { name: 'X', rewardDescription: 'Y' })).status).toBe(201);
        const { a: counter, cards } = app({ staffPermissions: ['orders.manage'] });
        expect((await as(counter, STAFF).post(`${base}/prog-1/stamp`, { userId: CUSTOMER })).status).toBe(200);
        expect(cards).toHaveLength(1);
        expect((await as(counter, STAFF).patch(`${base}/prog-1`, { name: 'Z' })).status).toBe(403);
    });

    test('an owner of several businesses manages the newer one too', async () => {
        const { a, programs } = app();
        const res = await as(a, MULTI_OWNER).patch(`/api/loyalty/business/${MULTI_NEW}/programs/prog-multi`, { name: 'Bread club' });
        expect(res.status).toBe(200);
        expect(programs.find((p) => p.id === 'prog-multi').name).toBe('Bread club');
    });

    test('an inactive programme cannot be stamped', async () => {
        const { a, cards } = app();
        const res = await as(a, OWNER).post(`${base}/prog-off/stamp`, { userId: CUSTOMER });
        expect(res.status).toBe(400);
        expect(cards).toEqual([]);
    });
});

describe('customer side touches only the caller\'s own card', () => {
    test('redeem spends the caller\'s stamps once, and never another customer\'s', async () => {
        const { a, cards } = app();
        cards.push({ id: 'card-a', loyaltyProgramId: 'prog-1', userId: CUSTOMER, stampsCollected: 3, totalRewardsRedeemed: 0 });
        cards.push({ id: 'card-b', loyaltyProgramId: 'prog-1', userId: STRANGER, stampsCollected: 0, totalRewardsRedeemed: 0 });

        const stranger = await as(a, STRANGER).post('/api/loyalty/me/programs/prog-1/redeem', { userId: CUSTOMER });
        expect(stranger.status).toBe(400);
        expect(cards.find((c) => c.id === 'card-a').stampsCollected).toBe(3);

        const mine = await as(a, CUSTOMER).post('/api/loyalty/me/programs/prog-1/redeem');
        expect(mine.status).toBe(200);
        expect(cards.find((c) => c.id === 'card-a')).toMatchObject({ stampsCollected: 0, totalRewardsRedeemed: 1 });

        const again = await as(a, CUSTOMER).post('/api/loyalty/me/programs/prog-1/redeem');
        expect(again.status).toBe(400);
    });

    test('/me/cards lists only the caller\'s cards', async () => {
        const { a, cards } = app();
        cards.push({ id: 'card-a', loyaltyProgramId: 'prog-1', userId: CUSTOMER, stampsCollected: 1 });
        cards.push({ id: 'card-b', loyaltyProgramId: 'prog-1', userId: STRANGER, stampsCollected: 2 });
        const res = await as(a, CUSTOMER).get('/api/loyalty/me/cards');
        expect(res.status).toBe(200);
        expect(res.body.data.map((c) => c.id)).toEqual(['card-a']);
    });
});
