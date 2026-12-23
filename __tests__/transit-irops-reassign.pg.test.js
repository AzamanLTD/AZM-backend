'use strict';

// =============================================================================
// Trip reassignment on the real schema (services/transitTripReassign).
//
// transit-irops-reassign.test.js checks the rules with Prisma stubbed. Here
// the same transaction runs on PostgreSQL: the queries are accepted, seat
// rows really move under the (tripId, seatId) constraint, bookings carry the
// new vehicle, both seat counters are right, and a refused reassignment
// leaves every row as it was.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('trip reassignment (PostgreSQL)', () => {
    let prisma;
    let reassignTripTx;

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        ({ reassignTripTx } = require('../services/transitTripReassign'));
    });

    afterAll(async () => { await prisma.$disconnect(); });

    afterEach(async () => {
        await prisma.$executeRawUnsafe(
            'TRUNCATE TABLE "User", "BusinessProfile", "BusinessProduct", "TransitVehicle", ' +
            '"TransitTrip", "TransitSeatMap", "TransitBooking", "TransitBookingSeat", "CargoParcel" RESTART IDENTITY CASCADE'
        );
    }, 15000);

    const cell = (seatId, tier) => ({ seatId, row: 1, col: 1, type: 'WINDOW', ...(tier ? { tier } : {}) });
    let refN = 0;

    async function seed({ targetLayout }) {
        const { biz } = await seedBusiness(prisma);
        const customer = await seedUser(prisma);
        const oldBus = await prisma.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'VAN', capacity: 4 } });
        const newBus = await prisma.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'VAN', capacity: 4 } });
        await prisma.transitSeatMap.create({ data: { vehicleId: oldBus.id, layout: [cell('1A', 'VIP'), cell('2A'), cell('2B'), cell('3A')], rows: 3, cols: 2 } });
        if (targetLayout) {
            await prisma.transitSeatMap.create({ data: { vehicleId: newBus.id, layout: targetLayout, rows: 3, cols: 2 } });
        }
        const departureAt = new Date(Date.now() + 2 * 864e5);
        const trip = await prisma.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: oldBus.id, routeName: 'Accra - Ho', origin: 'Accra', destination: 'Ho',
                departureAt, fareUsdc: 10, availableSeats: 1, status: 'SCHEDULED',
            },
        });
        const booking = async (status, seats) => {
            const b = await prisma.transitBooking.create({
                data: {
                    businessProfileId: biz.id, vehicleId: oldBus.id, customerId: customer.id, tripId: trip.id, status,
                    pickupAddress: 'Accra', dropoffAddress: 'Ho', amountUsdc: 10 * seats.length, bookingRef: `TRN-REASSIGN-${++refN}`,
                    scheduledAt: departureAt,
                },
            });
            await prisma.transitBookingSeat.createMany({ data: seats.map((seatId) => ({ bookingId: b.id, tripId: trip.id, seatId })) });
            return b;
        };
        const paid = await booking('CONFIRMED', ['1A', '2A']);
        const hold = await booking('PENDING', ['2B']);
        await prisma.cargoParcel.create({
            data: {
                transitTripId: trip.id, businessProfileId: biz.id, senderName: 'A', senderPhone: '1', receiverName: 'B', receiverPhone: '2',
                description: 'Box', weightKg: 1, priceUsdc: 1,
            },
        });
        return { biz, oldBus, newBus, trip, paid, hold };
    }

    const reassign = (s) => prisma.$transaction((tx) => reassignTripTx(tx, {
        businessProfileId: s.biz.id, sourceTripId: s.trip.id, targetVehicle: s.newBus, reason: 'Breakdown',
    }));

    test('seats, bookings (PENDING too), vehicle and both counters move together', async () => {
        const s = await seed({ targetLayout: [cell('1A', 'VIP'), cell('2A'), cell('4A'), cell('4B'), cell('5A')] });
        const out = await reassign(s);

        const seats = await prisma.transitBookingSeat.findMany({ orderBy: { seatId: 'asc' } });
        expect(seats.every((r) => r.tripId === out.newTrip.id)).toBe(true);
        // 1A and 2A exist in the same tier; 2B does not, so the hold gets 4A.
        expect(seats.map((r) => r.seatId)).toEqual(['1A', '2A', '4A']);
        expect(out.seatChanges).toEqual([{ bookingId: s.hold.id, from: '2B', to: '4A', tier: 'STANDARD' }]);

        const bookings = await prisma.transitBooking.findMany();
        expect(bookings.every((b) => b.tripId === out.newTrip.id && b.vehicleId === s.newBus.id)).toBe(true);
        expect(bookings.find((b) => b.id === s.hold.id).status).toBe('PENDING');

        const source = await prisma.transitTrip.findUnique({ where: { id: s.trip.id } });
        const replacement = await prisma.transitTrip.findUnique({ where: { id: out.newTrip.id } });
        expect(source).toMatchObject({ status: 'CANCELLED', availableSeats: 4 });
        // The replacement goes on as the source was: here, still scheduled.
        expect(replacement).toMatchObject({ status: 'SCHEDULED', vehicleId: s.newBus.id, availableSeats: 2 });
        expect(replacement.departureAt.getTime()).toBe(s.trip.departureAt.getTime());
        expect((await prisma.cargoParcel.findFirst()).transitTripId).toBe(out.newTrip.id);
        expect(out.cargoCount).toBe(1);
    });

    test('a coach already boarding or running late stays so on its replacement, with the delay passengers were told', async () => {
        for (const [status, meta] of [
            ['BOARDING', { boardingAt: '2026-12-24T05:40:00.000Z' }],
            ['DELAYED', { delay: { minutes: 20, reason: 'Tyre change', onRoad: false } }],
        ]) {
            // eslint-disable-next-line no-await-in-loop
            const s = await seed({ targetLayout: [cell('1A', 'VIP'), cell('2A'), cell('4A'), cell('4B'), cell('5A')] });
            // eslint-disable-next-line no-await-in-loop
            await prisma.transitTrip.update({ where: { id: s.trip.id }, data: { status, metadata: meta } });
            // eslint-disable-next-line no-await-in-loop
            const out = await reassign(s);
            // eslint-disable-next-line no-await-in-loop
            const replacement = await prisma.transitTrip.findUnique({ where: { id: out.newTrip.id } });
            expect(replacement.status).toBe(status);
            expect(replacement.metadata).toMatchObject({ ...meta, replacementFor: s.trip.id });
        }
    });

    test('no free seat of the tier: refused, nothing changed', async () => {
        const s = await seed({ targetLayout: [cell('1A'), cell('2A'), cell('2B'), cell('3A')] });
        await expect(reassign(s)).rejects.toMatchObject({ code: 'SEAT_TIER_UNAVAILABLE' });

        expect(await prisma.transitTrip.count()).toBe(1);
        expect(await prisma.transitTrip.findUnique({ where: { id: s.trip.id } })).toMatchObject({ status: 'SCHEDULED', availableSeats: 1 });
        const seats = await prisma.transitBookingSeat.findMany();
        expect(seats.every((r) => r.tripId === s.trip.id)).toBe(true);
        const bookings = await prisma.transitBooking.findMany();
        expect(bookings.every((b) => b.tripId === s.trip.id && b.vehicleId === s.oldBus.id)).toBe(true);
    });

    // Needs two database connections: one holds the reassignment open while
    // the other tries to save the seat map (CI's PostgreSQL; a one-session
    // local shim cannot run it).
    const twoSessions = !/connection_limit=1(?![0-9])/.test(url || '');
    (twoSessions ? test : test.skip)('a seat-map save racing a reassignment waits, then refuses to drop the moved seats', async () => {
        const { saveVehicleSeatMap } = require('../services/transitSeatLayout');
        const s = await seed({ targetLayout: [cell('1A', 'VIP'), cell('2A'), cell('4A'), cell('4B'), cell('5A')] });
        let release;
        const gate = new Promise((r) => { release = r; });
        let reassigned;
        const inFlight = prisma.$transaction(async (tx) => {
            reassigned = await reassignTripTx(tx, {
                businessProfileId: s.biz.id, sourceTripId: s.trip.id, targetVehicle: s.newBus, reason: 'Breakdown',
            });
            await gate;
        }, { timeout: 20000 });
        // Let the reassignment take the seat-map row first.
        while (!reassigned) await new Promise((r) => setTimeout(r, 25));

        // The operator removes 1A from the replacement bus at the same moment.
        let settled = false;
        const save = saveVehicleSeatMap(prisma, {
            vehicleId: s.newBus.id, layout: [cell('2A'), cell('4A'), cell('4B'), cell('5A')], rows: 3, cols: 2,
        }).then((v) => { settled = true; return v; }, (e) => { settled = true; throw e; });
        await new Promise((r) => setTimeout(r, 400));
        expect(settled).toBe(false); // waiting on the reassignment

        release();
        await inFlight;
        await expect(save).rejects.toMatchObject({ code: 'SEAT_MAP_BOOKED_SEATS' });
        const map = await prisma.transitSeatMap.findUnique({ where: { vehicleId: s.newBus.id } });
        expect(map.layout.map((c) => c.seatId)).toContain('1A');
    }, 30000);

    test('a cancelled trip is not reassigned again', async () => {
        const s = await seed({ targetLayout: [cell('1A', 'VIP'), cell('2A'), cell('2B')] });
        await reassign(s);
        await expect(reassign(s)).rejects.toMatchObject({ code: 'TRIP_NOT_REASSIGNABLE' });
        expect(await prisma.transitTrip.count()).toBe(2);
    });
});
