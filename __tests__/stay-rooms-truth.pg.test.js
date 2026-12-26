'use strict';

/**
 * ROOMS TELL THE TRUTH (real PostgreSQL, real routes and rights).
 *
 *   B1. In use tonight, a room can be booked for next month: the hotel's page,
 *       the quote and the staff's list all say so in one field, and the booking
 *       goes through. For tonight all of them say no.
 *   B2. The guest asked for towels and leaves: their request is closed, the
 *       room gets a clean of its own, and finishing it lets the next guest in.
 *   B3. A repair the guest reported stays open and does not free the room.
 *   B4. Moving a guest in the hotel sends the old room to a clean that frees it;
 *       what they asked for follows them.
 *   B5. Moving a guest who has not arrived changes only the booking: both rooms
 *       stay as they were, their dates are checked, and they can check in.
 *   B6. A guest a day late is on the desk's list until their last day.
 *   B7. Rooms already stuck heal by themselves; rooms that are right are left.
 *   B8. Finishing a clean frees a room somebody marked dirty.
 */
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__STAY_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__STAY_USER__; next(); }, checkBan: (_req, _res, next) => next() };
});
jest.mock('../services/webhookDispatcher', () => ({ dispatch: async () => {} }));

const request = require('supertest');
const { createWorld, day } = require('./helpers/stayHotel');
const { sweepStuckRooms } = require('../services/hotelRoomRepair');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('rooms tell the truth (real PostgreSQL)', () => {
    jest.setTimeout(90000);
    let w;
    beforeAll(() => { w = createWorld(); });
    afterAll(() => w.close());

    const roomNow = (id) => w.db.hotelRoom.findUnique({ where: { id }, select: { status: true, currentReservationId: true } });
    const tasksOf = (roomId) => w.db.hotelHousekeepingTask.findMany({ where: { roomId }, orderBy: { createdAt: 'asc' } });
    /** A guest in the room since today, as check-in leaves it. */
    async function inHouse(h, room, guest, from = 0, to = 2) {
        const stay = await h.booking(guest, room, from, to, { status: 'CHECKED_IN', checkedInAt: new Date() });
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: stay.id } });
        return stay;
    }
    async function finishClean(h, roomId) {
        w.as(h.owner);
        const open = (await tasksOf(roomId)).filter((t) => t.taskType === 'CHECKOUT_CLEAN' && t.status === 'PENDING');
        expect(open).toHaveLength(1);
        expect((await request(w.app).post(`/api/business-os/hotel/housekeeping/${open[0].id}/take`)).status).toBe(200);
        expect((await request(w.app).post(`/api/business-os/hotel/housekeeping/${open[0].id}/complete`).send({})).status).toBe(200);
    }

    test('B1: a room in use tonight is bookable for next month, everywhere the same', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        await inHouse(h, room, await w.person('kofi'));
        w.as(guest);
        const page = async (query = '') => (await request(w.app).get(`/api/marketplace/business/${h.profile.bizId}${query}`)).body;
        const pageRoom = (body) => (body.hotelRooms || body.data.hotelRooms)[0];
        const stay = (from, to) => `?checkIn=${day(from)}&checkOut=${day(to)}&guests=2`;
        expect(pageRoom(await page())).toMatchObject({ bookable: true, notBookableReason: null });
        expect(pageRoom(await page(stay(30, 32)))).toMatchObject({ bookable: true });
        expect(pageRoom(await page(stay(0, 1)))).toMatchObject({ bookable: false, notBookableReason: 'BOOKED' });

        const quote = async (q) => (await request(w.app).get(`/api/marketplace/business/${h.profile.bizId}/stay-quote${q}`)).body;
        expect((await quote(stay(30, 32))).rooms[0].bookable).toBe(true);
        expect((await quote(stay(0, 1))).rooms[0].bookable).toBe(false);

        w.as(h.owner);
        const staffRoom = async (q) => (await request(w.app).get(`/api/business-os/hotel/rooms${q}`)).body.rooms[0];
        expect(await staffRoom('')).toMatchObject({ bookable: true, ready: false });
        expect(await staffRoom(`?from=${day(30)}&to=${day(32)}`)).toMatchObject({ bookable: true, stayPriceGhs: '600.00' });
        expect(await staffRoom(`?from=${day(0)}&to=${day(1)}`)).toMatchObject({ bookable: false, notBookableReason: 'BOOKED' });

        w.as(guest);
        const booked = await request(w.app).post(`/api/marketplace/business/${h.profile.bizId}/reservations`).send({ roomId: room.id, checkInDate: day(30), checkOutDate: day(32) });
        expect(booked.status).toBe(201);
    });

    test('what the hotel writes about a room for itself is not on its page', async () => {
        const h = await w.hotel();
        const room = await h.room('102');
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { notes: 'the lock sticks' } });
        w.as(await w.person('esi'));
        const res = await request(w.app).get(`/api/marketplace/business/${h.profile.bizId}`);
        expect(res.body.data.business.hotelRooms).toEqual(res.body.data.hotelRooms);
        expect(res.body.data.hotelRooms.map((r) => r.roomNumber)).toEqual(['102']);
        expect(res.text).not.toContain('the lock sticks');
    });

    test('B2 and B3: towels asked, guest leaves, one clean, next guest checks in', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        const stay = await inHouse(h, room, await w.person('kofi'));
        const next = await h.booking(await w.person('ama'), room, 2, 4);
        const wanted = (taskType) => w.db.hotelHousekeepingTask.create({ data: { businessProfileId: h.profile.id, roomId: room.id, reservationId: stay.id, taskType } });
        const towels = await wanted('GUEST_TOWELS');
        const repair = await wanted('MAINTENANCE');
        w.as(h.owner);
        expect((await request(w.app).patch(`/api/reservations/${stay.id}/checkout`)).status).toBe(200);
        expect(await roomNow(room.id)).toEqual({ status: 'CLEANING', currentReservationId: null });
        const after = await tasksOf(room.id);
        expect(after.find((t) => t.id === towels.id).status).toBe('COMPLETED');
        expect(after.find((t) => t.id === repair.id).status).toBe('PENDING');
        await finishClean(h, room.id);
        expect(await roomNow(room.id)).toEqual({ status: 'AVAILABLE', currentReservationId: null });
        // The next guest: arrives (their dates begin), and the room is theirs.
        await w.db.reservation.update({ where: { id: next.id }, data: { startDatetime: new Date(day(0)), endDatetime: new Date(day(2)) } });
        const guestId = await w.db.user.findUnique({ where: { id: next.customerId }, select: { azamanId: true } });
        const res = await request(w.app).post(`/api/reservations/${next.id}/checkin-by-id`).send({ azamanId: guestId.azamanId });
        expect(res.body).toMatchObject({ success: true });
        expect(await roomNow(room.id)).toEqual({ status: 'OCCUPIED', currentReservationId: next.id });
    });

    test('B4: a move sends the old room to its clean, in one step', async () => {
        const h = await w.hotel();
        const [a, b] = [await h.room('101'), await h.room('102', { basePriceGhs: '350.00' })];
        const guest = await w.person('kofi');
        const stay = await inHouse(h, a, guest);
        const towels = await w.db.hotelHousekeepingTask.create({ data: { businessProfileId: h.profile.id, roomId: a.id, reservationId: stay.id, taskType: 'GUEST_TOWELS' } });
        const desk = await h.staff('RECEPTIONIST');
        w.as(desk);
        const res = await request(w.app).post(`/api/business-os/hotel/front-desk/${stay.id}/move-room`).send({ newRoomId: b.id, reason: 'Noise' });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ ok: true, reservation: { serviceItemId: b.id }, price: { agreedGhs: '600.00', newRoomGhs: '700.00' } });
        expect(await roomNow(b.id)).toEqual({ status: 'OCCUPIED', currentReservationId: stay.id });
        expect(await roomNow(a.id)).toEqual({ status: 'CLEANING', currentReservationId: null });
        expect((await w.db.hotelHousekeepingTask.findUnique({ where: { id: towels.id } })).roomId).toBe(b.id);
        await finishClean(h, a.id);
        expect((await roomNow(a.id)).status).toBe('AVAILABLE');
        expect((await w.db.reservation.findUnique({ where: { id: stay.id } })).amountGhs.toFixed(2)).toBe('600.00');
    });

    test('B5: a booking gets another room for its dates, and the rooms stay as they are', async () => {
        const h = await w.hotel();
        const [a, b, c, small] = [await h.room('101'), await h.room('102', { status: 'CLEANING' }), await h.room('103'), await h.room('104', { capacity: 1 })];
        const booking = await h.booking(await w.person('ama'), a, 10, 12, { partySize: 2 });
        await h.booking(await w.person('esi'), c, 11, 14);
        w.as(h.owner);
        const move = (roomId) => request(w.app).post(`/api/business-os/hotel/front-desk/${booking.id}/move-room`).send({ newRoomId: roomId });
        const busy = await move(c.id);
        expect(busy.status).toBe(409);
        expect(busy.body).toMatchObject({ code: 'BOOKED', message: 'This room is booked on some of those nights.' });
        expect((await move(small.id)).body.code).toBe('TOO_SMALL');
        // 102 is being cleaned today, which says nothing about day 10.
        expect((await move(b.id)).status).toBe(200);
        expect((await w.db.reservation.findUnique({ where: { id: booking.id } }))).toMatchObject({ serviceItemId: b.id, status: 'CONFIRMED' });
        expect(await roomNow(a.id)).toEqual({ status: 'AVAILABLE', currentReservationId: null });
        expect(await roomNow(b.id)).toEqual({ status: 'CLEANING', currentReservationId: null });
        // Another hotel's room answers like a missing one.
        const other = await w.hotel();
        expect((await move((await other.room('101')).id)).status).toBe(404);
        await w.db.reservation.update({ where: { id: booking.id }, data: { status: 'CANCELLED_BUSINESS' } });
        expect((await move(a.id)).body.code).toBe('STAY_OVER');
    });

    test('B6: a guest expected yesterday is on today\'s list, one who missed the whole stay is not', async () => {
        const h = await w.hotel();
        const [a, b, c] = [await h.room('101'), await h.room('102'), await h.room('103')];
        const late = await h.booking(await w.person('ama'), a, -1, 2);
        await h.booking(await w.person('esi'), b, -3, 0);
        const today = await h.booking(await w.person('yaw'), c, 0, 1);
        w.as(await h.staff('RECEPTIONIST'));
        const { overview } = (await request(w.app).get('/api/business-os/hotel/front-desk')).body;
        expect(overview.expectedEarlier).toBe(1);
        expect(overview.expectedEarlierList.map((r) => r.id)).toEqual([late.id]);
        expect(overview.expectedEarlierList[0]).toMatchObject({ nights: 3, room: { roomNumber: '101' }, guest: { hasAzaman: true } });
        expect(overview.arrivalList.map((r) => r.id)).toEqual([today.id]);
    });

    test('B7: stuck rooms heal by themselves', async () => {
        const h = await w.hotel();
        const guest = await w.person('ama');
        const old = new Date(Date.now() - 3600000);
        const stuck = async (roomNumber, data) => {
            const room = await h.room(roomNumber, data);
            await w.db.$executeRaw`UPDATE "HotelRoom" SET "updatedAt" = ${old} WHERE id = ${room.id}`;
            return room;
        };
        const dirty = await stuck('201', { status: 'DIRTY' });
        const cleaning = await stuck('202', { status: 'CLEANING' });
        await w.db.hotelHousekeepingTask.create({ data: { businessProfileId: h.profile.id, roomId: cleaning.id, taskType: 'GUEST_TOWELS' } });
        const waiting = await stuck('203', { status: 'CLEANING' });
        const itsClean = await w.db.hotelHousekeepingTask.create({ data: { businessProfileId: h.profile.id, roomId: waiting.id, taskType: 'CHECKOUT_CLEAN' } });
        const gone = await stuck('204', { status: 'OCCUPIED', currentReservationId: 'no-such-stay' });
        const early = await h.room('205');
        const booking = await h.booking(guest, early, 0, 3);
        await w.db.$executeRaw`UPDATE "HotelRoom" SET "status" = 'OCCUPIED', "currentReservationId" = ${booking.id}, "updatedAt" = ${old} WHERE id = ${early.id}`;
        const full = await h.room('206');
        const stay = await inHouse(h, full, guest);
        await w.db.$executeRaw`UPDATE "HotelRoom" SET "updatedAt" = ${old} WHERE id = ${full.id}`;
        const justNow = await h.room('207', { status: 'DIRTY' });

        const first = await sweepStuckRooms(w.db);
        expect(first.errors).toBe(0);
        expect(first.repaired).toBeGreaterThanOrEqual(4);
        for (const room of [dirty, cleaning, gone]) {
            expect(await roomNow(room.id)).toEqual({ status: 'CLEANING', currentReservationId: null });
            expect((await tasksOf(room.id)).filter((t) => t.taskType === 'CHECKOUT_CLEAN')).toHaveLength(1);
        }
        expect((await tasksOf(waiting.id)).map((t) => t.id)).toEqual([itsClean.id]);
        expect(await roomNow(early.id)).toEqual({ status: 'AVAILABLE', currentReservationId: null });
        expect(await roomNow(full.id)).toEqual({ status: 'OCCUPIED', currentReservationId: stay.id });
        expect((await roomNow(justNow.id)).status).toBe('DIRTY');

        // Again, an hour on: nothing is made twice.
        await sweepStuckRooms(w.db, { now: new Date(Date.now() + 3600000) });
        expect((await tasksOf(dirty.id))).toHaveLength(1);
        await finishClean(h, dirty.id);
        expect((await roomNow(dirty.id)).status).toBe('AVAILABLE');
    });

    test('B8: a clean finished now frees a room marked dirty, not one a guest holds', async () => {
        const h = await w.hotel();
        const [a, b] = [await h.room('101', { status: 'DIRTY' }), await h.room('102')];
        await inHouse(h, b, await w.person('ama'));
        for (const room of [a, b]) {
            await w.db.hotelHousekeepingTask.create({ data: { businessProfileId: h.profile.id, roomId: room.id, taskType: 'CHECKOUT_CLEAN' } });
            await finishClean(h, room.id);
        }
        expect((await roomNow(a.id)).status).toBe('AVAILABLE');
        expect((await roomNow(b.id)).status).toBe('OCCUPIED');
    });
});
