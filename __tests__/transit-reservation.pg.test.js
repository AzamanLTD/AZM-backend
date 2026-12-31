'use strict';

// =============================================================================
// RIDE: RESERVE SEATS, PAY THE OPERATOR DIRECTLY (real PostgreSQL, real routes).
//
//   V1. An account with no password it knows (joined with Google) reserves
//       without a second factor; a password an older app still sends is not
//       stored. The answer says until when the seats are kept, and that
//       nothing is paid.
//   V2. The window: the business's own hold, never past the cutoff before
//       departure; a coach leaving too soon is refused with nothing written;
//       a departure moved earlier shortens the hold.
//   V3. The cap: requests sent together never pass it together, on one trip
//       and across trips; giving up seats again and again is refused.
//   V4. The operator is told (their feed and a notice), sees the reservation,
//       and confirms it as paid to them: audited once, never an Azaman
//       payment, and the passenger is told.
//   V5. Kept without payment stays unpaid everywhere, and can be recorded as
//       paid later.
//   V6. Refusals: another business, one's own reservation, a released one, a
//       booking paid in the app. Confirm against release has one winner.
//   V7. The passenger is reminded once, then the worker releases the seats and
//       tells both sides.
//   V8. Wallet pay keeps every gate: second factor and key.
//   V9. A banned account cannot reserve; an owner cannot reserve on their own
//       coach.
//   V10. A fare taken after boarding is recorded, also once the trip ended; it
//        never moves the passenger back to "confirmed".
//   V11. Staff with the counter right release unpaid seats, under their own
//        name; a seat with a recorded payment stays.
// =============================================================================

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const HOUR = 3600_000;
const MIN = 60_000;

run('reserve seats and pay the operator (PostgreSQL)', () => {
    let prisma;
    let app;
    let settings;
    let reservations;
    let Worker;
    const notices = [];
    const notify = { sendNotification: async (n) => { notices.push(n); return { id: `n${notices.length}` }; } };

    const truncate = () => prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "User", "BusinessProfile", "TransitVehicle", "TransitTrip", "TransitSeatMap", '
        + '"TransitBooking", "TransitBookingSeat", "Ticket", "SmartEscrow", "FinancialOperation", "AuditLog", '
        + '"BusinessNotification", "OrderExpirySetting" RESTART IDENTITY CASCADE',
    );

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        settings = require('../services/orderExpirySettingsService');
        reservations = require('../services/transitReservationService');
        Worker = require('../workers/transitBookingExpiryWorker');
        app = express();
        app.use(express.json());
        app.set('prisma', prisma);
        app.set('notificationService', notify);
        app.use('/api/marketplace', require('../routes/marketplaceRoutes'));
        app.use('/api/transit', require('../routes/transitRoutes'));
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
    });
    afterAll(async () => { if (prisma) { await truncate(); await prisma.$disconnect(); } });
    beforeEach(async () => { await truncate(); notices.length = 0; }, 20000);

    const SEATS = ['1A', '1B', '1C', '1D', '2A', '2B', '2C', '2D'];
    const makeTrip = async (biz, departInMs = 48 * HOUR, seats = SEATS) => {
        const vehicle = await prisma.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: seats.length } });
        await prisma.transitSeatMap.create({
            data: { vehicleId: vehicle.id, rows: Math.ceil(seats.length / 4), cols: Math.min(seats.length, 4), layout: seats.map((s, i) => ({ seatId: s, row: i < 4 ? 1 : 2, col: (i % 4) + 1, type: 'WINDOW' })) },
        });
        return prisma.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: 'Accra - Kumasi', origin: 'Accra', destination: 'Kumasi',
                departureAt: new Date(Date.now() + departInMs), fareUsdc: 0, fareGhs: '150.00', availableSeats: seats.length,
            },
        });
    };
    const seed = async (departInMs, seats) => {
        const { owner, biz } = await seedBusiness(prisma, { owner: { availableBalance: 0 } });
        const ama = await seedUser(prisma, { availableBalance: 0, displayName: 'Ama Owusu', googleId: `g-${owner.id}` });
        return { owner, biz, ama, trip: await makeTrip(biz, departInMs, seats) };
    };
    const as = (user) => `Bearer ${jwt.sign({ id: user.id, username: user.username, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
    const reserve = (user, tripId, seatIds, extra = {}, headers = {}) => request(app)
        .post(`/api/marketplace/transit/trips/${tripId}/book`).set('Authorization', as(user)).set(headers).send({ seatIds, ...extra });
    const confirm = (user, id, body) => request(app)
        .post(`/api/business-os/transit/reservations/${id}/confirm`).set('Authorization', as(user)).send(body);
    const bookingOf = (id) => prisma.transitBooking.findUnique({ where: { id }, include: { seats: true } });
    // The notices follow the response.
    const until = async (fn) => {
        for (let i = 0; i < 100; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            if (await fn()) return;
            // eslint-disable-next-line no-await-in-loop
            await new Promise((r) => { setTimeout(r, 20); });
        }
        throw new Error('timed out');
    };
    const noticeFor = async (userId, type) => {
        await until(() => notices.some((n) => n.userId === userId && n.actionPayload.type === type));
        return notices.find((n) => n.userId === userId && n.actionPayload.type === type);
    };

    test('V1. a Google account reserves without a second factor, and nothing is called paid', async () => {
        const { ama, trip } = await seed();
        const before = Date.now();
        const key = { 'Idempotency-Key': 'key-V1' };
        const res = await reserve(ama, trip.id, ['1A', '1B'], { password: 'typed-into-an-older-app' }, key);
        expect(res.status).toBe(201);
        expect(res.body.booking.status).toBe('PENDING');
        expect(res.body.paid).toBe(false);
        expect(res.body.payment).toBeUndefined();
        expect(res.body.totalFareGhs).toBe('300.00');
        expect(res.body.heldUntil).toBe(res.body.booking.expiresAt);
        const held = new Date(res.body.heldUntil).getTime() - before;
        expect(held).toBeGreaterThan(4 * HOUR - MIN);
        expect(held).toBeLessThan(4 * HOUR + MIN);
        // The same request without the password is the same request.
        const again = await reserve(ama, trip.id, ['1A', '1B'], {}, key);
        expect(again.status).toBe(201);
        expect(again.text).toBe(res.text);
        expect(await prisma.transitBooking.count()).toBe(1);

        const mine = await request(app).get('/api/transit/bookings').set('Authorization', as(ama));
        expect(mine.body.bookings[0].payment).toBe('UNPAID');
    });

    test('two travellers race for the last seat and the winner retries after losing the answer', async () => {
        const { ama, trip } = await seed(48 * HOUR, ['1A']);
        const other = await seedUser(prisma, { displayName: 'Esi', googleId: `g-other-${ama.id}` });
        const attempt = (user) => reserve(user, trip.id, ['1A'], {}, { 'Idempotency-Key': `last-seat-${user.id}` });
        const guests = [ama, other];
        const replies = await Promise.all(guests.map(attempt));
        expect(replies.map(r => r.status).sort()).toEqual([201, 409]);
        const winner = replies.findIndex(r => r.status === 201);
        expect(['SEATS_TAKEN', 'TRIP_UNAVAILABLE']).toContain(replies[1 - winner].body.code);
        const late = await reserve(guests[1 - winner], trip.id, ['1A']);
        expect([late.status, late.body.code]).toEqual([409, 'SEATS_TAKEN']);
        const again = await attempt(guests[winner]);
        expect(again.status).toBe(201);
        expect(again.body.booking.id).toBe(replies[winner].body.booking.id);
        expect(await prisma.transitBooking.count({ where: { tripId: trip.id } })).toBe(1);
        expect((await prisma.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(0);
    });

    test('V2. the window follows the business setting, the cutoff and a moved departure', async () => {
        const { ama, biz, trip } = await seed();
        await settings.setWindow(prisma, { key: 'ride.reserveHoldMinutes', minutes: 60, businessProfileId: biz.id });
        const one = await reserve(ama, trip.id, ['1A']);
        expect(Math.abs(new Date(one.body.heldUntil) - Date.now() - HOUR)).toBeLessThan(MIN);

        await settings.setWindow(prisma, { key: 'ride.reserveHoldMinutes', minutes: 600, businessProfileId: biz.id });
        const near = await makeTrip(biz, 5 * HOUR);
        const two = await reserve(ama, near.id, ['1A']);
        expect(new Date(two.body.heldUntil).getTime()).toBe(near.departureAt.getTime() - 2 * HOUR);

        const { _rescheduleTripBookingsTx } = require('../services/transitBookingService');
        const earlier = new Date(Date.now() + 3 * HOUR);
        await prisma.$transaction((tx) => _rescheduleTripBookingsTx(tx, { tripId: near.id, departureAt: earlier }));
        expect((await bookingOf(two.body.booking.id)).expiresAt.getTime()).toBe(earlier.getTime() - 2 * HOUR);

        const leaving = await makeTrip(biz, 15 * MIN);
        const late = await reserve(ama, leaving.id, ['1A']);
        expect(late.status).toBe(409);
        expect(late.body.code).toBe('TOO_LATE_TO_RESERVE');
        expect(await prisma.transitBooking.count({ where: { tripId: leaving.id } })).toBe(0);
    });

    test('V3. the cap holds for requests sent together', async () => {
        const { ama, biz, trip } = await seed();
        const results = await Promise.all(SEATS.map((s) => reserve(ama, trip.id, [s])));
        expect(results.filter((r) => r.status === 201)).toHaveLength(4);
        const refused = results.filter((r) => r.status !== 201);
        expect(refused.every((r) => r.status === 409 && r.body.code === 'RESERVATION_SEAT_LIMIT')).toBe(true);
        expect(await prisma.transitBookingSeat.count({ where: { tripId: trip.id } })).toBe(4);
        expect((await prisma.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(4);

        const others = [];
        for (let i = 0; i < 4; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            others.push(await makeTrip(biz));
        }
        const across = await Promise.all(others.map((t) => reserve(ama, t.id, ['1A'])));
        expect(across.filter((r) => r.status === 201)).toHaveLength(2);
        expect(across.filter((r) => r.body.code === 'RESERVATION_LIMIT')).toHaveLength(2);

        // Another passenger is not affected.
        const kofi = await seedUser(prisma, { availableBalance: 0 });
        expect((await reserve(kofi, trip.id, [(await prisma.transitBookingSeat.findMany({ where: { tripId: trip.id } }))
            .reduce((free, s) => free.filter((x) => x !== s.seatId), SEATS)[0]])).status).toBe(201);
    });

    test('V3b. reserving and giving up over and over is refused', async () => {
        const { ama, trip } = await seed();
        for (let i = 0; i < 3; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            const r = await reserve(ama, trip.id, ['1A']);
            expect(r.status).toBe(201);
            // eslint-disable-next-line no-await-in-loop
            await request(app).delete(`/api/marketplace/transit/bookings/${r.body.booking.id}`).set('Authorization', as(ama)).expect(200);
        }
        const res = await reserve(ama, trip.id, ['1A']);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('RESERVED_TOO_OFTEN');
    });

    test('V4. the operator is told, sees it and confirms the payment they took', async () => {
        const { owner, biz, ama, trip } = await seed();
        const id = (await reserve(ama, trip.id, ['1A', '1B'])).body.booking.id;

        const told = await noticeFor(owner.id, 'TRANSIT_BOOKING_NEW');
        expect(told).toMatchObject({
            category: 'STOREFRONT', actorId: ama.id,
            actionPayload: { route: '/business/notifications', action: 'VIEW_BUSINESS_ORDER', bookingId: id, tripId: trip.id },
        });
        expect(told.body).toContain('seats 1A, 1B');
        expect(told.body).toContain('GH₵300.00');
        const row = await prisma.businessNotification.findFirst({ where: { businessProfileId: biz.id } });
        expect(row).toMatchObject({ type: 'TRANSIT_BOOKING_NEW', metadata: { bookingId: id, tripId: trip.id } });

        const list = await request(app).get('/api/business-os/transit/reservations').set('Authorization', as(owner));
        expect(list.status).toBe(200);
        expect(list.body.reservations).toHaveLength(1);
        expect(list.body.reservations[0]).toMatchObject({
            id, payment: 'UNPAID', amountGhs: '300.00', overdue: false, passenger: { name: 'Ama Owusu' },
        });
        expect(JSON.stringify(list.body)).not.toMatch(/usdc/i);

        expect((await confirm(owner, id, {})).body.code).toBe('PAID_REQUIRED');
        expect((await confirm(owner, id, { paid: true })).body.code).toBe('METHOD_REQUIRED');
        const both = await Promise.all([confirm(owner, id, { paid: true, method: 'MOMO' }), confirm(owner, id, { paid: true, method: 'MOMO' })]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(both.filter((r) => r.body.confirmed)).toHaveLength(1);
        expect(both[0].body).toMatchObject({ payment: 'PAID_DIRECT', booking: { id, status: 'CONFIRMED' } });

        const b = await bookingOf(id);
        expect(b).toMatchObject({ status: 'CONFIRMED', escrowId: null });
        expect(b.metadata.directPayment).toMatchObject({ method: 'MOMO', by: owner.id, amountGhs: '300.00' });
        const audits = await prisma.auditLog.findMany({ where: { targetId: id } });
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ actorId: owner.id, action: 'TRANSIT_RESERVATION_CONFIRMED', targetType: 'TRANSIT_BOOKING' });
        expect(await prisma.smartEscrow.count()).toBe(0);

        const heard = await noticeFor(ama.id, 'TRANSIT_BOOKING_CONFIRMED');
        expect(heard.actionPayload).toMatchObject({ route: '/bookings?tab=trips', action: 'OPEN_TRANSIT_TRIPS', bookingId: id });
        expect(heard.body).toContain('recorded your payment of GH₵300.00');
        const mine = await request(app).get('/api/transit/bookings').set('Authorization', as(ama));
        expect(mine.body.bookings[0].payment).toBe('PAID_DIRECT');
        const report = await require('../services/transitTripSettlement').tripReport(prisma, { tripId: trip.id, businessProfileId: biz.id });
        expect(report.direct).toMatchObject({ currency: 'GHS', paid: expect.anything() });
    });

    test('V5. kept without payment stays unpaid, and is recorded as paid later', async () => {
        const { owner, ama, trip } = await seed();
        const id = (await reserve(ama, trip.id, ['1A'])).body.booking.id;
        const kept = await request(app).patch(`/api/transit/bookings/${id}/status`).set('Authorization', as(owner)).send({ status: 'CONFIRMED' });
        expect(kept.status).toBe(200);
        expect((await bookingOf(id)).metadata.directPayment).toBeUndefined();
        expect((await noticeFor(ama.id, 'TRANSIT_BOOKING_CONFIRMED')).body).toContain('You still pay the operator directly: GH₵150.00');
        const mine = await request(app).get('/api/transit/bookings').set('Authorization', as(ama));
        expect(mine.body.bookings[0].payment).toBe('UNPAID');

        const paid = await confirm(owner, id, { paid: true, method: 'CASH' });
        expect(paid.body).toMatchObject({ payment: 'PAID_DIRECT', confirmed: false, paymentRecorded: true });
        expect((await prisma.auditLog.findMany({ where: { targetId: id }, orderBy: { createdAt: 'asc' } })).map((a) => a.action))
            .toEqual(['TRANSIT_RESERVATION_CONFIRMED', 'TRANSIT_DIRECT_PAYMENT_RECORDED']);
    });

    test('V6. what cannot be confirmed, and confirm against release', async () => {
        const { owner, biz, ama, trip } = await seed();
        const id = (await reserve(ama, trip.id, ['1A'])).body.booking.id;
        const other = await seedBusiness(prisma, { owner: { availableBalance: 0 } });
        expect((await confirm(other.owner, id, { paid: true, method: 'CASH' })).status).toBe(404);
        expect((await confirm(ama, id, { paid: true, method: 'CASH' })).status).toBe(403);
        // Someone who works for the operator and reserved for themselves.
        await expect(reservations.confirmReservation(prisma, {
            bookingId: id, businessProfileId: biz.id, actorUserId: ama.id, paid: true, method: 'CASH',
        })).rejects.toMatchObject({ code: 'OWN_RESERVATION', httpStatus: 403 });

        const { cancelTransitBooking } = require('../services/transitBookingService');
        const settled = await Promise.allSettled([
            confirm(owner, id, { paid: true, method: 'CASH' }),
            cancelTransitBooking(prisma, { bookingId: id, cancelledBy: ama.id, onlyFromStatuses: ['PENDING'] }),
        ]);
        const confirmed = settled[0].value.status === 200;
        expect(confirmed).toBe(settled[1].status === 'rejected');
        const b = await bookingOf(id);
        expect(b.status).toBe(confirmed ? 'CONFIRMED' : 'CANCELLED');
        expect(b.seats).toHaveLength(confirmed ? 1 : 0);

        const gone = (await reserve(ama, trip.id, ['1B'])).body.booking.id;
        await cancelTransitBooking(prisma, { bookingId: gone, cancelledBy: ama.id });
        const refused = await confirm(owner, gone, { paid: true, method: 'CASH' });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('RESERVATION_RELEASED');
        expect((await bookingOf(gone)).status).toBe('CANCELLED');
    });

    test('V7. one reminder, then the seats go back on sale and both sides hear', async () => {
        const { owner, ama, trip } = await seed();
        const id = (await reserve(ama, trip.id, ['1A'])).body.booking.id;
        await noticeFor(owner.id, 'TRANSIT_BOOKING_NEW');
        const worker = new Worker(prisma, { to: () => ({ emit: () => {} }) }, notify);
        const tick = () => worker._tick();
        await prisma.transitBooking.update({
            where: { id }, data: { createdAt: new Date(Date.now() - 4 * HOUR), expiresAt: new Date(Date.now() + 20 * MIN) },
        });
        await tick();
        await tick();
        const ending = notices.filter((n) => n.actionPayload.type === 'TRANSIT_RESERVATION_ENDING');
        expect(ending).toHaveLength(1);
        expect(ending[0]).toMatchObject({ userId: ama.id, actionPayload: { action: 'OPEN_TRANSIT_TRIPS' } });
        expect((await bookingOf(id)).status).toBe('PENDING');

        await prisma.transitBooking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 30 * MIN) } });
        await tick();
        expect((await bookingOf(id)).status).toBe('CANCELLED');
        expect((await prisma.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats).toBe(8);
        const released = notices.filter((n) => n.actionPayload.type === 'BOOKING_RELEASED');
        expect(released.map((n) => n.userId).sort()).toEqual([owner.id, ama.id].sort());
        expect(released.find((n) => n.userId === ama.id).actionPayload).toMatchObject({ route: '/bookings?tab=trips', action: 'OPEN_TRANSIT_TRIPS' });
    });

    test('V8. wallet pay still asks for the key and the second factor', async () => {
        const { ama, trip } = await seed();
        const pay = { payWith: 'WALLET', expectedTotalGhs: '150.00' };
        const noKey = await reserve(ama, trip.id, ['1A'], pay);
        expect(noKey.status).toBe(400);
        expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
        const noFactor = await reserve(ama, trip.id, ['1A'], pay, { 'Idempotency-Key': 'key-V8' });
        expect(noFactor.status).toBe(401);
        expect(noFactor.body.code).toBe('PASSWORD_REQUIRED');
        expect(await prisma.transitBooking.count()).toBe(0);
        // The reservation rules are not the wallet's: no reservation settings are asked for.
        const { bookSeats } = require('../services/transitBookingService');
        await expect(bookSeats(prisma, { tripId: trip.id, customerId: ama.id, seatIds: SEATS.slice(0, 6), ...pay }))
            .rejects.not.toMatchObject({ code: 'RESERVATION_SEAT_LIMIT' });
    });

    test('V9. a banned account and the coach\'s own owner cannot reserve', async () => {
        const { owner, ama, trip } = await seed();
        await prisma.user.update({ where: { id: ama.id }, data: { banStatus: 'BANNED_INDEF' } });
        const banned = await reserve(ama, trip.id, ['1A']);
        expect(banned.status).toBe(403);
        const own = await reserve(owner, trip.id, ['1A']);
        expect(own.status).toBe(409);
        expect(own.body.code).toBe('OWN_TRIP');
        expect(await prisma.transitBooking.count()).toBe(0);
    });

    test('V10. a fare taken after boarding is recorded', async () => {
        const { owner, ama, trip } = await seed();
        const id = (await reserve(ama, trip.id, ['1A'])).body.booking.id;
        await confirm(owner, id, { paid: false });
        for (const [status, tripStatus] of [['IN_PROGRESS', 'DEPARTED'], ['COMPLETED', 'COMPLETED']]) {
            await prisma.transitBooking.update({ where: { id }, data: { status, metadata: { boarding: { method: 'MANUAL' } } } });
            await prisma.transitTrip.update({ where: { id: trip.id }, data: { status: tripStatus } });
            const again = await confirm(owner, id, { paid: false });
            expect(again.status).toBe(409);
            expect(again.body.code).toBe('NOT_CONFIRMABLE');
            const paid = await confirm(owner, id, { paid: true, method: 'MOMO' });
            expect(paid.status).toBe(200);
            expect(paid.body).toMatchObject({ payment: 'PAID_DIRECT', confirmed: false, paymentRecorded: true, booking: { status } });
            const b = await bookingOf(id);
            expect(b.status).toBe(status);
            expect(b.metadata).toMatchObject({ boarding: { method: 'MANUAL' }, directPayment: { method: 'MOMO', amountGhs: '150.00', by: owner.id } });
        }
        await prisma.transitBooking.update({ where: { id }, data: { status: 'NO_SHOW', metadata: {} } });
        expect((await confirm(owner, id, { paid: true, method: 'CASH' })).status).toBe(409);
    });

    test('a receipt recorded after review rules out a whole-fare sale and a silent release', async () => {
        const { owner, biz, ama, trip } = await seed();
        const id = (await reserve(ama, trip.id, ['1A'])).body.booking.id;
        expect((await confirm(owner, id, { paid: false })).status).toBe(200);
        const original = await prisma.transitBooking.findUnique({ where: { id } });
        await prisma.outsidePayment.create({ data: {
            billId: id, kind: 'SEAT', business: biz.id, payer: ama.id, owner: owner.id,
            amount: original.amountGhs, status: 'PROBLEM', received: '5.37',
        } });
        const paid = await confirm(owner, id, { paid: true, method: 'CASH' });
        expect([paid.status, paid.body.code]).toEqual([409, 'SEAT_PAYMENT_REVIEW']);
        const released = await request(app).post(`/api/business-os/transit/reservations/${id}/release`)
            .set('Authorization', as(owner)).send({});
        expect([released.status, released.body.code]).toEqual([409, 'SEAT_PAYMENT_REVIEW']);
        expect(await prisma.transitBooking.findUnique({ where: { id } })).toMatchObject({
            status: 'CONFIRMED', metadata: original.metadata,
        });
        expect(await prisma.businessLedgerEntry.count({ where: { sourceId: id } })).toBe(0);
    });

    test('V11. counter staff release unpaid seats, and never paid ones', async () => {
        const { owner, biz, ama, trip } = await seed();
        const kofi = await seedUser(prisma, { availableBalance: 0 });
        const yaw = await seedUser(prisma, { availableBalance: 0 });
        await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: kofi.id, permissions: ['transit.counter.sell'] } });
        await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: yaw.id, permissions: ['transit.manifests.view'] } });
        const release = (user, id) => request(app).post(`/api/business-os/transit/reservations/${id}/release`).set('Authorization', as(user)).send({});
        const free = async () => (await prisma.transitTrip.findUnique({ where: { id: trip.id } })).availableSeats;

        const first = (await reserve(ama, trip.id, ['1A', '1B'])).body.booking.id;
        const other = await seedBusiness(prisma, { owner: { availableBalance: 0 } });
        expect((await release(yaw, first)).status).toBe(403);
        expect((await release(other.owner, first)).status).toBe(404);
        expect((await bookingOf(first)).status).toBe('PENDING');

        const gone = await release(kofi, first);
        expect(gone.status).toBe(200);
        expect(gone.body).toMatchObject({ released: true, booking: { id: first, status: 'CANCELLED' } });
        expect(await free()).toBe(8);
        expect((await noticeFor(ama.id, 'BOOKING_RELEASED')).title).toBe('Seats released');
        const again = await release(kofi, first);
        expect(again.body).toMatchObject({ released: false, booking: { status: 'CANCELLED' } });
        expect(await prisma.auditLog.findMany({ where: { targetId: first } }))
            .toEqual([expect.objectContaining({ action: 'TRANSIT_RESERVATION_RELEASED', actorId: kofi.id })]);
        expect(await free()).toBe(8);

        // Kept and never paid: still theirs to release. Paid: not from here.
        const kept = (await reserve(ama, trip.id, ['2A'])).body.booking.id;
        await confirm(owner, kept, { paid: false });
        expect((await release(kofi, kept)).body).toMatchObject({ released: true });
        const paid = (await reserve(ama, trip.id, ['2B'])).body.booking.id;
        await confirm(owner, paid, { paid: true, method: 'CASH' });
        const refused = await release(kofi, paid);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('PAID_DIRECT');
        const b = await bookingOf(paid);
        expect(b.status).toBe('CONFIRMED');
        expect(b.seats).toHaveLength(1);
        expect(await free()).toBe(7);
    });
});
