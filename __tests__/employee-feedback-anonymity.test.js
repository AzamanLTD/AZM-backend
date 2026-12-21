// Staff feedback given anonymously never names its giver, and neither does
// older feedback whose choice was dropped before it could be stored.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { EmployeeService } = require('../services/businessOS/employeeService');

const [OWNER, AMA, ESI, KOFI] = [400, 7401, 7402, 7403];
const BIZ = 'biz-anon';
const RIGHTS = ['feedback.give', 'feedback.view'];
const person = (id, userId, username) => ({
    id, userId, businessProfileId: BIZ, status: 'ACTIVE', role: 'STAFF', permissions: RIGHTS,
    accruedWages: 0, withdrawnEarly: 0, businessProfile: { id: BIZ }, user: { id: userId, username },
});
const STAFF = [person('emp-ama', AMA, 'ama.giver'), person('emp-esi', ESI, 'esi'), person('emp-kofi', KOFI, 'kofi')];
const row = (id, isAnonymous) => ({
    id, businessProfileId: BIZ, giverEmployeeId: 'emp-ama', receiverEmployeeId: 'emp-esi', givenByUserId: AMA, receivedByUserId: ESI,
    rating: 4, tags: ['RELIABLE'], comment: `about ${id}`, isAnonymous,
});
const matches = (r, where = {}) => Object.entries(where).every(([k, v]) => v === undefined || (v && typeof v === 'object') || r[k] === v);
const staffById = (id) => STAFF.find((e) => e.id === id);

function setup() {
    const rows = [row('named', false), row('hidden', true), row('older', null)];
    const business = { id: BIZ, userId: OWNER, createdAt: new Date('2026-01-01') };
    const oneBusiness = jest.fn(async ({ where } = {}) => (matches(business, where) ? business : null));
    const oneEmployee = async ({ where = {} } = {}) => {
        const w = where.businessProfileId_userId || where;
        return STAFF.find((e) => matches(e, w)) || null;
    };
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false })) },
        businessProfile: { findFirst: oneBusiness, findUnique: oneBusiness },
        businessEmployee: {
            findFirst: jest.fn(oneEmployee), findUnique: jest.fn(oneEmployee),
            findMany: jest.fn(async () => STAFF.map((e) => ({ id: e.id, role: e.role, rating: 4, ratingCount: 1, user: { username: e.user.username } }))),
            updateMany: jest.fn(async () => ({ count: 1 })),
        },
        shift: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
        employeeFeedback: {
            create: jest.fn(async ({ data }) => { const made = { id: 'new', ...data }; rows.push(made); return made; }),
            count: jest.fn(async () => rows.length),
            findMany: jest.fn(async ({ where, include = {} } = {}) => rows.filter((r) => matches(r, where)).map((r) => ({
                ...r,
                ...(include.giverEmployee ? { giverEmployee: staffById(r.giverEmployeeId) } : {}),
                ...(include.receiverEmployee ? { receiverEmployee: staffById(r.receiverEmployeeId) } : {}),
            }))),
        },
    };
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/business-os', require('../routes/businessOSRoutes'));
    const as = (id, method, path, body) => {
        const r = request(app)[method](`/api/business-os${path}`)
            .set('Authorization', `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        return body ? r.send(body) : r;
    };
    return { prisma, rows, as };
}

/** Nothing in the row can lead back to Ama. */
const expectNoGiver = (f) => {
    expect(f.giverEmployee).toBeNull();
    expect(JSON.stringify(f)).not.toMatch(/emp-ama|ama\.giver|7401|giverEmployeeId|givenBy/);
};
const expectGiverKept = (feedback) => {
    const [named, hidden, older] = ['named', 'hidden', 'older'].map((id) => feedback.find((f) => f.id === id));
    expect(named).toMatchObject({ isAnonymous: false, giverEmployee: { user: { username: 'ama.giver' } } });
    expect(hidden).toMatchObject({ isAnonymous: true, rating: 4, tags: ['RELIABLE'], comment: 'about hidden' });
    expect(older).toMatchObject({ isAnonymous: null, rating: 4, comment: 'about older' });
    expectNoGiver(hidden);
    expectNoGiver(older);
};

test.each([
    ['the person it is about', ESI, '/employees/my-feedback'],
    ['a colleague', KOFI, '/feedback/for/emp-esi'],
    ['the owner', OWNER, '/feedback/for/emp-esi'],
    ['the giver', AMA, '/feedback/for/emp-esi'],
])('feedback read by %s names only a giver who chose to be named', async (_who, id, path) => {
    const res = await setup().as(id, 'get', path);
    expect(res.status).toBe(200);
    expect(res.body.feedback).toHaveLength(3);
    expectGiverKept(res.body.feedback);
});

test('the worker dashboard keeps the same promise', async () => {
    const dash = await new EmployeeService(setup().prisma).getWorkerDashboard(ESI);
    expect(dash.recentFeedback).toHaveLength(3);
    expectGiverKept(dash.recentFeedback);
});

describe('GET /feedback/by/:employeeId', () => {
    const ids = async (viewer) => (await setup().as(viewer, 'get', '/feedback/by/emp-ama')).body.feedback.map((f) => f.id);
    test.each([['a colleague', KOFI], ['the person it is about', ESI], ['the owner', OWNER]])('%s sees only what was given by name', async (_who, id) => {
        expect(await ids(id)).toEqual(['named']);
    });
    test('the giver sees all they gave', async () => {
        expect(await ids(AMA)).toEqual(['named', 'hidden', 'older']);
    });
});

describe('POST /feedback', () => {
    const give = (s, extra) => s.as(AMA, 'post', '/feedback', { toEmployeeId: 'emp-esi', rating: 5, comment: 'Calm', ...extra });
    test('an anonymous choice is stored, and the answer does not name the giver', async () => {
        const s = setup();
        const res = await give(s, { isAnonymous: true });
        expect(res.status).toBe(201);
        expect(s.rows.at(-1)).toMatchObject({ isAnonymous: true, giverEmployeeId: 'emp-ama' });
        expect(res.body.feedback).toMatchObject({ id: 'new', isAnonymous: true });
        expectNoGiver(res.body.feedback);
    });
    test.each([[{}], [{ isAnonymous: false }]])('%j is given by name', async (extra) => {
        const s = setup();
        const res = await give(s, extra);
        expect(res.body.feedback).toMatchObject({ isAnonymous: false, giverEmployeeId: 'emp-ama' });
        expect(s.rows.at(-1).isAnonymous).toBe(false);
    });
    test.each(['true', 1, null])('an unclear choice (%j) is refused and nothing is filed', async (isAnonymous) => {
        const s = setup();
        const res = await give(s, { isAnonymous });
        expect(res.status).toBe(400);
        expect(s.prisma.employeeFeedback.create).not.toHaveBeenCalled();
    });
});
