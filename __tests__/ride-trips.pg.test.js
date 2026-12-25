'use strict';

/**
 * Trips on real PostgreSQL through the real routes: a busy or off-road vehicle,
 * a moved departure, regular routes, the trips of a day, the breakdown swap,
 * and a cancelled trip's cash, crew and parcels.
 */
const { rideWorld, HOUR, DAY } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const TRIPS = '/api/marketplace/business/trips';

run('trips (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let other; let coach;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        w.notices.length = 0;
        await w.db.globalSettings.update({ where: { id: 1 }, data: { rideCounterSmsEnabled: false } });
        ({ owner, biz } = await w.company());
        other = await w.company('Other Coaches');
        coach = await w.vehicle(biz, { seats: 12 });
    });
    const smsOn = async () => {
        await w.db.globalSettings.update({ where: { id: 1 }, data: { rideCounterSmsEnabled: true } });
        await w.db.businessMessagingConfig.create({ data: { businessProfileId: biz.id, smsConnected: true } });
    };
    const texts = () => w.db.businessMessageLog.findMany({ where: { businessProfileId: biz.id }, orderBy: { createdAt: 'asc' } });
    const at = (days, hour = 8) => { const d = new Date(Date.now() + days * DAY); d.setUTCHours(hour, 0, 0, 0); return d; };
    const make = (over = {}, by = owner) => w.post(by, TRIPS, {
        vehicleId: coach.id, routeName: 'Accra to Ho', origin: 'Accra', destination: 'Ho', departureAt: at(3), arrivalAt: at(3, 12), fareGhs: '80', ...over,
    });
    const driverOn = async (trip, over = {}) => {
        const driver = await w.staff(biz, [], { role: 'DRIVER' });
        await w.db.driverAssignment.create({
            data: { businessProfileId: biz.id, tripId: trip.id, vehicleId: trip.vehicleId, employeeId: driver.employee.id, userId: driver.id, role: 'DRIVER', assignmentDate: trip.departureAt, ...over },
        });
        return driver;
    };

    describe('a vehicle that is off the road, or on another trip', () => {
        test('takes no new trip; a double tap makes one', async () => {
            const [one, two] = [await make(), await make()];
            expect(one.status).toBe(201);
            expect([two.status, two.body.code, two.body.trip.id]).toEqual([409, 'VEHICLE_BUSY', one.body.trip.id]);
            // Overlapping counts, straight after does not.
            expect((await make({ departureAt: at(3, 11), arrivalAt: at(3, 15) })).body.code).toBe('VEHICLE_BUSY');
            expect((await make({ departureAt: at(3, 12), arrivalAt: at(3, 16) })).status).toBe(201);
            await w.patch(owner, `/transit/vehicles/${coach.id}/status`, { status: 'INACTIVE' });
            const off = await make({ departureAt: at(6), arrivalAt: at(6, 12) });
            expect([off.status, off.body.code]).toEqual([409, 'VEHICLE_OFF_ROAD']);
            expect(await w.db.transitTrip.count({ where: { vehicleId: coach.id } })).toBe(2);
        });

        test('search stops showing its empty trips and keeps the ones with passengers', async () => {
            const { search } = { search: (q) => w.get(owner, `/api/marketplace/transit/search?${new URLSearchParams(q)}`) };
            const sold = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: at(3, 12), origin: 'Tema', destination: 'Wa' });
            const empty = await w.trip(biz, coach, { departureAt: at(3, 14), arrivalAt: at(3, 18), origin: 'Tema', destination: 'Wa' });
            await w.booking(sold, await w.person(), ['S1']);
            const ids = async () => JSON.stringify((await search({ from: 'Tema', to: 'Wa', date: at(3).toISOString().slice(0, 10) })).body);
            const before = await ids();
            expect(before).toContain(sold.id);
            expect(before).toContain(empty.id);
            await w.patch(owner, `/transit/vehicles/${coach.id}/status`, { status: 'INACTIVE' });
            const after = await ids();
            expect(after).toContain(sold.id);
            expect(after).not.toContain(empty.id);

            // An old link is no way around it; the trip the operator kept still sells.
            const guest = await w.person();
            const book = (trip, seat) => w.post(guest, `/api/marketplace/transit/trips/${trip.id}/book`, { seatIds: [seat] });
            const refused = await book(empty, 'S1');
            expect([refused.status, refused.body.code]).toEqual([409, 'TRIP_UNAVAILABLE']);
            expect(await w.db.transitBooking.count({ where: { tripId: empty.id } })).toBe(0);
            expect((await book(sold, 'S2')).status).toBeLessThan(300);
        });

        test('an arrival before the departure is refused', async () => {
            const out = await make({ arrivalAt: at(2) });
            expect([out.status, out.body.code]).toEqual([400, 'ARRIVAL_INVALID']);
        });
    });

    describe('moving a departure', () => {
        test('tells every passenger, the counter buyer and the driver the old and the new time, once', async () => {
            await smsOn();
            const trip = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: at(3, 12) });
            const ama = await w.person();
            const booking = await w.booking(trip, ama, ['S1']);
            await w.counter(trip, ['S2']);
            const driver = await driverOn(trip);
            const move = () => w.patch(owner, `${TRIPS}/${trip.id}`, { departureAt: at(4, 9) });
            const out = await move();
            expect(out.status).toBe(200);
            expect(out.body.moved).toEqual({
                from: at(3).toISOString(), to: at(4, 9).toISOString(), passengersTold: 1, passengersToldBySms: 1, passengersNotReached: 0, crewTold: 1,
            });
            // The journey stays as long as it was; the booking follows.
            expect(new Date(out.body.trip.arrivalAt)).toEqual(at(4, 13));
            expect((await w.db.transitBooking.findUnique({ where: { id: booking.id } })).scheduledAt).toEqual(at(4, 9));
            expect(w.toldTo(ama)).toHaveLength(1);
            expect(w.toldTo(ama)[0].body).toMatch(/now leaves .* 09:00\. It was .* 08:00\./);
            expect(w.toldTo(ama)[0].actionPayload).toMatchObject({ action: 'TRANSIT_TRIP_MOVED', tripId: trip.id, bookingId: booking.id });
            expect((await texts())[0].message).toMatch(/09:00.*08:00/);
            expect(w.toldTo(driver)[0].actionPayload).toMatchObject({ opens: 'TRIP', tripId: trip.id, action: 'OPEN_WORK' });

            const again = await move();
            expect([again.status, again.body.moved]).toEqual([200, null]);
            expect(w.toldTo(ama)).toHaveLength(1);
            expect(await texts()).toHaveLength(1);
        });

        test('an earlier delay is over, and a fare change alone tells nobody', async () => {
            const trip = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: null, status: 'DELAYED', metadata: { delay: { minutes: 30, reason: 'Tyre' }, tierFaresGhs: { VIP: '150.00' } } });
            const ama = await w.person();
            await w.booking(trip, ama, ['S1']);
            expect((await w.patch(owner, `${TRIPS}/${trip.id}`, { fareGhs: '90' })).body.moved).toBeNull();
            expect(w.notices).toHaveLength(0);
            const out = await w.patch(owner, `${TRIPS}/${trip.id}`, { departureAt: at(3, 10) });
            expect(out.body.trip).toMatchObject({ status: 'SCHEDULED', metadata: { tierFaresGhs: { VIP: '150.00' } } });
            expect(out.body.trip.metadata.delay).toBeUndefined();
        });

        test('not onto another trip of the vehicle, and not once it has left', async () => {
            const trip = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: at(3, 12) });
            await w.trip(biz, coach, { departureAt: at(4), arrivalAt: at(4, 12) });
            const clash = await w.patch(owner, `${TRIPS}/${trip.id}`, { departureAt: at(4, 9) });
            expect([clash.status, clash.body.code]).toEqual([409, 'VEHICLE_BUSY']);
            await w.db.transitTrip.update({ where: { id: trip.id }, data: { status: 'DEPARTED' } });
            const late = await w.patch(owner, `${TRIPS}/${trip.id}`, { departureAt: at(5) });
            expect([late.status, late.body.code]).toEqual([409, 'TRIP_LEFT']);
            expect(w.notices).toHaveLength(0);
        });
    });

    describe('regular routes', () => {
        const route = async (over = {}) => (await w.post(owner, '/transit/routes', { origin: 'Accra', destination: 'Ho', typicalFareGhs: '80', ...over })).body.template;

        test('a route saved with three fields gets a vehicle and times later, and makes trips', async () => {
            const saved = await route();
            expect(saved).toMatchObject({ name: 'Accra to Ho', vehicleId: null });
            const changed = await w.patch(owner, `/transit/routes/${saved.id}`, {
                vehicleId: coach.id, defaultDepartureTimes: ['14:00', '7:00'], typicalDurationMins: 240, typicalFareGhs: '85.50',
            });
            expect(changed.status).toBe(200);
            expect(changed.body.template).toMatchObject({ origin: 'Accra', vehicleId: coach.id, defaultDepartureTimes: ['07:00', '14:00'], typicalDurationMins: 240, typicalFareGhs: 85.5 });
            // One of the three days already has a trip in the morning.
            const day = at(5).toISOString().slice(0, 10);
            await w.trip(biz, coach, { departureAt: at(6, 6), arrivalAt: at(6, 8) });
            const made = await w.post(owner, '/transit/routes/generate-trips', { templateId: saved.id, startDate: day, daysAhead: 3 });
            expect([made.status, made.body.count, made.body.skipped]).toEqual([201, 5, 1]);
            expect(made.body.left).toEqual([{ departureAt: at(6, 7).toISOString(), because: 'VEHICLE_BUSY', trip: 'Accra to Kumasi' }]);
            expect(made.body.trips[0]).toMatchObject({ fareGhs: 85.5, availableSeats: 12, status: 'SCHEDULED' });
            expect(new Date(made.body.trips[0].arrivalAt) - new Date(made.body.trips[0].departureAt)).toBe(4 * HOUR);
            // The same again makes none.
            expect((await w.post(owner, '/transit/routes/generate-trips', { templateId: saved.id, startDate: day, daysAhead: 3 })).body.count).toBe(0);
            await w.patch(owner, `/transit/vehicles/${coach.id}/status`, { status: 'INACTIVE' });
            const off = await w.post(owner, '/transit/routes/generate-trips', { templateId: saved.id, startDate: at(20).toISOString().slice(0, 10), daysAhead: 1 });
            expect([off.status, off.body.code]).toEqual([409, 'VEHICLE_OFF_ROAD']);
        });

        test('a field is emptied, wrong times are refused, and nobody edits another business\'s route', async () => {
            const saved = await route({ vehicleId: coach.id, notes: 'Via Kasoa', defaultDepartureTimes: ['06:30'] });
            const emptied = await w.patch(owner, `/transit/routes/${saved.id}`, { notes: '', defaultDepartureTimes: [], vehicleId: null });
            expect(emptied.body.template).toMatchObject({ notes: null, defaultDepartureTimes: null, vehicleId: null, typicalFareGhs: 80 });
            expect((await w.patch(owner, `/transit/routes/${saved.id}`, { defaultDepartureTimes: ['25:00'] })).body.code).toBe('TIMES_INVALID');
            const theirs = await w.vehicle(other.biz);
            expect((await w.patch(owner, `/transit/routes/${saved.id}`, { vehicleId: theirs.id })).body.code).toBe('VEHICLE_NOT_FOUND');
            const stranger = await w.patch(other.owner, `/transit/routes/${saved.id}`, { origin: 'X' });
            expect(stranger.body).toEqual((await w.patch(other.owner, '/transit/routes/none', { origin: 'X' })).body);
            expect(stranger.status).toBe(404);
        });
    });

    describe('the trips of a day', () => {
        test('soonest first, with seats, crew and how many hear of a change; 150 later trips hide nothing', async () => {
            const today = new Date().toISOString().slice(0, 10);
            const first = await w.trip(biz, coach, { departureAt: new Date(`${today}T00:10:00Z`), arrivalAt: null });
            const last = await w.trip(biz, coach, { departureAt: new Date(`${today}T23:50:00Z`), arrivalAt: null });
            await w.db.transitTrip.createMany({
                data: Array.from({ length: 150 }, (_, i) => ({
                    businessProfileId: biz.id, vehicleId: coach.id, routeName: 'Later', origin: 'Accra', destination: 'Ho', fareUsdc: 0,
                    departureAt: new Date(new Date(`${today}T12:00:00Z`).getTime() + (i + 1) * DAY), availableSeats: 12,
                })),
            });
            await w.booking(last, await w.person(), ['S1', 'S2']);
            await w.booking(last, await w.person(), ['S3'], { status: 'PENDING' });
            const driver = await driverOn(last);
            const day = await w.get(owner, `/transit/trips?date=${today}`);
            expect(day.body.date).toBe(today);
            expect(day.body.trips.map((t) => t.id)).toEqual([first.id, last.id]);
            expect(day.body.trips[1]).toMatchObject({ seatsTotal: 12, seatsSold: 2, seatsReserved: 1, seatsLeft: 9, peopleToTell: 2, fareGhs: '120.00' });
            expect(day.body.trips[1].crew).toEqual([expect.objectContaining({ name: driver.username, role: 'DRIVER' })]);
            // The older list still answers a plain list, today first.
            const list = (await w.get(owner, '/transit/trips')).body;
            expect(Array.isArray(list)).toBe(true);
            expect(list.slice(0, 2).map((t) => t.id)).toEqual([first.id, last.id]);
            expect((await w.get(owner, '/transit/trips?date=tomorrow')).body.code).toBe('DATE_INVALID');
            expect((await w.get(other.owner, `/transit/trips?date=${today}`)).body.trips).toEqual([]);
        });
    });

    describe('the breakdown swap', () => {
        test('keeps the driver and the arrival time, and the driver hears of the new vehicle', async () => {
            const trip = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: at(3, 12) });
            const ama = await w.person();
            await w.booking(trip, ama, ['S1']);
            const driver = await driverOn(trip, { status: 'CHECKED_IN' });
            const spare = await w.vehicle(biz, { seats: 12 });
            const out = await w.post(owner, '/transit/irops/reassign', { sourceTripId: trip.id, targetVehicleId: spare.id });
            expect(out.status).toBe(200);
            expect(out.body).toMatchObject({ crewCount: 1, crewTold: 1, passengersTold: 1 });
            const now = await w.db.transitTrip.findUnique({ where: { id: out.body.newTripId } });
            expect([now.departureAt, now.arrivalAt]).toEqual([at(3), at(3, 12)]);
            const mine = (await w.get(driver, '/transit/drivers/my-schedule?view=work')).body.schedule;
            expect(mine).toEqual([expect.objectContaining({ status: 'CHECKED_IN', trip: expect.objectContaining({ id: now.id }), vehicle: { licensePlate: spare.licensePlate } })]);
            expect(w.toldTo(driver)[0].body).toContain(spare.licensePlate);
        });

        test('not onto a vehicle that is on another trip then', async () => {
            const trip = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: at(3, 12) });
            const spare = await w.vehicle(biz, { seats: 12 });
            await w.trip(biz, spare, { departureAt: at(3, 10), arrivalAt: at(3, 14) });
            const out = await w.post(owner, '/transit/irops/reassign', { sourceTripId: trip.id, targetVehicleId: spare.id });
            expect([out.status, out.body.code]).toEqual([409, 'VEHICLE_BUSY']);
            expect((await w.db.transitTrip.findUnique({ where: { id: trip.id } })).status).toBe('SCHEDULED');
        });
    });

    describe('cancelling', () => {
        test('tells counter buyers too, and says how many cash tickets to give back, also when asked again', async () => {
            await smsOn();
            const trip = await w.trip(biz, coach, { departureAt: at(3), arrivalAt: at(3, 12) });
            const ama = await w.person();
            await w.booking(trip, ama, ['S1']);
            await w.counter(trip, ['S2', 'S3'], { name: 'Yaa', phone: '+233240000011' });
            await w.counter(trip, ['S4'], { name: 'Kojo', phone: null });
            const driver = await driverOn(trip);
            const parcel = await w.db.cargoParcel.create({
                data: { transitTripId: trip.id, businessProfileId: biz.id, senderName: 'A', receiverName: 'B', receiverPhone: '0240000012', description: 'Box', weightKg: 3, priceGhs: '25' },
            });
            const cancel = () => w.post(owner, `/transit/trips/${trip.id}/cancel`, {});
            const out = await cancel();
            expect(out.status).toBe(200);
            expect(out.body.counterCash).toMatchObject({ tickets: 2, amountGhs: '360.00' });
            expect(out.body.counterCash.list.map((x) => [x.name, x.amountGhs])).toEqual([['Yaa', '240.00'], ['Kojo', '120.00']]);
            expect(out.body.counterBuyersTold).toEqual({ bySms: 1, notReached: 1 });
            expect(out.body.message).toContain('Give back cash for 2 tickets, GH₵ 360.00.');
            const sent = await texts();
            expect(sent.map((x) => x.recipient)).toEqual(['+233240000011']);
            expect(sent[0].message).toMatch(/Trip cancelled: Accra to Kumasi.*get your money back/);
            expect(out.body.parcels).toEqual([expect.objectContaining({ id: parcel.id, status: 'PENDING', description: 'Box' })]);
            // The driver is free again and knows.
            expect(w.toldTo(driver).map((x) => x.title)).toEqual(['A journey was cancelled']);
            expect(await w.db.driverAssignment.count({ where: { tripId: trip.id, status: 'CANCELLED' } })).toBe(1);

            const again = await cancel();
            expect(again.body.counterCash).toMatchObject({ tickets: 2, amountGhs: '360.00' });
            expect(await texts()).toHaveLength(1);
            expect(w.toldTo(driver)).toHaveLength(1);
        });

        test('with the SMS switch off nothing is sent, and the buyers are counted as not reached', async () => {
            const trip = await w.trip(biz, coach);
            await w.counter(trip, ['S2']);
            const out = await w.post(owner, `/transit/trips/${trip.id}/cancel`, {});
            expect(out.body.counterBuyersTold).toEqual({ bySms: 0, notReached: 1 });
            expect(await texts()).toHaveLength(0);
        });

        test('cancelling from the trip page answers the same', async () => {
            const trip = await w.trip(biz, coach);
            await w.counter(trip, ['S2']);
            const out = await w.patch(owner, `${TRIPS}/${trip.id}`, { status: 'CANCELLED' });
            expect(out.body).toMatchObject({ trip: { status: 'CANCELLED' }, counterCash: { tickets: 1, amountGhs: '120.00' }, parcels: [] });
        });

        test('a trip with parcels cannot be deleted away with them', async () => {
            const trip = await w.trip(biz, coach);
            await w.db.cargoParcel.create({ data: { transitTripId: trip.id, businessProfileId: biz.id, senderName: 'A', receiverName: 'B', receiverPhone: '1', description: 'Box', weightKg: 3 } });
            const out = await w.delete(owner, `${TRIPS}/${trip.id}`);
            expect([out.status, out.body.code]).toEqual([409, 'TRIP_HAS_PARCELS']);
            expect(await w.db.cargoParcel.count({ where: { transitTripId: trip.id } })).toBe(1);
        });
    });
});
