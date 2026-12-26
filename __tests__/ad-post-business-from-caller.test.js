// =============================================================================
// POST /api/ad-posts posts for the business the caller acts for, never one
// named in the request.
//
// The handler passed req.body.businessProfileId straight to the ad service,
// which checked only that the business existed: anyone signed in (with a
// verified business of their own to pass the KYB gate) could post an ad,
// and the story that goes with it, as any other business. The business now
// comes from services/businessActor (the owner, staff holding
// marketing.publish, or an admin looking in on it); a body naming another
// business is refused.
//
// The real route, KYB gate, admin scope and ad service run here; Prisma is a
// stand-in that records what was created.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const ATTACKER = 300;   // owns ATTACKERS_BIZ
const VICTIM = 301;     // owns VICTIMS_BIZ
const STAFF = 302;      // works for the victim
const NOBODY = 303;
const ADMIN = 304;
const ATTACKERS_BIZ = 'biz-attacker';
const VICTIMS_BIZ = 'biz-victim';

function app({ staffPermissions = ['marketing.publish'], victim = {} } = {}) {
    const businesses = [
        { id: ATTACKERS_BIZ, userId: ATTACKER, businessName: 'Attacker Ltd', kybStatus: 'VERIFIED', isSuspended: false, logoUrl: 'https://res.cloudinary.com/azaman/image/upload/business/logos/logo.png', createdAt: new Date('2026-01-01') },
        { id: VICTIMS_BIZ, userId: VICTIM, businessName: 'Victim Ltd', kybStatus: 'VERIFIED', isSuspended: false, logoUrl: 'https://res.cloudinary.com/azaman/image/upload/business/logos/logo.png', createdAt: new Date('2026-01-01'), ...victim },
    ];
    const created = [];
    const pick = (row, select) => (row && select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row || null);
    const find = (where = {}) => businesses.find((b) => Object.entries(where).every(([k, v]) => b[k] === v));
    const recorder = (model) => new Proxy({}, {
        get: (_, method) => async (args = {}) => {
            if (method === 'findUnique') return created.find((c) => c.model === model && c.id === args.where.id) || null;
            if (method === 'delete') return created.splice(created.findIndex((c) => c.id === args.where.id), 1)[0];
            if (method === 'create') { const row = { id: `${model}-${created.length + 1}`, ...args.data }; created.push({ model, ...row }); return row; }
            if (method === 'findMany') return [];
            if (method === 'count') return 0;
            return null;
        },
    });
    const tables = {
        user: { findUnique: jest.fn(async ({ where } = {}) => ({ id: where.id, role: where.id === ADMIN ? 'ADMIN' : 'USER', username: `u${where.id}`, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2025-01-01') })) },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
        businessProfile: {
            findFirst: jest.fn(async ({ where, select } = {}) => pick(find(where), select)),
            findUnique: jest.fn(async ({ where, select } = {}) => pick(find(where), select)),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where } = {}) => (where.userId === STAFF ? { businessProfileId: VICTIMS_BIZ, businessProfile: { id: VICTIMS_BIZ, kybStatus: 'VERIFIED', isSuspended: false } } : null)),
            findUnique: jest.fn(async ({ where } = {}) => (where.businessProfileId_userId && where.businessProfileId_userId.userId === STAFF
                ? { permissions: staffPermissions, status: 'ACTIVE', role: 'MARKETER' } : null)),
        },
    };
    const prisma = new Proxy(tables, {
        get: (target, key) => {
            if (key in target) return target[key];
            if (key === '$transaction') return async (fn) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn));
            if (typeof key !== 'string' || key === 'then' || key.startsWith('$')) return undefined;
            target[key] = recorder(key);
            return target[key];
        },
    });
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use((req, res, next) => { req.prisma = prisma; next(); });
    a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
    a.use('/api/ad-posts', require('../routes/adPostRoutes'));
    return { a, created };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: id === ADMIN ? 'ADMIN' : 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const post = (a, id, body, scope) => {
    const call = request(a).post('/api/ad-posts').set('Authorization', token(id));
    return (scope ? call.set('x-admin-business-id', scope) : call).send({ title: 'Half price', bodyText: 'Today only', ...body });
};
const adsFor = (created) => created.filter((c) => c.model === 'businessAdPost').map((c) => c.businessProfileId);

describe('POST /api/ad-posts', () => {
    test('naming another business is refused, and nothing is posted for it', async () => {
        const { a, created } = app();
        const res = await post(a, ATTACKER, { businessProfileId: VICTIMS_BIZ });
        expect(res.status).toBe(403);
        expect(created).toEqual([]);
    });

    test('the owner posts for their own business, named or not', async () => {
        const { a, created } = app();
        expect((await post(a, ATTACKER, {})).status).toBe(201);
        expect((await post(a, ATTACKER, { businessProfileId: ATTACKERS_BIZ })).status).toBe(201);
        expect(adsFor(created)).toEqual([ATTACKERS_BIZ, ATTACKERS_BIZ]);
    });

    test('staff with marketing.publish post for their employer', async () => {
        const { a, created } = app();
        expect((await post(a, STAFF, {})).status).toBe(201);
        expect(adsFor(created)).toEqual([VICTIMS_BIZ]);
    });

    test('staff without it are refused', async () => {
        const { a, created } = app({ staffPermissions: ['shifts.view'] });
        expect((await post(a, STAFF, {})).status).toBe(403);
        expect(created).toEqual([]);
    });

    test('someone who acts for no business is refused, whatever they name', async () => {
        const { a, created } = app();
        expect((await post(a, NOBODY, { businessProfileId: VICTIMS_BIZ })).status).toBe(403);
        expect(created).toEqual([]);
    });

    test('an admin looking in on a business that is not a testing one posts nothing', async () => {
        const { a, created } = app();
        expect((await post(a, ADMIN, {}, VICTIMS_BIZ)).status).toBe(403);
        expect(created).toEqual([]);
    });

    test('an admin working in a testing business posts for that business', async () => {
        const { a, created } = app({ victim: { isTesting: true } });
        expect((await post(a, ADMIN, {}, VICTIMS_BIZ)).status).toBe(201);
        expect(adsFor(created)).toEqual([VICTIMS_BIZ]);
    });

    // The KYB gate checks the business the ad is for, whoever the caller is.
    // It checked only the caller's own business or employment; an admin has
    // neither, so it let them post for a business that has not passed KYB.
    test('an admin looking in on a business that has not passed KYB is refused, and nothing is posted', async () => {
        const { a, created } = app({ victim: { kybStatus: 'PENDING' } });
        const res = await post(a, ADMIN, {}, VICTIMS_BIZ);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('KYB_REQUIRED');
        expect(created).toEqual([]);
    });

    test('an admin looking in on a suspended business is refused, and nothing is posted', async () => {
        const { a, created } = app({ victim: { isSuspended: true } });
        const res = await post(a, ADMIN, {}, VICTIMS_BIZ);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('BUSINESS_SUSPENDED');
        expect(created).toEqual([]);
    });

    test('the owner and staff of a business that has not passed KYB are refused as before', async () => {
        const { a, created } = app({ victim: { kybStatus: 'PENDING' } });
        expect((await post(a, VICTIM, {})).body.code).toBe('KYB_REQUIRED');
        expect((await post(a, STAFF, {})).body.code).toBe('KYB_REQUIRED');
        expect(created).toEqual([]);
    });
});

describe('DELETE /api/ad-posts/:id', () => {
    const remove = (a, id, ad) => request(a).delete(`/api/ad-posts/${ad}`).set('Authorization', token(id));

    test('staff who may post an ad may take it down again', async () => {
        const { a, created } = app();
        const { body } = await post(a, STAFF, {});
        expect((await remove(a, STAFF, body.id)).status).toBe(200);
        expect(adsFor(created)).toEqual([]);
    });

    test('staff without marketing.publish, and somebody of another business, take nothing down', async () => {
        const { a, created } = app({ staffPermissions: ['shifts.view'] });
        const { body } = await post(a, VICTIM, {});
        expect((await remove(a, STAFF, body.id)).status).toBe(403);
        expect((await remove(a, NOBODY, body.id)).status).toBe(403);
        const other = await remove(a, ATTACKER, body.id);
        expect(other.status).toBe(403);
        expect(other.body.code).toBe('AD_POST_NOT_YOURS');
        expect(adsFor(created)).toEqual([VICTIMS_BIZ]);
    });

    test('an ad that is gone is a 404', async () => {
        const { a } = app();
        const res = await remove(a, VICTIM, 'ad-missing');
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('AD_POST_NOT_FOUND');
    });
});
