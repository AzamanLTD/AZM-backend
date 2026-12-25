// =============================================================================
// Putting a driver on a trip (TransitOpsService.assignDriver), without a
// database. The store below keeps rows, and its row locks work as PostgreSQL's
// do: a second transaction waits at SELECT ... FOR UPDATE until the first one
// ends. The same rules on real PostgreSQL: transit-assign-driver.pg.test.js.
// =============================================================================
'use strict';

const { TransitOpsService } = require('../services/businessOS/transitOpsService');

const at = (h) => new Date(Date.UTC(2027, 0, 5, h));
const LIVE = ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY'];

function store({ employee = {}, trips = {}, assignments = [] } = {}) {
    const rows = {
        employees: [
            { id: 'ama', businessProfileId: 'biz', userId: 11, role: 'DRIVER', status: 'ACTIVE', ...employee },
            { id: 'kofi', businessProfileId: 'biz', userId: 12, role: 'MANAGER', status: 'ACTIVE' },
            { id: 'stranger', businessProfileId: 'other', userId: 13, role: 'DRIVER', status: 'ACTIVE' },
        ],
        trips: [
            { id: 't1', vehicleId: 'v1', departureAt: at(8), arrivalAt: at(12) },
            { id: 't2', vehicleId: 'v2', departureAt: at(10), arrivalAt: at(14) },
            { id: 'later', vehicleId: 'v1', departureAt: at(12), arrivalAt: at(16) },
            { id: 'open-ended', vehicleId: 'v1', departureAt: at(8), arrivalAt: null },
        ].map((t) => ({ businessProfileId: 'biz', status: 'SCHEDULED', ...t, ...trips[t.id] })),
        vehicles: [{ id: 'v1', businessProfileId: 'biz' }, { id: 'v2', businessProfileId: 'biz' }, { id: 'vx', businessProfileId: 'other' }],
        assignments: [...assignments],
    };
    const locks = [];
    const tails = new Map();
    const pause = () => new Promise((r) => { setImmediate(r); });
    const byId = (list) => async ({ where }) => {
        await pause();
        const row = list.find((r) => r.id === where.id && (!where.businessProfileId || r.businessProfileId === where.businessProfileId));
        return row ? { ...row } : null;
    };
    const db = {
        rows,
        locks,
        beforeLock: null,
        $transaction: async (fn) => {
            const held = [];
            const tx = {
                $queryRawUnsafe: async (sql, id, businessProfileId) => {
                    expect(sql).toMatch(/"businessProfileId" = \$2 FOR UPDATE$/);
                    expect(businessProfileId).toBe('biz');
                    const key = `${/FROM "(\w+)"/.exec(sql)[1]}:${id}`;
                    if (db.beforeLock) await db.beforeLock(key);
                    const before = tails.get(key) || Promise.resolve();
                    let release;
                    tails.set(key, before.then(() => new Promise((r) => { release = r; })));
                    await before;
                    await pause();
                    held.push(() => release());
                    locks.push(key);
                    return [{ id }];
                },
                businessEmployee: { findUnique: byId(rows.employees) },
                transitTrip: { findFirst: byId(rows.trips) },
                transitVehicle: { findFirst: byId(rows.vehicles) },
                driverAssignment: {
                    findFirst: async ({ where }) => {
                        await pause();
                        return rows.assignments.find((a) => {
                            if (a.employeeId !== where.employeeId || !where.status.in.includes(a.status)) return false;
                            if (where.tripId) return a.tripId === where.tripId;
                            const t = rows.trips.find((x) => x.id === a.tripId);
                            const w = where.trip.is;
                            return Boolean(t && t.arrivalAt) && !w.status.notIn.includes(t.status)
                                && t.departureAt < w.departureAt.lt && t.arrivalAt > w.arrivalAt.gt;
                        }) || null;
                    },
                    create: async ({ data }) => {
                        await pause();
                        const row = { id: `a${rows.assignments.length + 1}`, status: 'ASSIGNED', ...data };
                        rows.assignments.push(row);
                        return row;
                    },
                },
            };
            try { return await fn(tx); } finally { held.reverse().forEach((r) => r()); }
        },
    };
    return db;
}

const assign = (db, over = {}) => new TransitOpsService(db).assignDriver({
    businessProfileId: 'biz', employeeId: 'ama', tripId: 't1', vehicleId: 'v1', assignmentDate: '2027-01-05', role: 'DRIVER', ...over,
});
const live = (db) => db.rows.assignments.filter((a) => LIVE.includes(a.status));

describe('who and what can be assigned', () => {
    test('the trip is locked, then the employee, and the answer is the one the portal confirms', async () => {
        const db = store();
        await expect(assign(db)).resolves.toMatchObject({
            employeeId: 'ama', tripId: 't1', vehicleId: 'v1', role: 'DRIVER', status: 'ASSIGNED', userId: 11,
        });
        expect(db.locks).toEqual(['TransitTrip:t1', 'BusinessEmployee:ama']);
    });

    test.each(['SUSPENDED', 'TERMINATED', 'ON_LEAVE'])('a %s employee is refused', async (status) => {
        const db = store({ employee: { status } });
        await expect(assign(db)).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_NOT_ACTIVE' });
        expect(live(db)).toHaveLength(0);
    });

    test('only a driver or a manager', async () => {
        await expect(assign(store({ employee: { role: 'CASHIER' } }))).rejects.toThrow('Only drivers or managers can be assigned to trips.');
        await expect(assign(store(), { employeeId: 'kofi' })).resolves.toMatchObject({ employeeId: 'kofi' });
    });

    test('another business\'s employee, trip or vehicle is refused', async () => {
        await expect(assign(store(), { employeeId: 'stranger' })).rejects.toThrow('Employee not found.'); // the same as one that does not exist
        await expect(assign(store({ trips: { t1: { businessProfileId: 'other' } } }))).rejects.toThrow('Trip not found for this business.');
        await expect(assign(store(), { vehicleId: 'vx' })).rejects.toThrow('Vehicle not found for this business.');
    });

    test('a vehicle that does not make the trip is refused', async () => {
        const db = store();
        await expect(assign(db, { vehicleId: 'v2' })).rejects.toMatchObject({ statusCode: 409, code: 'VEHICLE_NOT_ON_TRIP' });
        expect(live(db)).toHaveLength(0);
    });

    test('a trip without a vehicle in the request, and a day without a trip, still work', async () => {
        await expect(assign(store(), { vehicleId: undefined })).resolves.toMatchObject({ tripId: 't1' });
        const db = store();
        await expect(assign(db, { tripId: undefined, vehicleId: 'v2' })).resolves.toMatchObject({ vehicleId: 'v2' });
        expect(db.locks).toEqual(['BusinessEmployee:ama']);
    });

    test.each(['CANCELLED', 'ARRIVED', 'COMPLETED'])('a %s trip is refused', async (status) => {
        await expect(assign(store({ trips: { t1: { status } } }))).rejects.toMatchObject({ statusCode: 409, code: 'TRIP_CLOSED' });
    });
});

describe('twice on a trip, and overlapping trips', () => {
    test.each(LIVE)('a second assignment to the same trip is refused while the first is %s, arrival time or not', async (status) => {
        for (const tripId of ['t1', 'open-ended']) {
            const db = store({ assignments: [{ id: 'a0', employeeId: 'ama', tripId, status }] });
            await expect(assign(db, { tripId })).rejects.toMatchObject({ statusCode: 409, code: 'DRIVER_ALREADY_ASSIGNED' });
        }
    });

    test('a cancelled assignment does not stand in the way, and a second driver may join', async () => {
        const db = store({ assignments: [{ id: 'a0', employeeId: 'ama', tripId: 't1', status: 'CANCELLED' }] });
        await assign(db);
        await assign(db, { employeeId: 'kofi' });
        expect(live(db)).toHaveLength(2);
    });

    test('overlap is refused; leaving as the other arrives is not', async () => {
        const db = store();
        await assign(db);
        await expect(assign(db, { tripId: 't2', vehicleId: 'v2' })).rejects.toMatchObject({ statusCode: 409, code: 'DRIVER_TRIP_CONFLICT' });
        await expect(assign(db, { tripId: 'later' })).resolves.toMatchObject({ tripId: 'later' });
    });
});

describe('at the same time', () => {
    const settle = async (calls) => {
        const out = await Promise.allSettled(calls);
        return { made: out.filter((r) => r.status === 'fulfilled'), refused: out.filter((r) => r.status === 'rejected').map((r) => r.reason.code) };
    };

    test('the same request sent twice makes one assignment', async () => {
        const db = store();
        const { made, refused } = await settle([assign(db), assign(db)]);
        expect(made).toHaveLength(1);
        expect(refused).toEqual(['DRIVER_ALREADY_ASSIGNED']);
        expect(live(db)).toHaveLength(1);
    });

    test('two overlapping trips for one person make one assignment', async () => {
        const db = store();
        const { made, refused } = await settle([assign(db), assign(db, { tripId: 't2', vehicleId: 'v2' })]);
        expect(made).toHaveLength(1);
        expect(refused).toEqual(['DRIVER_TRIP_CONFLICT']);
        expect(live(db)).toHaveLength(1);
    });

    test('a trip cancelled, or a person suspended, before the locks are taken is seen', async () => {
        const a = store();
        a.beforeLock = async (key) => { if (key === 'TransitTrip:t1') a.rows.trips[0].status = 'CANCELLED'; };
        await expect(assign(a)).rejects.toMatchObject({ code: 'TRIP_CLOSED' });
        const b = store();
        b.beforeLock = async (key) => { if (key === 'BusinessEmployee:ama') b.rows.employees[0].status = 'SUSPENDED'; };
        await expect(assign(b)).rejects.toMatchObject({ code: 'EMPLOYEE_NOT_ACTIVE' });
    });
});
