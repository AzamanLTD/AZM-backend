'use strict';

const { rideWorld } = require('./helpers/ride');
const { sellForCash, holdAtCounter } = require('../services/transitCounterSaleService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const sales = '/transit/counter/sales';

run('reviewing a cash ticket (PostgreSQL)', () => {
    const w = rideWorld();
    let biz; let seller; let trip; let vehicle; let body;
    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        ({ biz } = await w.company());
        seller = await w.staff(biz, ['transit.counter.sell']);
        vehicle = await w.vehicle(biz, { seats: 4 });
        trip = await w.trip(biz, vehicle);
        body = {
            tripId: trip.id, seatIds: ['S1'], buyerName: 'Efua', expectedTotalGhs: '120.00',
            expectedDepartureAt: trip.departureAt.toISOString(), expectedVehicleId: vehicle.id,
        };
    });

    async function unchanged() {
        const where = { tripId: trip.id };
        expect(await w.db.transitBooking.count({ where })).toBe(0);
        expect(await w.db.transitBookingSeat.count({ where })).toBe(0);
        expect((await w.db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(4);
    }

    test('the counter can echo its departure and vehicle, and older sellers can omit both', async () => {
        const day = body.expectedDepartureAt.slice(0, 10);
        const list = await w.get(seller, `/transit/counter/trips?date=${day}`);
        expect(list.status).toBe(200);
        expect(list.body.trips).toMatchObject([{
            id: trip.id, departureAt: body.expectedDepartureAt, vehicle: { id: vehicle.id },
        }]);
        const sold = await w.post(seller, sales, {
            ...body, expectedSeats: [{ seatId: 'S1', row: 0, col: 0, fareGhs: '120.00' }],
        });
        expect(sold.status).toBe(201);
        expect(sold.body.ticket).toMatchObject({ departureAt: body.expectedDepartureAt, totalGhs: '120.00' });
        const older = await w.post(seller, sales, { tripId: trip.id, seatIds: ['S2'], buyerName: 'Kojo' });
        expect(older.status).toBe(201);
        expect((await w.db.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(2);
    });

    test('null and malformed expectations never become an unreviewed sale', async () => {
        for (const bad of [
            { expectedDepartureAt: null }, { expectedDepartureAt: 0 }, { expectedDepartureAt: '2027-02-30T10:00:00.000Z' },
            { expectedVehicleId: null }, { expectedVehicleId: ' ' }, { expectedVehicleId: 1 },
        ]) {
            const out = await w.post(seller, sales, { ...body, ...bad });
            expect([out.status, out.body.code]).toEqual([400, 'BAD_REQUEST']);
        }
        for (const stale of [{ expectedVehicleId: 'another' }, { expectedDepartureAt: '2020-01-01T00:00:00.000Z' }]) {
            const out = await w.post(seller, sales, { ...body, ...stale });
            expect([out.status, out.body.code]).toEqual([409, 'TRIP_CHANGED']);
        }
        await unchanged();
    });

    test('a preexisting position or per-seat price change voids a matching total', async () => {
        const order = { ...body, seatIds: ['S1', 'S2'], expectedTotalGhs: '240.00' };
        const a = { seatId: 'S1', row: 0, col: 0, fareGhs: '120.00' };
        const b = { seatId: 'S2', row: 0, col: 1, fareGhs: '120.00' };
        for (const [expectedSeats, status, code] of [
            [[{ ...a, col: 3 }, b], 409, 'SEAT_MAP_CHANGED'],
            [[{ ...a, fareGhs: '110.00' }, { ...b, fareGhs: '130.00' }], 409, 'PRICE_CHANGED'],
            [[a, a], 400, 'BAD_REQUEST'], [[a], 400, 'BAD_REQUEST'], [null, 400, 'BAD_REQUEST'],
        ]) {
            const out = await w.post(seller, sales, { ...order, expectedSeats });
            expect([out.status, out.body.code]).toEqual([status, code]);
        }
        const duplicate = await w.post(seller, sales, { ...order, seatIds: ['S1', ' S1 '] });
        expect(duplicate.body.code).toBe('DUPLICATE_SEATS');
        await unchanged();
    });

    // Commit the other worker's decision after the initial quote and before
    // the sale can lock the trip. No timers or overlapping client sessions.
    async function sellAfter(change, code) {
        const authority = { role: seller.role, context: { businessProfileId: biz.id } };
        const order = { ...body, businessProfileId: biz.id, sellerUserId: seller.id, authority };
        await holdAtCounter(w.db, order);
        const client = {
            transitTrip: w.db.transitTrip, transitBooking: w.db.transitBooking, businessProfile: w.db.businessProfile,
            $transaction: async (runSale) => {
                await change();
                return w.db.$transaction(runSale);
            },
        };
        await expect(sellForCash(client, order)).rejects.toMatchObject({ code });
        await unchanged();
        expect(await w.db.transitSeatHold.count({
            where: { tripId: trip.id, customerId: seller.id },
        })).toBe(body.seatIds.length);
    }
    const update = (data) => w.db.transitTrip.update({ where: { id: trip.id }, data });
    const draw = (layout) => w.db.transitSeatMap.update({ where: { vehicleId: vehicle.id }, data: { layout } });

    test('a replacement vehicle with the same seats cannot take the old approval', async () => {
        const replacement = await w.vehicle(biz, { seats: 4 });
        await sellAfter(() => update({ vehicleId: replacement.id }), 'TRIP_CHANGED');
    });
    test('a rescheduled trip cannot take the old approval', async () => {
        await sellAfter(() => update({ departureAt: new Date(+trip.departureAt + 60000) }), 'TRIP_CHANGED');
    });
    test('a later fare edit cannot charge the first quote', async () => {
        await sellAfter(() => update({ fareGhs: '130.00' }), 'PRICE_CHANGED');
    });
    test('a matching total cannot hide changed tier prices', async () => {
        const { layout } = w.map(4);
        layout[0].tier = 'VIP';
        layout[1].tier = 'STANDARD';
        await draw(layout);
        body.seatIds = ['S1', 'S2'];
        body.expectedTotalGhs = '240.00';
        await sellAfter(() => update({ metadata: { tierFaresGhs: { VIP: '130.00', STANDARD: '110.00' } } }), 'PRICE_CHANGED');
    });
    test.each([{ row: 1 }, { col: 4 }, { tier: 'VIP' }, { status: 'BLOCKED' }])(
        'a changed cell %j keeps its ID but cannot be sold', async (change) => {
            const { layout } = w.map(4);
            Object.assign(layout[0], change);
            await sellAfter(() => draw(layout), 'SEAT_MAP_CHANGED');
        });
    test('a withdrawn counter grant stops the sale before consuming the hold', async () => {
        await sellAfter(() => w.db.businessEmployee.update({
            where: { id: seller.employee.id }, data: { permissions: [] },
        }), 'WORK_ACCESS_CHANGED');
    });
});
