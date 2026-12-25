// =============================================================================
// Time off is requested for yourself, or by someone who decides time off.
//
// POST /api/business-os/time-off had no permission check and took the
// employee from the body: any member of staff could file leave for any
// colleague. A member of staff now files for themselves (their own active
// staff record); filing for someone else needs shifts.approve_timeoff (the
// owner holds it, as does a full-access admin looking in).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 500;
const AMA = 501;      // staff, no approval right
const KOFI = 502;     // staff
const MANAGER = 503;  // staff with shifts.approve_timeoff
const NOBODY = 504;
const BIZ = 'biz-leave';
const STAFF = {
    [AMA]: { id: 'emp-ama', userId: AMA, permissions: ['shifts.view'] },
    [KOFI]: { id: 'emp-kofi', userId: KOFI, permissions: ['shifts.view'] },
    [MANAGER]: { id: 'emp-mgr', userId: MANAGER, permissions: ['shifts.view', 'shifts.approve_timeoff'] },
};
const byId = Object.fromEntries(Object.values(STAFF).map((e) => [e.id, { ...e, businessProfileId: BIZ, status: 'ACTIVE' }]));

function app() {
    const created = [];
    const business = { id: BIZ, userId: OWNER, createdAt: new Date('2026-01-01') };
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where = {} } = {}) => ((where.id === undefined || where.id === BIZ) && (where.userId === undefined || where.userId === OWNER) ? business : null)),
            findUnique: jest.fn(async ({ where = {} } = {}) => (where.id === BIZ ? business : null)),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where = {} } = {}) => {
                const e = STAFF[where.userId];
                return e ? { id: e.id, businessProfileId: BIZ, businessProfile: { id: BIZ } } : null;
            }),
            findUnique: jest.fn(async ({ where = {} } = {}) => {
                if (where.businessProfileId_userId) {
                    const e = STAFF[where.businessProfileId_userId.userId];
                    return e ? { permissions: e.permissions, status: 'ACTIVE', role: 'STAFF' } : null;
                }
                return byId[where.id] || null;
            }),
        },
        // Filing holds the person's schedule and looks for days already asked for.
        $queryRawUnsafe: jest.fn(async () => [{ locked: 1 }]),
        $transaction: jest.fn(async (work) => work(prisma)),
        timeOffRequest: { findFirst: jest.fn(async () => null), create: jest.fn(async ({ data }) => { created.push(data); return { id: `to-${created.length}`, ...data }; }) },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return { a, created };
}

const token = (id) => `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const file = (a, id, body) => request(a).post('/api/business-os/time-off').set('Authorization', token(id))
    // VACATION, a kind the database has: an unknown one is refused by name now.
    .send({ type: 'VACATION', startDate: '2026-12-20', endDate: '2026-12-24', reason: 'Christmas', ...body });

describe('POST /api/business-os/time-off', () => {
    test('a member of staff cannot file leave for a colleague', async () => {
        const { a, created } = app();
        const res = await file(a, AMA, { employeeId: 'emp-kofi' });
        expect(res.status).toBe(403);
        expect(created).toEqual([]);
    });

    test('a member of staff files for themselves, named or not', async () => {
        const { a, created } = app();
        expect((await file(a, AMA, {})).status).toBe(201);
        expect((await file(a, AMA, { employeeId: 'emp-ama' })).status).toBe(201);
        expect(created.map((c) => [c.employeeId, c.userId])).toEqual([['emp-ama', AMA], ['emp-ama', AMA]]);
    });

    test('someone who decides time off may file for a colleague', async () => {
        const { a, created } = app();
        expect((await file(a, MANAGER, { employeeId: 'emp-kofi' })).status).toBe(201);
        expect(created.map((c) => c.employeeId)).toEqual(['emp-kofi']);
    });

    test('the owner may file for a member of staff', async () => {
        const { a, created } = app();
        expect((await file(a, OWNER, { employeeId: 'emp-kofi' })).status).toBe(201);
        expect(created.map((c) => c.employeeId)).toEqual(['emp-kofi']);
    });

    test('the owner, naming no one, is told it is for staff', async () => {
        const { a, created } = app();
        const res = await file(a, OWNER, {});
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('TIME_OFF_NOT_STAFF');
        expect(created).toEqual([]);
    });

    test('someone with no business here files nothing', async () => {
        const { a, created } = app();
        expect((await file(a, NOBODY, { employeeId: 'emp-kofi' })).status).toBe(403);
        expect(created).toEqual([]);
    });
});
