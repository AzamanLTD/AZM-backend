// =============================================================================
// Marketplace banner flag: the read rule, its expiry, the public reads that
// publish it, and the admin endpoint that sets it.
//
//   • A business is featured while isFeatured is true AND featuredUntil is
//     null or later than now (services/marketplace/featuredBusiness).
//   • Public reads (GET /api/business/search, GET /api/business/:bizId,
//     GET /api/marketplace/business/:bizId) publish `featured` and leave the
//     stored isFeatured / featuredUntil columns out.
//   • PUT /api/admin/businesses/:bizId/featured needs business.manage (the
//     real effective-role gate runs here; the admin's role comes from a
//     stand-in AdminRoleAssignment row) and writes an AuditLog row in the same
//     transaction as the change.
//
// Prisma is stubbed: no database.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// Story rings are their own suite; here they would only need more stubs.
jest.mock('../services/marketplace/businessStoryStateService', () => ({ attachStoryState: jest.fn(async () => {}) }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const {
    isFeaturedNow, withPublicFeatured, parseFeaturedRequest, FeaturedBusinessError,
} = require('../services/marketplace/featuredBusiness');

const NOW = new Date('2026-12-07T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const at = (ms) => new Date(NOW.getTime() + ms);

describe('the read rule', () => {
    test.each([
        ['flag off', { isFeatured: false, featuredUntil: null }, false],
        ['flag off with an end ahead', { isFeatured: false, featuredUntil: at(HOUR) }, false],
        ['flag on, no end', { isFeatured: true, featuredUntil: null }, true],
        ['flag on, end ahead', { isFeatured: true, featuredUntil: at(HOUR) }, true],
        ['flag on, end as an ISO string ahead', { isFeatured: true, featuredUntil: at(HOUR).toISOString() }, true],
        ['flag on, end passed (expired)', { isFeatured: true, featuredUntil: at(-HOUR) }, false],
        ['flag on, end exactly now (expired)', { isFeatured: true, featuredUntil: NOW }, false],
        ['flag on, end unreadable', { isFeatured: true, featuredUntil: 'not a date' }, false],
        ['flag truthy but not true', { isFeatured: 'true', featuredUntil: null }, false],
        ['a row without the columns', { bizId: 'BIZ-1' }, false],
    ])('%s', (_label, row, expected) => {
        expect(isFeaturedNow(row, NOW)).toBe(expected);
    });

    test('expiry is read at the moment asked, not stored', () => {
        const row = { isFeatured: true, featuredUntil: at(HOUR) };
        expect(isFeaturedNow(row, NOW)).toBe(true);
        expect(isFeaturedNow(row, at(HOUR + 1))).toBe(false);
    });

    test('the public view publishes featured and leaves the stored columns out', () => {
        const view = withPublicFeatured({ bizId: 'BIZ-1', businessName: 'Kofi', isFeatured: true, featuredUntil: at(-HOUR) }, NOW);
        expect(view).toEqual({ bizId: 'BIZ-1', businessName: 'Kofi', featured: false });
    });
});

describe('what an admin may send', () => {
    test('on with no end, on with an end ahead, off', () => {
        expect(parseFeaturedRequest({ featured: true }, NOW)).toEqual({ isFeatured: true, featuredUntil: null });
        expect(parseFeaturedRequest({ featured: true, featuredUntil: null }, NOW)).toEqual({ isFeatured: true, featuredUntil: null });
        expect(parseFeaturedRequest({ featured: true, featuredUntil: '2026-12-31T23:59:00Z' }, NOW))
            .toEqual({ isFeatured: true, featuredUntil: new Date('2026-12-31T23:59:00Z') });
        // Off clears the end, whatever was sent with it.
        expect(parseFeaturedRequest({ featured: false, featuredUntil: '2026-12-31T23:59:00Z' }, NOW)).toEqual({ isFeatured: false, featuredUntil: null });
    });

    test.each([
        [null],
        [[]],
        [{}],
        [{ featured: 'yes' }],
        [{ featured: 1 }],
        [{ featured: true, featuredUntil: 'tomorrow' }],
        [{ featured: true, featuredUntil: '2026-13-45T00:00:00Z' }],
        [{ featured: true, featuredUntil: 1767225600000 }],
    ])('refuses %p', (body) => {
        expect(() => parseFeaturedRequest(body, NOW)).toThrow(FeaturedBusinessError);
    });

    test('refuses an end that has already passed: it would store a banner that never shows', () => {
        let err;
        try { parseFeaturedRequest({ featured: true, featuredUntil: at(-HOUR).toISOString() }, NOW); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(FeaturedBusinessError);
        expect(err.code).toBe('FEATURED_UNTIL_PAST');
    });
});

// ── Public reads ─────────────────────────────────────────────────────────────

const FUTURE = new Date(Date.now() + 24 * HOUR);
const PAST = new Date(Date.now() - 24 * HOUR);
const ROWS = [
    { id: 'p1', bizId: 'BIZ-000000001', businessName: 'Always', category: 'RETAIL', isSuspended: false, isFeatured: true, featuredUntil: null, businessMeta: null },
    { id: 'p2', bizId: 'BIZ-000000002', businessName: 'Until Tomorrow', category: 'RETAIL', isSuspended: false, isFeatured: true, featuredUntil: FUTURE, businessMeta: null },
    { id: 'p3', bizId: 'BIZ-000000003', businessName: 'Expired', category: 'RETAIL', isSuspended: false, isFeatured: true, featuredUntil: PAST, businessMeta: null },
    { id: 'p4', bizId: 'BIZ-000000004', businessName: 'Plain', category: 'RETAIL', isSuspended: false, isFeatured: false, featuredUntil: null, businessMeta: null },
];
const byBizId = (bizId) => ROWS.find((r) => r.bizId === bizId) || null;

function fakeRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}
const fakeReq = (prisma, extra = {}) => ({ app: { get: () => prisma }, params: {}, query: {}, ...extra });

describe('public reads publish featured', () => {
    test('GET /api/business/search: each card says featured by the rule, without the stored columns', async () => {
        const prisma = {
            businessProfile: { findMany: jest.fn(async () => ROWS.map((r) => ({ ...r, user: { id: 1, username: 'o' } }))) },
            businessProduct: { groupBy: jest.fn(async () => []) },
        };
        const { searchBusinesses } = require('../controllers/businessController');
        const res = fakeRes();
        await searchBusinesses(fakeReq(prisma), res);
        expect(res.statusCode).toBe(200);
        const featured = Object.fromEntries(res.body.businesses.map((b) => [b.businessName, b.featured]));
        expect(featured).toEqual({ Always: true, 'Until Tomorrow': true, Expired: false, Plain: false });
        for (const b of res.body.businesses) {
            expect(b).not.toHaveProperty('isFeatured');
            expect(b).not.toHaveProperty('featuredUntil');
        }
    });

    test.each(ROWS.map((r) => [r.businessName, r.bizId]))('GET /api/business/:bizId (%s)', async (_name, bizId) => {
        const prisma = { businessProfile: { findFirst: jest.fn(async ({ where }) => byBizId(where.bizId)) } };
        const { getBusinessByBizId } = require('../controllers/businessController');
        const res = fakeRes();
        await getBusinessByBizId(fakeReq(prisma, { params: { bizId } }), res);
        expect(res.statusCode).toBe(200);
        const row = byBizId(bizId);
        expect(res.body.business.featured).toBe(isFeaturedNow(row));
        expect(res.body.business).not.toHaveProperty('isFeatured');
        expect(res.body.business).not.toHaveProperty('featuredUntil');
    });

    test.each(ROWS.map((r) => [r.businessName, r.bizId]))('GET /api/marketplace/business/:bizId (%s)', async (_name, bizId) => {
        const prisma = {
            businessProfile: {
                findUnique: jest.fn(async ({ where }) => {
                    const row = byBizId(where.bizId);
                    return row && { ...row, totalVolume: '0', averageRating: '0', locations: [], products: [], hotelRooms: [] };
                }),
            },
        };
        const { getBusinessDetail } = require('../controllers/hotelMarketplaceController');
        const res = fakeRes();
        await getBusinessDetail(fakeReq(prisma, { params: { bizId } }), res);
        expect(res.statusCode).toBe(200);
        // The detail read asks for the columns it needs for the rule.
        const { select } = prisma.businessProfile.findUnique.mock.calls[0][0];
        expect(select).toEqual(expect.objectContaining({ isFeatured: true, featuredUntil: true }));
        const { business } = res.body.data;
        expect(business.featured).toBe(isFeaturedNow(byBizId(bizId)));
        expect(business).not.toHaveProperty('isFeatured');
        expect(business).not.toHaveProperty('featuredUntil');
    });
});

// ── Admin endpoint ───────────────────────────────────────────────────────────

const ADMIN = 7100;
const TARGET = { id: 'p4', bizId: 'BIZ-000000004', businessName: 'Plain', isFeatured: false, featuredUntil: null };

function adminApp(role, { storedRole = 'ADMIN', auditFails = false } = {}) {
    const writes = { updates: [], audits: [] };
    const tx = {
        businessProfile: {
            findUnique: jest.fn(async ({ where }) => (where.bizId === TARGET.bizId ? { ...TARGET } : null)),
            update: jest.fn(async ({ data }) => { writes.updates.push(data); return { ...TARGET, ...data }; }),
        },
        auditLog: {
            create: jest.fn(async ({ data }) => {
                if (auditFails) throw new Error('audit table unavailable');
                writes.audits.push(data);
                return { id: 'audit-1' };
            }),
        },
    };
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ id: ADMIN, role: storedRole, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2026-01-01') })) },
        adminRoleAssignment: { findUnique: jest.fn(async () => (role ? { userId: ADMIN, role, assignedAt: new Date('2026-02-01') } : null)) },
        // The stand-in transaction runs the callback; a throw inside it is
        // what makes a real one roll back.
        $transaction: jest.fn(async (fn) => fn(tx)),
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/admin', require('../routes/adminRoutes'));
    return { a, prisma, tx, writes };
}

const auth = `Bearer ${jwt.sign({ id: ADMIN, role: 'ADMIN', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const URL = `/api/admin/businesses/${TARGET.bizId}/featured`;

describe('PUT /api/admin/businesses/:bizId/featured', () => {
    test.each([['legacy ADMIN', null], ['SUPER_ADMIN', 'SUPER_ADMIN']])('%s features a business until a date, audit-logged', async (_label, role) => {
        const { a, writes } = adminApp(role);
        const until = new Date(Date.now() + 7 * 24 * HOUR).toISOString();
        const res = await request(a).put(URL).set('Authorization', auth).send({ featured: true, featuredUntil: until });
        expect(res.status).toBe(200);
        expect(res.body.business).toEqual(expect.objectContaining({ bizId: TARGET.bizId, isFeatured: true, featured: true }));
        expect(writes.updates).toEqual([{ isFeatured: true, featuredUntil: new Date(until) }]);
        expect(writes.audits).toHaveLength(1);
        expect(writes.audits[0]).toEqual(expect.objectContaining({
            actorId: ADMIN, action: 'BUSINESS_FEATURED', targetType: 'BUSINESS_PROFILE', targetId: TARGET.id,
        }));
        expect(writes.audits[0].metadata.before).toEqual({ isFeatured: false, featuredUntil: null });
        expect(writes.audits[0].metadata.after.isFeatured).toBe(true);
    });

    test('clearing it is logged as BUSINESS_UNFEATURED', async () => {
        const { a, writes } = adminApp(null);
        const res = await request(a).put(URL).set('Authorization', auth).send({ featured: false });
        expect(res.status).toBe(200);
        expect(res.body.business.featured).toBe(false);
        expect(writes.updates).toEqual([{ isFeatured: false, featuredUntil: null }]);
        expect(writes.audits[0].action).toBe('BUSINESS_UNFEATURED');
    });

    test.each(['FINANCE_ADMIN', 'SUPPORT_ADMIN', 'COMPLIANCE_ADMIN', 'READ_ONLY_ADMIN'])('%s (no business.manage) is refused, and nothing is read or written', async (role) => {
        const { a, prisma, tx, writes } = adminApp(role);
        const res = await request(a).put(URL).set('Authorization', auth).send({ featured: true });
        expect(res.status).toBe(403);
        expect(res.body.requiredPermissions).toEqual(['business.manage']);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.businessProfile.findUnique).not.toHaveBeenCalled();
        expect(writes.updates).toEqual([]);
        expect(writes.audits).toEqual([]);
    });

    test('an admin whose role cannot be verified is refused', async () => {
        const { a, prisma } = adminApp(null, { storedRole: 'USER' });
        const res = await request(a).put(URL).set('Authorization', auth).send({ featured: true });
        expect(res.status).toBe(403);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('no token is refused', async () => {
        const { a, prisma } = adminApp(null);
        const res = await request(a).put(URL).send({ featured: true });
        expect(res.status).toBe(401);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('an unknown business is 404 and nothing is written', async () => {
        const { a, writes } = adminApp(null);
        const res = await request(a).put('/api/admin/businesses/BIZ-999999999/featured').set('Authorization', auth).send({ featured: true });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('BUSINESS_NOT_FOUND');
        expect(writes.updates).toEqual([]);
        expect(writes.audits).toEqual([]);
    });

    test('an end already passed is 400 and nothing is written', async () => {
        const { a, prisma } = adminApp(null);
        const res = await request(a).put(URL).set('Authorization', auth)
            .send({ featured: true, featuredUntil: new Date(Date.now() - HOUR).toISOString() });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('FEATURED_UNTIL_PAST');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('a failed audit row fails the change inside its transaction (500, generic message)', async () => {
        const { a, prisma } = adminApp(null, { auditFails: true });
        const res = await request(a).put(URL).set('Authorization', auth).send({ featured: true });
        expect(res.status).toBe(500);
        expect(res.body.message).not.toMatch(/audit table/);
        // The throw happened inside the transaction callback, so a real
        // transaction rolls the update back.
        await expect(prisma.$transaction.mock.results[0].value).rejects.toThrow('audit table unavailable');
    });
});
