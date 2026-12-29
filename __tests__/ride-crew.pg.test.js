'use strict';

/**
 * The crew of a trip on real PostgreSQL through the real routes: put on, taken
 * off, driver or conductor, an owner who drives, and "I am here".
 */
const { rideWorld, HOUR } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('crew (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let other; let coach; let trip; let driver;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        w.notices.length = 0;
        ({ owner, biz } = await w.company());
        other = await w.company('Other Coaches');
        coach = await w.vehicle(biz, { seats: 8 });
        trip = await w.trip(biz, coach);
        driver = await w.staff(biz, [], { role: 'DRIVER' });
    });
    const assign = (body, by = owner) => w.post(by, '/transit/drivers/assign', { tripId: trip.id, ...body });
    const soon = (hours) => w.db.transitTrip.update({ where: { id: trip.id }, data: { departureAt: new Date(Date.now() + hours * HOUR), arrivalAt: new Date(Date.now() + (hours + 5) * HOUR) } });
    const checkIn = (by, id) => w.post(by, `/transit/drivers/my-schedule/${id}/check-in`, {});
    const advance = (id, status, by = owner) => w.patch(by, `/transit/drivers/${id}/status`, { status });

    test('put on and taken off; the driver hears of both, and a repeat changes nothing', async () => {
        const on = await assign({ employeeId: driver.employee.id });
        expect(on.status).toBe(201);
        expect(on.body).toMatchObject({ told: true, assignment: { role: 'DRIVER', status: 'ASSIGNED', vehicleId: coach.id } });
        expect(w.toldTo(driver)[0]).toMatchObject({ title: 'New journey', actionPayload: { opens: 'TRIP', tripId: trip.id, side: 'WORKER' } });
        const { id } = on.body.assignment;
        expect((await w.delete(owner, `/transit/drivers/${id}`)).body).toEqual({ success: true, removed: true, told: true });
        expect((await w.delete(owner, `/transit/drivers/${id}`)).body).toEqual({ success: true, removed: false, told: false });
        expect(w.toldTo(driver).map((x) => x.title)).toEqual(['New journey', 'You are off a journey']);
        expect((await w.get(driver, '/transit/drivers/my-schedule?view=work')).body.schedule).toEqual([]);
        // Free for it again.
        expect((await assign({ employeeId: driver.employee.id })).status).toBe(201);
    });

    test('nobody is taken off a trip that has left, nor by another business', async () => {
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        const theirs = await w.delete(other.owner, `/transit/drivers/${id}`);
        expect([theirs.status, theirs.body.code]).toEqual([404, 'ASSIGNMENT_NOT_FOUND']);
        expect(theirs.body).toEqual((await w.delete(other.owner, '/transit/drivers/none')).body);
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'DEPARTED' } });
        const late = await w.delete(owner, `/transit/drivers/${id}`);
        expect([late.status, late.body.code]).toEqual([409, 'TRIP_LEFT']);
    });

    test('anybody active may be the conductor; only a driver or manager drives', async () => {
        const seller = await w.staff(biz, []);
        const wheel = await assign({ employeeId: seller.employee.id });
        expect([wheel.status, wheel.body.code]).toEqual([409, 'NOT_A_DRIVER']);
        const conductor = await assign({ employeeId: seller.employee.id, role: 'CONDUCTOR' });
        expect([conductor.status, conductor.body.assignment.role]).toEqual([201, 'CONDUCTOR']);
        expect(w.toldTo(seller)[0].body).toContain('You are the conductor');
        expect((await assign({ employeeId: driver.employee.id, role: 'PILOT' })).body.code).toBe('ROLE_INVALID');
        const stranger = await w.staff(other.biz, [], { role: 'DRIVER' });
        const notOurs = await assign({ employeeId: stranger.employee.id });
        expect([notOurs.status, notOurs.body.code]).toEqual([404, 'EMPLOYEE_NOT_FOUND']);
        expect(notOurs.body).toEqual((await assign({ employeeId: 'none' })).body);
        expect((await assign({ employeeId: driver.employee.id, tripId: 'none' })).body.code).toBe('TRIP_NOT_FOUND');
    });

    test('an owner who drives is on the trip, on the lists, and not on two trips at once', async () => {
        const on = await assign({ asOwner: true });
        expect(on.status).toBe(201);
        expect(on.body.assignment).toMatchObject({ employeeId: null, userId: owner.id, employee: { role: 'OWNER', user: { username: owner.username } } });
        expect(w.toldTo(owner)).toEqual([]);
        expect((await assign({ asOwner: true })).body.code).toBe('DRIVER_ALREADY_ASSIGNED');
        const spare = await w.vehicle(biz, { seats: 8 });
        const clash = await w.trip(biz, spare);
        expect((await assign({ asOwner: true, tripId: clash.id })).body.code).toBe('DRIVER_TRIP_CONFLICT');
        const roster = (await w.get(owner, '/transit/drivers')).body.roster;
        expect(roster[0].employee.user.username).toBe(owner.username);
        const mine = (await w.get(owner, '/transit/drivers/my-schedule?view=work')).body.schedule;
        expect(mine.map((x) => x.trip.id)).toEqual([trip.id]);
        // A dispatcher putting the owner on: the owner hears of it, on the business side.
        await w.delete(owner, `/transit/drivers/${on.body.assignment.id}`);
        const dispatcher = await w.staff(biz, ['transit.drivers.manage']);
        await assign({ asOwner: true }, dispatcher);
        expect(w.toldTo(owner)[0].actionPayload).toMatchObject({ side: 'BUSINESS', opens: 'TRIP', tripId: trip.id });
    });

    test('"I am here" is for one\'s own journey, near its time, and once', async () => {
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        const early = await checkIn(driver, id);
        expect([early.status, early.body.code]).toEqual([409, 'TOO_EARLY']);
        await soon(3);
        const another = await w.staff(biz, [], { role: 'DRIVER' });
        expect((await checkIn(another, id)).status).toBe(404);
        // Not even the owner answers for the driver here.
        expect((await checkIn(owner, id)).status).toBe(404);
        const first = await checkIn(driver, id);
        expect(first.body.assignment).toMatchObject({ id, status: 'CHECKED_IN', tripId: trip.id });
        expect((await checkIn(driver, id)).body.assignment.checkedInAt).toBe(first.body.assignment.checkedInAt);
        // Left the company since: no longer theirs.
        await w.db.businessEmployee.update({ where: { id: driver.employee.id }, data: { status: 'TERMINATED' } });
        expect((await checkIn(driver, id)).status).toBe(404);
    });

    test('an owner checks in for a journey of their own', async () => {
        await soon(2);
        const { id } = (await assign({ asOwner: true })).body.assignment;
        expect((await checkIn(owner, id)).body.assignment.status).toBe('CHECKED_IN');
    });

    test('a removed or cancelled journey cannot be checked in', async () => {
        await soon(2);
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        await w.delete(owner, `/transit/drivers/${id}`);
        expect((await checkIn(driver, id)).body.code).toBe('JOURNEY_CLOSED');
    });

    test('a step that does not exist is refused', async () => {
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        const out = await w.patch(owner, `/transit/drivers/${id}/status`, { status: 'FLYING' });
        expect([out.status, out.body.code]).toEqual([400, 'STATUS_INVALID']);
        expect((await w.db.driverAssignment.findUnique({ where: { id } })).status).toBe('ASSIGNED');
    });

    test('the dispatcher and driver share one check-in and cannot skip, rewind or finish before arrival', async () => {
        await soon(1);
        const dispatcher = await w.staff(biz, ['transit.drivers.manage']);
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        expect((await advance(id, 'CHECKED_IN', driver)).status).toBe(403);
        expect((await advance(id, 'CHECKED_IN', other.owner)).status).toBe(404);
        expect((await advance(id, 'ON_DUTY')).body.code).toBe('DUTY_CHANGED');
        expect((await advance(id, 'CANCELLED')).body.code).toBe('STATUS_INVALID');

        const [desk, mine] = await Promise.all([advance(id, 'CHECKED_IN', dispatcher), checkIn(driver, id)]);
        expect([desk.status, mine.status]).toEqual([200, 200]);
        expect(desk.body.assignment).toMatchObject({
            id, businessProfileId: biz.id, tripId: trip.id, status: 'CHECKED_IN', checkedInAt: expect.any(String),
        });
        expect(mine.body.assignment.checkedInAt).toBe(desk.body.assignment.checkedInAt);
        expect((await advance(id, 'COMPLETED')).body.code).toBe('DUTY_CHANGED');

        const starts = await Promise.all([advance(id, 'ON_DUTY'), advance(id, 'ON_DUTY', dispatcher)]);
        expect(starts.map((r) => r.status)).toEqual([200, 200]);
        expect(starts[0].body.assignment.startedAt).toEqual(expect.any(String));
        expect(starts[1].body.assignment.startedAt).toBe(starts[0].body.assignment.startedAt);
        expect((await advance(id, 'CHECKED_IN')).body.code).toBe('DUTY_CHANGED');
        expect((await checkIn(driver, id)).body.assignment.status).toBe('ON_DUTY');
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'DEPARTED' } });
        expect((await advance(id, 'COMPLETED')).body.code).toBe('TRIP_NOT_ARRIVED');
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'ARRIVED' } });
        const finished = await advance(id, 'COMPLETED');
        expect(finished.body.assignment).toMatchObject({ status: 'COMPLETED', completedAt: expect.any(String) });
        expect((await advance(id, 'COMPLETED')).body.assignment.completedAt).toBe(finished.body.assignment.completedAt);
        expect((await advance(id, 'ON_DUTY')).body.code).toBe('JOURNEY_CLOSED');
    });

    test('a dispatcher cannot update an assignment that has moved since the roster was shown', async () => {
        await soon(2);
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        const move = expectedTripId => w.patch(owner, `/transit/drivers/${id}/status`, { status: 'CHECKED_IN', expectedTripId });
        expect((await move('previous-trip')).body.code).toBe('ASSIGNMENT_MOVED');
        expect((await w.db.driverAssignment.findUnique({ where: { id } })).status).toBe('ASSIGNED');
        expect((await move(trip.id)).body.assignment).toMatchObject({ id, tripId: trip.id, status: 'CHECKED_IN' });
    });

    test('the manager check-in observes the same operating window and trip status as self check-in', async () => {
        const { id } = (await assign({ asOwner: true })).body.assignment;
        expect((await advance(id, 'CHECKED_IN')).body.code).toBe('TOO_EARLY');
        await soon(-7);
        expect((await advance(id, 'CHECKED_IN')).body.code).toBe('JOURNEY_CLOSED');
        await soon(1);
        for (const status of ['ARRIVED', 'COMPLETED', 'CANCELLED']) {
            await w.db.transitTrip.update({ where: { id: trip.id }, data: { status } });
            expect((await advance(id, 'CHECKED_IN')).body.code).toBe('JOURNEY_CLOSED');
        }
        expect((await w.db.driverAssignment.findUnique({ where: { id } })).checkedInAt).toBeNull();
    });

    test('dismissed workers, detached owners and assignments for another company cannot advance', async () => {
        await soon(2);
        const { id } = (await assign({ employeeId: driver.employee.id })).body.assignment;
        await w.db.businessEmployee.update({ where: { id: driver.employee.id }, data: { status: 'SUSPENDED' } });
        expect((await advance(id, 'CHECKED_IN')).status).toBe(404);
        expect((await checkIn(driver, id)).status).toBe(404);
        await w.db.driverAssignment.update({ where: { id }, data: { employeeId: null } });
        expect((await advance(id, 'CHECKED_IN')).status).toBe(404);
        const theirCoach = await w.vehicle(other.biz);
        const theirTrip = await w.trip(other.biz, theirCoach);
        await w.db.driverAssignment.update({ where: { id }, data: { userId: owner.id, tripId: theirTrip.id } });
        expect((await advance(id, 'CHECKED_IN')).body.code).toBe('JOURNEY_CLOSED');
        expect((await w.db.driverAssignment.findUnique({ where: { id } })).status).toBe('ASSIGNED');
    });

    test('a dated conductor shift without a trip can still start and finish', async () => {
        const on = await assign({
            employeeId: driver.employee.id, role: 'CONDUCTOR', tripId: null,
            assignmentDate: new Date().toISOString(),
        });
        expect(on.status).toBe(201);
        const { id } = on.body.assignment;
        for (const status of ['CHECKED_IN', 'ON_DUTY', 'COMPLETED']) {
            expect((await advance(id, status)).body.assignment).toMatchObject({ id, tripId: null, status });
        }
    });

    test('the ready-made ticket agent sells, sees passengers and takes parcels, and manages nothing', async () => {
        const { ROLE_TEMPLATES } = require('../config/permissionTemplates');
        const agent = await w.staff(biz, ROLE_TEMPLATES.TICKET_AGENT.permissions);
        const today = new Date().toISOString().slice(0, 10);
        expect((await w.get(agent, `/transit/trips?date=${today}`)).status).toBe(200);
        expect((await w.get(agent, '/transit/counter/setup')).status).toBe(200);
        expect((await w.get(agent, '/transit/reservations?unpaid=true')).status).toBe(200);
        expect((await w.get(agent, '/transit/cargo')).status).toBe(200);
        expect((await w.post(agent, `/transit/trips/${trip.id}/cancel`, {})).status).toBe(403);
        expect((await assign({ employeeId: driver.employee.id }, agent)).status).toBe(403);
    });
});
