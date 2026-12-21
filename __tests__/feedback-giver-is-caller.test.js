// =============================================================================
// Staff feedback is given in the caller's own name.
//
// POST /api/business-os/feedback took the giver from req.body.fromEmployeeId,
// so anyone holding feedback.give could file feedback (and move a
// colleague's rating) as another member of staff. The giver is now the
// caller's own active staff record in the business; a body naming someone
// else is refused, and a caller with no staff record there (the owner, an
// admin looking in) cannot give staff feedback, since the giver must be a
// member of staff.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 400;
const AMA = 401;     // staff, gives feedback
const KOFI = 402;    // staff, the one Ama would impersonate
const ESI = 403;     // staff, receives feedback
const BIZ = 'biz-feedback';
const STAFF = {
    [AMA]: { id: 'emp-ama', userId: AMA, businessProfileId: BIZ, status: 'ACTIVE', permissions: ['feedback.give'] },
    [KOFI]: { id: 'emp-kofi', userId: KOFI, businessProfileId: BIZ, status: 'ACTIVE', permissions: ['feedback.give'] },
    [ESI]: { id: 'emp-esi', userId: ESI, businessProfileId: BIZ, status: 'ACTIVE', permissions: [] },
};
const byId = Object.fromEntries(Object.values(STAFF).map((e) => [e.id, e]));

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
                if (!e || (where.businessProfileId && where.businessProfileId !== BIZ)) return null;
                return { id: e.id, businessProfileId: BIZ, businessProfile: { id: BIZ } };
            }),
            findUnique: jest.fn(async ({ where = {} } = {}) => {
                if (where.businessProfileId_userId) {
                    const e = STAFF[where.businessProfileId_userId.userId];
                    return e ? { permissions: e.permissions, status: e.status, role: 'STAFF' } : null;
                }
                return byId[where.id] ? { ...byId[where.id] } : null;
            }),
            updateMany: jest.fn(async () => ({ count: 1 })),
        },
        employeeFeedback: {
            create: jest.fn(async ({ data }) => { created.push(data); return { id: 'fb-1', ...data }; }),
            findMany: jest.fn(async () => created.map((c) => ({ rating: c.rating }))),
        },
    };
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return { a, created };
}

const token = (id) => `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const give = (a, id, body) => request(a).post('/api/business-os/feedback').set('Authorization', token(id)).send({ toEmployeeId: 'emp-esi', rating: 2, ...body });

describe('POST /api/business-os/feedback', () => {
    test('naming a colleague as the giver is refused, and nothing is filed', async () => {
        const { a, created } = app();
        const res = await give(a, AMA, { fromEmployeeId: 'emp-kofi' });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FEEDBACK_GIVER_NOT_YOU');
        expect(created).toEqual([]);
    });

    test('feedback is filed as the caller', async () => {
        const { a, created } = app();
        expect((await give(a, AMA, {})).status).toBe(201);
        expect((await give(a, AMA, { fromEmployeeId: 'emp-ama' })).status).toBe(201);
        expect(created.map((c) => [c.giverEmployeeId, c.givenByUserId])).toEqual([['emp-ama', AMA], ['emp-ama', AMA]]);
    });

    test('the owner, with no staff record, cannot file staff feedback as anyone', async () => {
        const { a, created } = app();
        const res = await give(a, OWNER, { fromEmployeeId: 'emp-kofi' });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FEEDBACK_GIVER_NOT_STAFF');
        expect(created).toEqual([]);
    });
});
