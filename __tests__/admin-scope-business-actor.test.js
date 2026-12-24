// =============================================================================
// An admin looking in on a business is answered on the routes built on
// services/businessActor, as on the routes behind requirePermission.
//
// The admin portal sends x-admin-business-id; adminBusinessScope validates it
// (a real ADMIN, a business that exists) into req.adminBusinessScope, and
// requirePermission honours it. businessActor resolved the business from the
// caller's own relationships only, so orders, products, the invoice list,
// locations, reservations, transit trips, stay terms and GET /api/business/me
// refused an admin looking in (404 or 403) while the Business OS pages next
// to them answered.
//
// businessActor now honours the same scope with the same rule
// (authorizeAdminImpersonation): an admin reads any business and changes one
// only when it is Azaman's own testing business and the admin holds
// business.manage; a read-only admin role reads and changes nothing; an admin without a resolvable role is
// refused. Owners and staff are unchanged, and a non-admin sending the header
// gets nothing from it.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const ADMIN = 7001;
const OWNER = 7002;
const OUTSIDER = 7003;      // owns a business of their own
const NOBODY = 7004;        // owns nothing, works nowhere
const BIZ = 'biz-looked-at';
const OWN = 'biz-outsiders-own';

function stand(assignment, { demoted = false, testing = false } = {}) {
    const seen = new Set();
    const audits = [];
    const businesses = {
        [BIZ]: { id: BIZ, userId: OWNER, bizId: 'BIZ-000000001', businessName: 'Looked At', category: 'HOSPITALITY', kybStatus: testing ? 'UNVERIFIED' : 'VERIFIED', isTesting: testing, isSuspended: false, businessMeta: {}, createdAt: new Date('2026-01-01') },
        [OWN]: { id: OWN, userId: OUTSIDER, bizId: 'BIZ-000000002', businessName: 'Outsider Own', category: 'RETAIL', kybStatus: 'VERIFIED', isSuspended: false, businessMeta: {}, createdAt: new Date('2026-01-01') },
    };
    const users = {
        [ADMIN]: { id: ADMIN, role: demoted ? 'USER' : 'ADMIN', username: 'admin' },
        [OWNER]: { id: OWNER, role: 'USER', username: 'owner' },
        [OUTSIDER]: { id: OUTSIDER, role: 'USER', username: 'outsider' },
        [NOBODY]: { id: NOBODY, role: 'USER', username: 'nobody' },
    };
    const project = (row, args = {}) => {
        if (!row) return null;
        const full = { ...row, user: { id: row.userId, username: users[row.userId].username, profilePictureUrl: null, azamanId: null, kycStatus: 'VERIFIED' } };
        if (!args.select) return full;
        return Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, full[k]]));
    };
    const find = (where = {}) => Object.values(businesses).find((b) => Object.entries(where).every(([k, v]) => b[k] === v));
    const note = (args) => {
        const w = args && args.where;
        if (w && typeof w.businessProfileId === 'string') seen.add(w.businessProfileId);
    };
    const table = (overrides = {}) => new Proxy(overrides, {
        get: (target, method) => {
            if (method in target) return target[method];
            if (typeof method !== 'string') return undefined;
            return async (args) => {
                note(args);
                if (method === 'findMany' || method === 'groupBy') return [];
                if (method === 'count') return 0;
                if (method === 'aggregate') return { _sum: {}, _count: 0, _avg: {} };
                return null;
            };
        },
    });
    const tables = {
        user: table({
            findUnique: async ({ where } = {}) => {
                const u = users[where && where.id];
                return u ? { ...u, tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false, createdAt: new Date('2025-01-01') } : null;
            },
        }),
        adminRoleAssignment: table({
            findUnique: async ({ where } = {}) => (where && where.userId === ADMIN && assignment ? { userId: ADMIN, role: assignment, assignedAt: new Date('2026-01-01') } : null),
        }),
        businessProfile: table({
            findUnique: async (args = {}) => project(find(args.where), args),
            findFirst: async (args = {}) => project(find(args.where), args),
        }),
        businessEmployee: table({ findFirst: async () => null, findUnique: async () => null }),
        auditLog: table({ create: async ({ data }) => { audits.push(data); return data; } }),
    };
    const prisma = new Proxy(tables, {
        get: (target, key) => {
            if (key in target) return target[key];
            if (key === '$transaction') return async (fn) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn));
            if (typeof key !== 'string' || key === 'then' || key.startsWith('$')) return undefined;
            target[key] = table();
            return target[key];
        },
    });
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    // As src/routes/index.js mounts it: once, ahead of every router.
    app.use(require('../middleware/adminBusinessScope').adminBusinessScope);
    app.use('/api/business', require('../routes/businessRoutes'));
    app.use('/api/reservations', require('../routes/reservationRoutes'));
    app.use('/api/marketplace', require('../routes/marketplaceRoutes'));
    return { app, seen, audits };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: id === ADMIN ? 'ADMIN' : 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const get = (app, url, id, scope = BIZ) => {
    const call = request(app).get(url).set('Authorization', token(id));
    return scope ? call.set('x-admin-business-id', scope) : call;
};

// The routes built on businessActor that the portal opens for a business.
const READS = [
    '/api/business/me',
    '/api/business/orders',
    '/api/business/products',
    '/api/business/invoices',
    '/api/business/locations',
    `/api/reservations/business/${BIZ}`,
    '/api/marketplace/business/trips',
    '/api/reservations/policy/penalties',
];

describe('an admin with full access, looking in on a business', () => {
    test.each(READS)('GET %s answers for that business', async (url) => {
        const { app, seen } = stand(null);   // legacy ADMIN: full access
        const res = await get(app, url, ADMIN);
        expect([url, res.status]).toEqual([url, 200]);
        for (const id of seen) expect(id).toBe(BIZ);
    });

    test('GET /api/business/me is the business looked at, with every right and not as its owner', async () => {
        const { app } = stand('SUPER_ADMIN');
        const res = await get(app, '/api/business/me', ADMIN);
        expect(res.status).toBe(200);
        expect(res.body.business.id).toBe(BIZ);
        expect(res.body.access).toEqual({ isOwner: false, permissions: ['*'] });
        // Not the owner: the owner's account details stay out.
        expect(res.body.business.user).toEqual({ username: 'owner' });
    });

    test('the lists read that business\'s rows', async () => {
        const { app, seen } = stand(null);
        for (const url of ['/api/business/orders', '/api/business/locations', '/api/marketplace/business/trips', `/api/reservations/business/${BIZ}`]) {
            await get(app, url, ADMIN);
        }
        expect([...seen]).toEqual([BIZ]);
    });

    test('may change a testing business too, as behind requirePermission, and the audit says who did', async () => {
        const { app, audits } = stand('SUPER_ADMIN', { testing: true });
        const res = await request(app).post('/api/business/locations')
            .set('Authorization', token(ADMIN)).set('x-admin-business-id', BIZ)
            .send({ name: 'Branch' });
        expect(res.status).not.toBe(403);
        expect(res.status).not.toBe(404);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ actorId: ADMIN, action: 'ADMIN_ACTED_IN_TESTING_BUSINESS', targetId: BIZ, metadata: { method: 'POST', path: '/api/business/locations' } });
    });

    test('changes nothing in any other business', async () => {
        const { app, seen, audits } = stand('SUPER_ADMIN');
        const res = await request(app).post('/api/business/locations')
            .set('Authorization', token(ADMIN)).set('x-admin-business-id', BIZ)
            .send({ name: 'Branch' });
        expect([403, 404]).toContain(res.status);
        expect(seen.size).toBe(0);
        expect(audits).toHaveLength(0);
    });
});

describe('a read-only admin role', () => {
    test.each(READS)('GET %s reads the business', async (url) => {
        const { app } = stand('READ_ONLY_ADMIN');
        expect([url, (await get(app, url, ADMIN)).status]).toEqual([url, 200]);
    });

    test('reads it with no rights of its own (gated fields stay hidden)', async () => {
        const { app } = stand('READ_ONLY_ADMIN');
        const res = await get(app, '/api/business/me', ADMIN);
        expect(res.body.access).toEqual({ isOwner: false, permissions: [] });
    });

    test('changes nothing', async () => {
        const { app, seen } = stand('READ_ONLY_ADMIN');
        const res = await request(app).post('/api/business/locations')
            .set('Authorization', token(ADMIN)).set('x-admin-business-id', BIZ)
            .send({ name: 'Branch' });
        expect([403, 404]).toContain(res.status);
        expect(seen.size).toBe(0);
    });
});

describe('an admin with no resolvable role', () => {
    test('is refused: a token still saying ADMIN for an account no longer ADMIN', async () => {
        const { app, seen } = stand(null, { demoted: true });
        for (const url of READS) {
            const res = await get(app, url, ADMIN);
            expect([url, [403, 404].includes(res.status)]).toEqual([url, true]);
        }
        expect(seen.size).toBe(0);
    });
});

describe('the header from anyone else', () => {
    test.each(READS.filter((u) => !u.startsWith('/api/reservations/business')))('a non-admin with a business of their own still gets their own from %s', async (url) => {
        const { app, seen } = stand(null);
        const res = await get(app, url, OUTSIDER);
        expect([url, res.status]).toEqual([url, 200]);
        expect(seen.has(BIZ)).toBe(false);
    });

    test('GET /api/business/me: the outsider\'s own business, never the one named', async () => {
        const { app } = stand(null);
        const res = await get(app, '/api/business/me', OUTSIDER);
        expect(res.body.business.id).toBe(OWN);
        expect(res.body.access.isOwner).toBe(true);
    });

    test.each(READS)('a non-admin with no business is refused %s, as without the header', async (url) => {
        const { app, seen } = stand(null);
        const withHeader = await get(app, url, NOBODY);
        const without = await get(app, url, NOBODY, null);
        expect([url, withHeader.status]).toEqual([url, without.status]);
        expect([403, 404]).toContain(withHeader.status);
        expect(seen.size).toBe(0);
    });

    test('an admin naming a business that does not exist gets nothing', async () => {
        const { app } = stand(null);
        const res = await get(app, '/api/business/me', ADMIN, 'no-such-business');
        expect(res.status).toBe(404);
    });
});

describe('the owner, unchanged', () => {
    test.each(READS)('GET %s answers the owner for their business', async (url) => {
        const { app, seen } = stand(null);
        const res = await get(app, url, OWNER, null);
        expect([url, res.status]).toEqual([url, 200]);
        for (const id of seen) expect(id).toBe(BIZ);
    });
});
