// A worker with two jobs reads and files only at the workplace their request
// names (x-azaman-business), always as the signed-in person.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { EmployeeService } = require('../services/businessOS/employeeService');
const { getBusinessRequestContext } = require('../src/lib/businessRequestContext');

const WORKER = 45;
const OTHER = 46;
const job = (id, userId, businessProfileId, accruedWages) => ({
    id, userId, businessProfileId, accruedWages, withdrawnEarly: 0, status: 'ACTIVE', pinCode: 'hash',
});
const JOBS = [
    job('emp-a', WORKER, 'work-a', 100),
    job('emp-b', WORKER, 'work-b', 200),
    job('emp-c', OTHER, 'work-c', 900),
];
const rowsFor = (extra) => JOBS.map((e) => ({ id: `row-${e.id}`, businessProfileId: e.businessProfileId, ...extra(e) }));
const TABLES = {
    businessEmployee: JOBS,
    payrollRecord: rowsFor((e) => ({ employeeId: e.id, userId: e.userId })),
    employeeFeedback: rowsFor((e) => ({ receiverEmployeeId: e.id })),
    timeOffRequest: rowsFor((e) => ({ employeeId: e.id })),
    businessLedgerEntry: rowsFor((e) => ({ sourceType: 'EWA', sourceId: e.id })),
    shift: rowsFor((e) => ({ userId: e.userId })),
};
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
    if (k === 'NOT') return !matches(row, v);
    return v === undefined || (v && v.in ? v.in.includes(row[k]) : row[k] === v);
});

function setup({ owns = null } = {}) {
    const created = [];
    const prisma = Object.fromEntries(Object.entries(TABLES).map(([name, rows]) => {
        const first = async ({ where } = {}) => rows.find((r) => matches(r, where)) || null;
        return [name, {
            findMany: jest.fn(async ({ where } = {}) => rows.filter((r) => matches(r, where))),
            findFirst: jest.fn(first),
            findUnique: jest.fn(first),
        }];
    }));
    prisma.timeOffRequest.create = jest.fn(async ({ data }) => { created.push(data); return { id: 'new', ...data }; });
    // Filing holds the person's schedule and looks for days already asked for.
    prisma.timeOffRequest.findFirst = jest.fn(async () => null);
    prisma.$queryRawUnsafe = jest.fn(async () => [{ locked: 1 }]);
    prisma.$transaction = jest.fn(async (work) => work(prisma));
    prisma.user = { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false })) };
    const owned = owns ? { id: owns, userId: WORKER, createdAt: new Date('2026-01-01') } : null;
    prisma.businessProfile = {
        findFirst: jest.fn(async ({ where } = {}) => (owned && matches(owned, where) ? owned : null)),
        findUnique: jest.fn(async ({ where } = {}) => (owned && matches(owned, where) ? owned : null)),
    };
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/business-os', require('../routes/businessOSRoutes'));
    const send = (method, path, business, body) => {
        const r = request(app)[method](`/api/business-os${path}`)
            .set('Authorization', `Bearer ${jwt.sign({ id: WORKER, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        if (business) r.set('x-azaman-business', business);
        return body ? r.send(body) : r;
    };
    return { send, created };
}

afterEach(() => jest.restoreAllMocks());

const LISTS = [
    ['/employees/my-payroll', 'records', ['row-emp-a']],
    ['/employees/my-feedback', 'feedback', ['row-emp-a']],
    ['/employees/my-earnings', 'ewaHistory', ['row-emp-a']],
    ['/employees/my-shifts', 'shifts', ['row-emp-a', 'row-emp-b']],
    ['/shifts/my-schedule', 'shifts', ['row-emp-a', 'row-emp-b']],
    ['/time-off/my-requests', 'requests', ['row-emp-a', 'row-emp-b']],
];

describe.each(LISTS)('GET %s', (path, key, unnamed) => {
    const read = async (business) => {
        const res = await setup().send('get', path, business);
        expect(res.status).toBe(200);
        return res.body[key].map((r) => r.id);
    };
    test('answers for the named workplace only', async () => {
        expect(await read('work-a')).toEqual(['row-emp-a']);
        expect(await read('work-b')).toEqual(['row-emp-b']);
    });
    test('a workplace the caller does not belong to answers nothing', async () => {
        expect(await read('work-c')).toEqual([]);
    });
    test('with no workplace named the answer is as before', async () => {
        expect(await read()).toEqual(unnamed);
    });
});

test('the header wins over a workplace in the my-schedule query', async () => {
    const res = await setup().send('get', '/shifts/my-schedule?businessProfileId=work-a', 'work-b');
    expect(res.body.shifts.map((s) => s.id)).toEqual(['row-emp-b']);
});

test('my-earnings figures belong to the named workplace', async () => {
    const res = await setup().send('get', '/employees/my-earnings', 'work-b');
    expect(res.body).toMatchObject({ accruedWages: 200, ewaAvailable: 60, ewaEligible: { eligible: true, accruedWages: 200 } });
});

describe('POST /employees/time-off', () => {
    const leave = { type: 'SICK', startDate: '2026-12-22', endDate: '2026-12-23', employeeId: 'emp-c', userId: OTHER, businessProfileId: 'work-c' };
    test.each([['work-b', 'emp-b', 'work-b'], [undefined, 'emp-a', 'work-a']])('named %s: files for the caller at that job', async (business, employeeId, businessProfileId) => {
        const { send, created } = setup();
        expect((await send('post', '/employees/time-off', business, leave)).status).toBe(201);
        expect(created).toEqual([expect.objectContaining({ employeeId, businessProfileId, userId: WORKER })]);
    });
    test('a workplace the caller does not belong to files nothing', async () => {
        const { send, created } = setup();
        expect((await send('post', '/employees/time-off', 'work-c', leave)).status).toBe(400);
        expect(created).toEqual([]);
    });
});

describe('POST /employees/my-ewa-request', () => {
    const ask = { amount: 5, clientRequestId: 'key-1' };
    const spy = () => {
        const seen = [];
        jest.spyOn(EmployeeService.prototype, 'requestEWA').mockImplementation(async (employeeId) => {
            seen.push({ employeeId, context: getBusinessRequestContext() });
            return { success: true, employee: { id: employeeId, pinCode: 'hash' } };
        });
        return seen;
    };
    test.each([['work-b', 'emp-b', 'work-b'], [undefined, 'emp-a', 'work-a']])('named %s: a worker who also owns a business acts as an employee', async (business, employeeId, businessProfileId) => {
        const seen = spy();
        const res = await setup({ owns: 'own-shop' }).send('post', '/employees/my-ewa-request', business, ask);
        expect(res.status).toBe(200);
        expect(seen).toEqual([{ employeeId, context: expect.objectContaining({ userId: WORKER, businessProfileId, isBusinessOwner: false }) }]);
        expect(res.body.employee).toEqual({ id: employeeId });
    });
    test('a workplace the caller does not belong to never reaches the withdrawal', async () => {
        const seen = spy();
        expect((await setup().send('post', '/employees/my-ewa-request', 'work-c', ask)).status).toBe(400);
        expect(seen).toEqual([]);
    });
});
