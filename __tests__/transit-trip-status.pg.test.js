'use strict';

// =============================================================================
// RIDE: THE CREW'S STATUS TAPS (real PostgreSQL).
//
//   T1. The 6 a.m. coach is 20 minutes late: the trip says DELAYED with the
//       reason, the departure moves 20 minutes later and the bookings follow,
//       and every passenger is told why and when it now leaves.
//   T2. The same tap synced twice from an offline phone changes nothing and
//       tells nobody again; a smaller later estimate is shown but never
//       pulls the protected departure earlier.
//   T3. Boarding, departed, arrived, in order, each telling every passenger;
//       a stale tap (boarding after the coach left) is refused with the trip
//       as it is now; a delay on the road moves only the expected arrival.
//   T4. A departed or arrived coach takes no hold and no booking.
//   T5. Two phones tapping "departed" at once: one applies, one is refused.
//   T6. Another business cannot tap this trip.
//   T8. Arrived is refused sooner than the set minimum after the coach left
//       (admin-settable); an arrival records when the trip settles.
//
// Arrived needs the coach to have left at least
// GlobalSettings.rideArrivalMinMinutes ago (10 by default), so the journeys
// here leave half an hour before they arrive.
// =============================================================================

const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

const D = (v) => new Prisma.Decimal(String(v));

run('ride trip status taps (PostgreSQL)', () => {
    let db;
    let status;
    let holds;
    let booking;
    let seq = 0;
    const stamp = String(Date.now()).slice(-7);

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        db = new PrismaClient();
        status = require('../services/transitTripStatusService');
        holds = require('../services/transitSeatHoldService');
        booking = require('../services/transitBookingService');
    });
    afterAll(async () => { if (db) await db.$disconnect(); });

    const SEATS = ['1A', '1B', '1C', '1D'];

    async function seed({ departInMs = 2 * 3600_000 } = {}) {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        const owner = await db.user.create({ data: { username: `rs-o-${tag}`, email: `rs-o-${tag}@t.test`, password: 'x' } });
        const mother = await db.user.create({ data: { username: `rs-m-${tag}`, email: `rs-m-${tag}@t.test`, password: 'x' } });
        const student = await db.user.create({ data: { username: `rs-s-${tag}`, email: `rs-s-${tag}@t.test`, password: 'x' } });
        const biz = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Ride Status ${tag}`, bizId: `BIZ-RS-${tag}`, category: 'LOGISTICS' },
        });
        const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 4 } });
        await db.transitSeatMap.create({
            data: { vehicleId: vehicle.id, layout: SEATS.map((s, i) => ({ seatId: s, row: 1, col: i + 1, type: 'WINDOW' })), rows: 1, cols: 4 },
        });
        const departureAt = new Date(Date.now() + departInMs);
        const trip = await db.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: `Accra - Kumasi ${tag}`,
                origin: 'Accra Circle', destination: 'Kumasi Asafo', departureAt,
                arrivalAt: new Date(departureAt.getTime() + 4.5 * 3600_000),
                fareUsdc: 0, fareGhs: D('150.00'), availableSeats: 1,
            },
        });
        const book = (customerId, seatIds, st, n) => db.transitBooking.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, customerId, status: st, tripId: trip.id,
                pickupAddress: trip.origin, dropoffAddress: trip.destination, scheduledAt: departureAt,
                amountUsdc: 0, bookingRef: `TRN-RS${tag}-${n}`,
                seats: { create: seatIds.map((seatId) => ({ seatId, tripId: trip.id })) },
            },
        });
        // The mother with her two children (one booking, three seats); a student.
        const family = await book(mother.id, ['1A', '1B', '1C'], 'CONFIRMED', 1);
        const solo = await book(student.id, ['1D'], 'CONFIRMED', 2);
        return { owner, mother, student, biz, vehicle, trip, family, solo, tag };
    }

    const notes = (userId, tripId) => db.notification.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })
        .then((rows) => rows.filter((n) => n.actionPayload && n.actionPayload.tripId === tripId));
    const HALF_AN_HOUR_AGO = () => new Date(Date.now() - 30 * 60000).toISOString();
    const tap = (s, body, now) => status.applyTripStatus(db, {
        tripId: s.trip.id, businessProfileId: s.biz.id, body, actorUserId: s.owner.id, ...(now ? { now } : {}),
    });

    test('T1: 20 minutes late: the trip, its bookings and every passenger know', async () => {
        const s = await seed();
        const r = await tap(s, { status: 'DELAYED', minutes: 20, reason: 'Tyre change', eventId: `ev-${s.tag}-d1` });
        expect(r.replayed).toBe(false);
        expect(r.trip.status).toBe('DELAYED');
        const want = new Date(s.trip.departureAt.getTime() + 20 * 60000);
        expect(new Date(r.trip.departureAt).toISOString()).toBe(want.toISOString());
        expect(r.trip.metadata.delay).toMatchObject({
            reason: 'Tyre change', minutes: 20, onRoad: false,
            scheduledDepartureAt: s.trip.departureAt.toISOString(),
            expectedDepartureAt: want.toISOString(),
        });
        const moved = await db.transitBooking.findMany({ where: { tripId: s.trip.id }, select: { scheduledAt: true } });
        moved.forEach((b) => expect(b.scheduledAt.toISOString()).toBe(want.toISOString()));

        const told = await status.tellPassengers(db, r);
        expect(told).toEqual({ told: 2, failed: 0, bySms: 0, notReached: 0 });
        const [m] = await notes(s.mother.id, s.trip.id);
        expect(m.title).toBe('Running 20 min late');
        expect(m.body).toContain('running 20 minutes late: Tyre change.');
        expect(m.body).toContain(`Now leaving about ${want.toISOString().slice(11, 16)} (GMT)`);
        expect(m.actionPayload).toMatchObject({ action: 'TRANSIT_TRIP_DELAYED', bookingId: s.family.id, minutes: 20, reason: 'Tyre change' });
        expect(await notes(s.student.id, s.trip.id)).toHaveLength(1);
    });

    test('T2: a replayed tap changes nothing; a smaller estimate never pulls the departure earlier', async () => {
        const s = await seed();
        const first = await tap(s, { status: 'DELAYED', minutes: 30, reason: 'Loading luggage', eventId: `ev-${s.tag}-a` });
        await status.tellPassengers(db, first);
        const again = await tap(s, { status: 'DELAYED', minutes: 30, reason: 'Loading luggage', eventId: `ev-${s.tag}-a` });
        expect(again.replayed).toBe(true);
        expect(await status.tellPassengers(db, again)).toEqual({ told: 0, failed: 0, bySms: 0, notReached: 0 });
        expect(await notes(s.mother.id, s.trip.id)).toHaveLength(1);
        expect(again.trip.metadata.statusLog).toHaveLength(1);

        const less = await tap(s, { status: 'DELAYED', minutes: 15, reason: 'Nearly loaded', eventId: `ev-${s.tag}-b` });
        const thirty = new Date(s.trip.departureAt.getTime() + 30 * 60000).toISOString();
        expect(less.trip.metadata.delay.minutes).toBe(15);
        expect(less.trip.metadata.delay.scheduledDepartureAt).toBe(s.trip.departureAt.toISOString());
        expect(new Date(less.trip.departureAt).toISOString()).toBe(thirty);
    });

    test('T3: boarding, departed, arrived in order; a stale tap is refused; a delay on the road', async () => {
        const s = await seed();
        const b = await tap(s, { status: 'BOARDING', eventId: `ev-${s.tag}-1` });
        expect(b.trip.status).toBe('BOARDING');
        await status.tellPassengers(db, b);
        // Boarding under way stays boarding when it runs late.
        const late = await tap(s, { status: 'DELAYED', minutes: 10, reason: 'Waiting for a passenger', eventId: `ev-${s.tag}-2` });
        expect(late.trip.status).toBe('BOARDING');
        const dep = await tap(s, { status: 'DEPARTED', eventId: `ev-${s.tag}-3`, at: HALF_AN_HOUR_AGO() });
        expect(dep.trip.status).toBe('DEPARTED');
        expect(dep.trip.metadata.departedAt).toBeTruthy();
        await status.tellPassengers(db, dep);

        await expect(tap(s, { status: 'BOARDING', eventId: `ev-${s.tag}-4` })).rejects.toMatchObject({
            code: 'STATUS_NOT_ALLOWED', httpStatus: 409, trip: { id: s.trip.id, status: 'DEPARTED' },
        });

        const before = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
        const road = await tap(s, { status: 'DELAYED', minutes: 25, reason: 'Traffic at Nkawkaw', eventId: `ev-${s.tag}-5` });
        expect(road.trip.status).toBe('DEPARTED');
        expect(new Date(road.trip.departureAt).toISOString()).toBe(before.departureAt.toISOString());
        expect(road.trip.metadata.delay).toMatchObject({ onRoad: true, minutes: 25 });
        expect(road.trip.metadata.delay.expectedArrivalAt).toBeTruthy();
        const roadNote = await status.tellPassengers(db, road);
        expect(roadNote.told).toBe(2);

        const arr = await tap(s, { status: 'ARRIVED', eventId: `ev-${s.tag}-6` });
        expect(arr.trip.status).toBe('ARRIVED');
        await status.tellPassengers(db, arr);
        const titles = (await notes(s.mother.id, s.trip.id)).map((n) => n.title);
        expect(titles).toEqual(['Boarding now', 'Your coach has left', 'Running 25 min late', 'Arrived']);
        const body = (await notes(s.mother.id, s.trip.id))[2].body;
        expect(body).toContain('Now expected at Kumasi Asafo about');
    });

    test('T4: a coach that has left or arrived takes no hold and no booking', async () => {
        const s = await seed();
        await db.transitBookingSeat.deleteMany({ where: { bookingId: s.solo.id } });
        await tap(s, { status: 'DEPARTED', at: HALF_AN_HOUR_AGO() });
        await expect(holds.holdSeats(db, { tripId: s.trip.id, customerId: s.student.id, seatIds: ['1D'] }))
            .rejects.toMatchObject({ httpStatus: 409 });
        await tap(s, { status: 'ARRIVED' });
        await expect(booking.bookSeats(db, { tripId: s.trip.id, customerId: s.student.id, seatIds: ['1D'] }))
            .rejects.toThrow();
        expect(await db.transitBookingSeat.count({ where: { tripId: s.trip.id, seatId: '1D' } })).toBe(0);
    });

    test('T5: two phones tap departed at once: one applies, one is refused', async () => {
        const s = await seed();
        const results = await Promise.allSettled([
            tap(s, { status: 'DEPARTED', eventId: `ev-${s.tag}-p1` }),
            tap(s, { status: 'DEPARTED', eventId: `ev-${s.tag}-p2` }),
        ]);
        const ok = results.filter((x) => x.status === 'fulfilled');
        const refused = results.filter((x) => x.status === 'rejected');
        expect(ok).toHaveLength(1);
        expect(refused).toHaveLength(1);
        expect(refused[0].reason.code).toBe('STATUS_NOT_ALLOWED');
        const trip = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
        expect(trip.metadata.statusLog.filter((e) => e.event === 'DEPARTED')).toHaveLength(1);
    });

    test('T6: another business cannot tap this trip', async () => {
        const s = await seed();
        const other = await seed();
        await expect(status.applyTripStatus(db, {
            tripId: s.trip.id, businessProfileId: other.biz.id, body: { status: 'DEPARTED' },
        })).rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 });
        expect((await db.transitTrip.findUnique({ where: { id: s.trip.id } })).status).toBe('SCHEDULED');
    });

    test('T7: the mother\'s My trips shows the delay, then that the coach has left', async () => {
        const s = await seed();
        await tap(s, { status: 'DELAYED', minutes: 20, reason: 'Tyre change', eventId: `ev-${s.tag}-j1` });
        const { listBookings } = require('../controllers/transitController');
        const mine = async () => {
            let body;
            const res = { status: () => res, json: (b) => { body = b; return res; } };
            await listBookings({ app: { get: () => db }, user: { id: s.mother.id }, query: {} }, res);
            return body.bookings.find((b) => b.id === s.family.id).journey;
        };
        const late = await mine();
        expect(late).toMatchObject({
            tripId: s.trip.id, status: 'DELAYED',
            delay: { minutes: 20, reason: 'Tyre change', onRoad: false },
        });
        expect(late.delay.expectedDepartureAt).toBe(late.departureAt);

        await tap(s, { status: 'DEPARTED', eventId: `ev-${s.tag}-j2`, at: HALF_AN_HOUR_AGO() });
        const left = await mine();
        expect(left.status).toBe('DEPARTED');
        expect(left.departedAt).toEqual(expect.any(String));

        await tap(s, { status: 'ARRIVED', eventId: `ev-${s.tag}-j3` });
        const done = await mine();
        expect(done).toMatchObject({ status: 'ARRIVED', delay: null });
        expect(done.arrivedAt).toEqual(expect.any(String));
    });
    test('T8: arrived too soon after leaving is refused; the minimum and the settle wait are admin-settable', async () => {
        const gs = await db.globalSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
        const previous = { min: gs.rideArrivalMinMinutes, delay: gs.rideSettleDelayMinutes };
        expect(previous).toEqual({ min: 10, delay: 60 });
        try {
            const s = await seed();
            const leftAt = new Date(Date.now() - 5 * 60000);
            await tap(s, { status: 'DEPARTED', eventId: `ev-${s.tag}-m1`, at: leftAt.toISOString() });
            const tooSoon = await tap(s, { status: 'ARRIVED', eventId: `ev-${s.tag}-m2` }).catch((e) => e);
            expect(tooSoon).toMatchObject({ code: 'ARRIVED_TOO_SOON', httpStatus: 409, trip: { id: s.trip.id, status: 'DEPARTED' } });
            expect(tooSoon.earliestAt).toBe(new Date(leftAt.getTime() + 10 * 60000).toISOString());
            const still = await db.transitTrip.findUnique({ where: { id: s.trip.id } });
            expect(still.status).toBe('DEPARTED');
            expect(still.metadata.statusLog.map((e) => e.event)).toEqual(['DEPARTED']);

            await db.globalSettings.update({ where: { id: 1 }, data: { rideArrivalMinMinutes: 3, rideSettleDelayMinutes: 15 } });
            const arr = await tap(s, { status: 'ARRIVED', eventId: `ev-${s.tag}-m3` });
            expect(arr.trip.status).toBe('ARRIVED');
            const arrivedAt = new Date(arr.trip.metadata.arrivedAt).getTime();
            expect(new Date(arr.trip.metadata.settleAfter).getTime()).toBe(arrivedAt + 15 * 60000);
        } finally {
            await db.globalSettings.update({ where: { id: 1 }, data: { rideArrivalMinMinutes: previous.min, rideSettleDelayMinutes: previous.delay } });
        }
    });
});
