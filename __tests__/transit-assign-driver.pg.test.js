'use strict';

// =============================================================================
// Putting a driver on a trip, on real PostgreSQL: the row locks in
// TransitOpsService.assignDriver. Runs only with TEST_DATABASE_URL; the rules
// themselves are covered without a database in transit-assign-driver.test.js.
//
//   A1. The same request sent several times at once makes one assignment, also
//       on a trip without an arrival time.
//   A2. Overlapping trips assigned to one person at once: one is made.
//   A3. An assignment waits for a cancellation under way, then is refused.
//   A4. An assignment waits for a suspension under way, then is refused.
//   A5. Two people put on one trip at once are both on it.
// =============================================================================

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('assigning a driver (PostgreSQL)', () => {
    let db;
    let svc;
    let seq = 0;
    const stamp = String(Date.now()).slice(-7);

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        const { TransitOpsService } = require('../services/businessOS/transitOpsService');
        svc = new TransitOpsService(db);
    });
    afterAll(async () => { if (db) await db.$disconnect(); });

    async function seed({ arrival = true } = {}) {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        const user = (k) => db.user.create({ data: { username: `ad-${k}-${tag}`, email: `ad-${k}-${tag}@t.test`, password: 'x' } });
        const [owner, u1, u2] = [await user('o'), await user('d'), await user('e')];
        const biz = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Assign ${tag}`, bizId: `BIZ-AD-${tag}`, category: 'LOGISTICS' },
        });
        const hire = (u) => db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: u.id, role: 'DRIVER' } });
        const [ama, kofi] = [await hire(u1), await hire(u2)];
        const trips = [];
        for (const h of [0, 1, 2]) {
            const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 4 } });
            const departureAt = new Date(Date.now() + (24 + h) * 3600_000);
            trips.push(await db.transitTrip.create({
                data: {
                    businessProfileId: biz.id, vehicleId: vehicle.id, routeName: `Accra - Kumasi ${tag}`,
                    origin: 'Accra', destination: 'Kumasi', departureAt,
                    arrivalAt: arrival ? new Date(departureAt.getTime() + 4 * 3600_000) : null, fareUsdc: 0, availableSeats: 4,
                },
            }));
        }
        const assign = (employee, trip) => svc.assignDriver({
            businessProfileId: biz.id, employeeId: employee.id, tripId: trip.id, vehicleId: trip.vehicleId,
            assignmentDate: trip.departureAt, role: 'DRIVER',
        });
        const count = () => db.driverAssignment.count({ where: { businessProfileId: biz.id } });
        return { biz, ama, kofi, trips, assign, count };
    }

    const codes = (out) => out.filter((r) => r.status === 'rejected').map((r) => r.reason.code);

    test.each([true, false])('A1: the same request three times at once makes one (arrival time %s)', async (arrival) => {
        const s = await seed({ arrival });
        const out = await Promise.allSettled([1, 2, 3].map(() => s.assign(s.ama, s.trips[0])));
        expect(codes(out)).toEqual(['DRIVER_ALREADY_ASSIGNED', 'DRIVER_ALREADY_ASSIGNED']);
        expect(await s.count()).toBe(1);
    });

    test('A2: three overlapping trips at once: one is made', async () => {
        const s = await seed();
        const out = await Promise.allSettled(s.trips.map((t) => s.assign(s.ama, t)));
        expect(codes(out)).toEqual(['DRIVER_TRIP_CONFLICT', 'DRIVER_TRIP_CONFLICT']);
        expect(await s.count()).toBe(1);
    });

    // Runs `change` in a transaction, starts the assignment while it is still
    // open, checks that the assignment waits, then commits.
    async function duringChange(s, change) {
        let pending;
        let done = false;
        await db.$transaction(async (tx) => {
            await change(tx);
            pending = s.assign(s.ama, s.trips[0]).then((v) => v, (e) => e).finally(() => { done = true; });
            await new Promise((r) => { setTimeout(r, 500); });
            expect(done).toBe(false);
        });
        return pending;
    }

    test('A3: a cancellation under way is waited for, then refuses it', async () => {
        const s = await seed();
        const said = await duringChange(s, (tx) => tx.transitTrip.update({ where: { id: s.trips[0].id }, data: { status: 'CANCELLED' } }));
        expect(said).toMatchObject({ statusCode: 409, code: 'TRIP_CLOSED' });
        expect(await s.count()).toBe(0);
    });

    test('A4: a suspension under way is waited for, then refuses it', async () => {
        const s = await seed();
        const said = await duringChange(s, (tx) => tx.businessEmployee.update({ where: { id: s.ama.id }, data: { status: 'SUSPENDED' } }));
        expect(said).toMatchObject({ statusCode: 409, code: 'EMPLOYEE_NOT_ACTIVE' });
        expect(await s.count()).toBe(0);
    });

    test('A5: two people on one trip at once are both on it', async () => {
        const s = await seed();
        await Promise.all([s.assign(s.ama, s.trips[0]), s.assign(s.kofi, s.trips[0])]);
        expect(await s.count()).toBe(2);
    });
});
