// GET /transit/drivers/my-schedule: a driver reads only their own assignments,
// at workplaces where they are ACTIVE, and only at the one the request names.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { TransitOpsService } = require('../services/businessOS/transitOpsService');

const NOW = new Date('2026-12-22T10:00:00Z');
const DRIVER = 45;
const at = (iso) => new Date(iso);

const JOBS = [
    { id: 'emp-a', userId: DRIVER, businessProfileId: 'work-a', status: 'ACTIVE' },
    { id: 'emp-b', userId: DRIVER, businessProfileId: 'work-b', status: 'ACTIVE' },
    { id: 'emp-old', userId: DRIVER, businessProfileId: 'work-old', status: 'TERMINATED' },
    { id: 'emp-leave', userId: DRIVER, businessProfileId: 'work-leave', status: 'SUSPENDED' },
    { id: 'emp-c', userId: 46, businessProfileId: 'work-c', status: 'ACTIVE' },
];
const trip = (over = {}) => ({
    id: 'trip', businessProfileId: 'work-a', routeName: 'Accra to Kumasi', origin: 'Accra', destination: 'Kumasi',
    departureAt: at('2026-12-23T07:00:00Z'), arrivalAt: at('2026-12-23T12:00:00Z'), status: 'SCHEDULED',
    fareGhs: '120.00', metadata: { statusLog: [] }, ...over,
});
const vehicle = (over = {}) => ({ id: 'bus', businessProfileId: 'work-a', licensePlate: 'GT 100-26', driverPhone: '+233200000000', ...over });
const assignment = (id, over = {}) => {
    const row = {
        id, userId: DRIVER, employeeId: 'emp-a', businessProfileId: 'work-a', status: 'ASSIGNED', role: 'DRIVER',
        assignmentDate: at('2026-12-23T00:00:00Z'), trip: trip(), vehicle: vehicle(), shiftLabel: 'Early', ...over,
    };
    return { ...row, tripId: row.trip ? row.trip.id : null, vehicleId: row.vehicle ? row.vehicle.id : null };
};

// The part of Prisma's filter language the service uses, evaluated for real.
const matches = (row, where) => Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w) => matches(row, w));
    const have = row[key];
    if (want === null || typeof want !== 'object') return have === want;
    return Object.entries(want).every(([op, v]) => {
        if (op === 'is') return Boolean(have) && matches(have, v);
        if (op === 'in') return v.includes(have);
        if (op === 'notIn') return !v.includes(have);
        if (op === 'gte') return have !== null && have >= v;
        if (op === 'lte') return have !== null && have <= v;
        throw new Error(`filter ${op} is not supported here`);
    });
});
const project = (row, select) => (row && select ? Object.fromEntries(Object.entries(select).map(([k, v]) => (
    [k, v === true ? row[k] : project(row[k], v.select)]))) : row);
const table = (rows) => ({
    findMany: jest.fn(async ({ where = {}, select } = {}) => rows.filter((r) => matches(r, where)).map((r) => project(r, select))),
    findFirst: jest.fn(async ({ where = {}, select } = {}) => project(rows.find((r) => matches(r, where)) || null, select)),
});
const fakePrisma = (rows) => ({
    businessEmployee: table(JOBS),
    driverAssignment: table(rows),
    businessProfile: { ...table([]), findUnique: jest.fn(async () => null) },
    user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false })) },
});

const ids = (rows) => rows.map((r) => r.id);
const work = (rows, businessProfileId = null) => (
    new TransitOpsService(fakePrisma(rows)).getDriverSchedule(DRIVER, { view: 'work' }, { businessProfileId, now: NOW }));

const AT_B = { employeeId: 'emp-b', businessProfileId: 'work-b', trip: trip({ businessProfileId: 'work-b' }), vehicle: null };
const SCOPE_ROWS = [
    assignment('at-a'),
    assignment('at-b', AT_B),
    assignment('ended-job', { employeeId: 'emp-old', businessProfileId: 'work-old', trip: null }),
    assignment('suspended-job', { employeeId: 'emp-leave', businessProfileId: 'work-leave', trip: null }),
    assignment('someone-else', { userId: 46, employeeId: 'emp-c', businessProfileId: 'work-c', trip: null }),
    // Corrupted: one of person, employee and workplace does not agree.
    assignment('wrong-user', { userId: 46, trip: null }),
    assignment('wrong-employee', { employeeId: 'emp-c', trip: null }),
    assignment('own-other-job', { employeeId: 'emp-b', trip: null }),
    assignment('wrong-business', { businessProfileId: 'work-c', trip: null }),
];

describe.each(['', '?view=work'])('the route, query "%s"', (query) => {
    const get = (header) => {
        const app = express();
        const prisma = fakePrisma(SCOPE_ROWS);
        app.set('prisma', prisma);
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
        const req = request(app).get(`/api/business-os/transit/drivers/my-schedule${query}`)
            .set('Authorization', `Bearer ${jwt.sign({ id: DRIVER, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        if (header !== undefined) req.set('x-azaman-business', header);
        return req.then((res) => ({ res, prisma }));
    };
    beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());

    test('with no header: every active workplace, no ended job and no corrupted row', async () => {
        const { res } = await get();
        expect(res.status).toBe(200);
        expect(ids(res.body.schedule)).toEqual(['at-a', 'at-b']);
    });
    test.each([['work-a', ['at-a']], ['work-b', ['at-b']]])('named %s: that workplace only', async (header, want) => {
        const { res } = await get(header);
        expect(res.status).toBe(200);
        expect(ids(res.body.schedule)).toEqual(want);
    });
    test.each(['work-c', 'work-old', 'work-leave', 'no-such-business'])('%s, where the caller is not active: refused', async (header) => {
        const { res, prisma } = await get(header);
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ success: false, code: 'NOT_ACTIVE_EMPLOYEE' });
        expect(prisma.driverAssignment.findMany).not.toHaveBeenCalled();
    });
    test.each([['blank', ''], ['spaces', '   '], ['too long', 'x'.repeat(65)], ['two values', 'work-a, work-b'], ['punctuation', "work-a'"]])('a %s header is refused, not ignored', async (_name, header) => {
        const { res, prisma } = await get(header);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'INVALID_BUSINESS' });
        expect(prisma.driverAssignment.findMany).not.toHaveBeenCalled();
    });
});

describe('the full answer', () => {
    const full = (rows, query = {}) => new TransitOpsService(fakePrisma(rows)).getDriverSchedule(DRIVER, query);
    test('keeps its shape, history and date range', async () => {
        const rows = [assignment('now'), assignment('past', { status: 'COMPLETED', assignmentDate: at('2026-11-01T00:00:00Z') })];
        const all = await full(rows);
        expect(ids(all)).toEqual(['now', 'past']);
        expect(all[0]).toEqual(rows[0]);
        expect(ids(await full(rows, { startDate: '2026-12-01', endDate: '2026-12-31' }))).toEqual(['now']);
    });
    test('hides a trip and a vehicle of another business', async () => {
        const [row] = await full([assignment('x', { trip: trip({ businessProfileId: 'work-c' }), vehicle: vehicle({ businessProfileId: 'work-c' }) })]);
        expect(row).toMatchObject({ id: 'x', trip: null, vehicle: null });
    });
    test('nobody signed in reads nothing', async () => {
        const prisma = fakePrisma([assignment('x')]);
        await expect(new TransitOpsService(prisma).getDriverSchedule(undefined)).rejects.toMatchObject({ statusCode: 401 });
        expect(prisma.driverAssignment.findMany).not.toHaveBeenCalled();
    });
});

describe('view=work', () => {
    test('answers exactly the agreed fields', async () => {
        expect(await work([assignment('x')], 'work-a')).toEqual([{
            id: 'x', businessProfileId: 'work-a', status: 'ASSIGNED', role: 'DRIVER', assignmentDate: at('2026-12-23T00:00:00Z'),
            trip: {
                id: 'trip', routeName: 'Accra to Kumasi', origin: 'Accra', destination: 'Kumasi',
                departureAt: at('2026-12-23T07:00:00Z'), arrivalAt: at('2026-12-23T12:00:00Z'), status: 'SCHEDULED',
            },
            vehicle: { licensePlate: 'GT 100-26' },
        }]);
    });
    test('trip and vehicle are null when absent, and an unknown plate is null', async () => {
        expect(await work([assignment('x', { trip: null, vehicle: null })])).toEqual([expect.objectContaining({ trip: null, vehicle: null })]);
        expect((await work([assignment('x', { vehicle: vehicle({ licensePlate: null }) })]))[0].vehicle).toEqual({ licensePlate: null });
    });
    test('another business\'s trip drops the row; its vehicle is null', async () => {
        expect(await work([assignment('x', { trip: trip({ businessProfileId: 'work-b' }) })])).toEqual([]);
        expect((await work([assignment('x', { vehicle: vehicle({ businessProfileId: 'work-b' }) })]))[0].vehicle).toBeNull();
    });

    const PAST = { departureAt: at('2026-12-19T07:00:00Z'), arrivalAt: at('2026-12-19T12:00:00Z') };
    test.each([
        ['a cancelled trip', { trip: trip({ status: 'CANCELLED' }) }, false],
        ['an arrived trip', { trip: trip({ status: 'ARRIVED' }) }, false],
        ['a completed trip', { trip: trip({ status: 'COMPLETED' }) }, false],
        ['an ended trip while still on duty', { status: 'ON_DUTY', trip: trip({ status: 'ARRIVED' }) }, false],
        ['a boarding trip', { trip: trip({ status: 'BOARDING' }) }, true],
        ['a trip on the road since days ago', { trip: trip({ ...PAST, status: 'DEPARTED' }) }, true],
        ['a trip two hours late with no tap', { trip: trip({ departureAt: at('2026-12-22T08:00:00Z'), arrivalAt: null }) }, true],
        ['a trip whose arrival is still ahead', { trip: trip({ ...PAST, arrivalAt: at('2026-12-22T18:00:00Z') }) }, true],
        ['an old trip nobody tapped', { trip: trip(PAST) }, false],
        ['an old trip the driver is on duty for', { status: 'ON_DUTY', trip: trip(PAST) }, true],
        ['a finished assignment', { status: 'COMPLETED' }, false],
        ['a cancelled assignment', { status: 'CANCELLED' }, false],
        ['a trip moved later than its assignment date', { assignmentDate: at('2026-12-10T00:00:00Z') }, true],
        ['a trip moved to the past of its assignment date', { trip: trip(PAST) }, false],
        ['today, no trip', { trip: null, assignmentDate: at('2026-12-22T00:00:00Z') }, true],
        ['yesterday, no trip', { trip: null, assignmentDate: at('2026-12-21T23:59:59Z') }, false],
        ['yesterday, no trip, still on duty', { trip: null, status: 'ON_DUTY', assignmentDate: at('2026-12-21T00:00:00Z') }, true],
    ])('%s', async (_name, over, shown) => {
        expect(ids(await work([assignment('x', over)]))).toEqual(shown ? ['x'] : []);
    });

    test('orders by the real start, not the first planned date', async () => {
        const rows = [
            assignment('moved-later', { assignmentDate: at('2026-12-20T00:00:00Z'), trip: trip({ departureAt: at('2026-12-28T07:00:00Z') }) }),
            assignment('no-trip', { trip: null, assignmentDate: at('2026-12-24T00:00:00Z') }),
            assignment('next', { assignmentDate: at('2026-12-23T00:00:00Z') }),
        ];
        expect(ids(await work(rows))).toEqual(['next', 'no-trip', 'moved-later']);
    });
});
