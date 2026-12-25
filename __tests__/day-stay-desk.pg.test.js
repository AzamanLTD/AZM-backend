'use strict';

/**
 * ROOMS FOR THE DAY AT THE FRONT DESK (real PostgreSQL, real routes and
 * rights). The clock is pinned to a time of today.
 *
 *   F1. Walk-in for the day: from now, from the first hour, and what is refused.
 *   F2. A guest for the night does not go into a room let for the day.
 *   F3. Arrival, in house, the rack, late to leave the same day, check-out.
 *   F4. The desk's list of requests, their deadline and the no-show sweep.
 *   F5. Another day is offered at the day price.
 *   F6. The bill says "Day stay"; more nights and late checkout are not sold.
 *   F7. New hours move no stay already booked.
 *   F8. Moving a guest for the day checks the hours; closed days are closed.
 *   F9. What a card and a story say about the rooms.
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
const { TIMES, pinned, dayHotelIn, forDay, at } = require('./helpers/dayStay');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('rooms for the day at the front desk (real PostgreSQL)', () => {
    jest.setTimeout(120000);
    let w;
    const clock = pinned(day(0));
    const folio = (on) => w.db.globalSettings.upsert({ where: { id: 1 }, update: { stayFolioEnabled: on }, create: { id: 1, stayFolioEnabled: on } });
    beforeAll(async () => { w = createWorld(); await folio(true); });
    afterAll(async () => { jest.useRealTimers(); await folio(false); await w.close(); });
    beforeEach(() => { clock('08:00'); w.sent.length = 0; });

    const os = (method, path, body) => request(w.app)[method](`/api/business-os${path}`).send(body);
    const mine = (method, path, body) => request(w.app)[method](`/api/reservations${path}`).send(body);
    const quote = (h, query) => request(w.app).get(`/api/marketplace/business/${h.profile.bizId}/stay-quote?${query}`);
    const row = (id) => w.db.reservation.findUnique({ where: { id } });
    const roomRow = (id) => w.db.hotelRoom.findUnique({ where: { id } });
    const dayHotel = (more) => dayHotelIn(w, more);
    const SOLD = { dayPriceGhs: '120.00' };

    test('F1: a walk-in for the day', async () => {
        const h = await dayHotel();
        const [room, later, unsold, fourth] = [await h.room('101', SOLD), await h.room('102', SOLD), await h.room('103'), await h.room('104', SOLD)];
        w.as(await h.staff('RECEPTIONIST'));
        const walkIn = (body) => os('post', '/hotel/front-desk/walk-in', { guestName: 'Yaa', stay: 'DAY', ...body });
        // Before the first hour they have it from the first hour.
        const early = await walkIn({ roomId: room.id });
        expect(early.status).toBe(200);
        expect(early.body.data).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00' });
        expect((await row(early.body.data.id)).amountGhs.toFixed(2)).toBe('120.00');
        clock('11:20');
        const now = await walkIn({ roomId: later.id, depositGhs: '50' });
        expect(now.body.data).toMatchObject({ kind: 'DAY', from: '11:20', until: '17:00' });
        expect(await row(now.body.data.id)).toMatchObject({ status: 'CHECKED_IN', dayStay: true, startDatetime: at('11:20'), endDatetime: at('17:00') });
        expect(await roomRow(later.id)).toMatchObject({ status: 'OCCUPIED', currentReservationId: now.body.data.id, checkoutDueAt: at('17:00') });
        for (const [body, code] of [
            [{ roomId: unsold.id }, 'NO_PRICE'], [{ roomId: room.id }, 'ROOM_NOT_READY'], [{ roomId: unsold.id, stay: 'HOUR' }, 'INVALID_STAY'],
            [{ roomId: fourth.id, depositGhs: '120.01' }, 'DEPOSIT_TOO_LARGE'], [{ roomId: fourth.id, partySize: 3 }, 'TOO_SMALL'],
        ]) expect([body, (await walkIn(body)).body.code]).toEqual([body, code]);
        // Closed today, and only today, still counts for a few hours of it.
        const closed = await w.db.hotelRoomBlock.create({ data: { roomId: fourth.id, startDate: new Date(day(0)), endDate: new Date(day(1)), reason: 'Painting' } });
        expect((await walkIn({ roomId: fourth.id })).body).toMatchObject({ code: 'BLOCKED', message: 'Room is closed today (Painting).' });
        await w.db.hotelRoomBlock.delete({ where: { id: closed.id } });
        clock('17:00');
        expect((await walkIn({ roomId: fourth.id })).body.code).toBe('DAY_STAY_TOO_LATE');
        w.as(h.owner);
        await os('put', '/hotel/settings', { dayStayOn: false });
        clock('10:00');
        expect((await walkIn({ roomId: fourth.id })).body.code).toBe('DAY_STAY_OFF');
        expect((await roomRow(fourth.id)).status).toBe('AVAILABLE');
    });

    test('F2: a guest for the night waits until the day guest is out', async () => {
        const h = await dayHotel();
        const [room, other] = [await h.room('101', SOLD), await h.room('102', SOLD)];
        const [ama, kofi] = [await w.person('ama'), await w.person('kofi')];
        const visit = await h.booking(ama, room, 0, 1, forDay());
        const night = await h.booking(kofi, room, 0, 1);
        w.as(h.owner);
        const early = await mine('patch', `/${night.id}/checkin`, {});
        expect([early.status, early.body.code]).toEqual([409, 'RESERVATION_NOT_CHECKIN_READY']);
        expect((await row(night.id)).status).toBe('CONFIRMED');
        // The night walk-in is told until when, and nothing is written.
        await h.booking(ama, other, 0, 1, forDay());
        const told = await os('post', '/hotel/front-desk/walk-in', { guestName: 'Yaa', roomId: other.id, nights: 1 });
        expect([told.status, told.body.code, told.body.message]).toEqual([409, 'BOOKED', 'Room is let for the day until 17:00.']);
        expect(await w.db.reservation.count({ where: { serviceItemId: other.id } })).toBe(1);
        expect((await roomRow(other.id)).status).toBe('AVAILABLE');

        // The day guest comes and goes, the room is cleaned, the night guest goes in.
        clock('09:05');
        expect((await mine('patch', `/${visit.id}/checkin`, {})).body.reservation).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00' });
        clock('16:40');
        expect((await mine('patch', `/${visit.id}/checkout`)).status).toBe(200);
        expect((await mine('patch', `/${night.id}/checkin`, {})).body.code).toBe('RESERVATION_NOT_CHECKIN_READY');
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { status: 'AVAILABLE' } });
        expect((await mine('patch', `/${night.id}/checkin`, {})).status).toBe(200);
    });

    test('F3: arrivals, in house, the rack and a late departure the same day', async () => {
        const h = await dayHotel();
        const room = await h.room('101', SOLD);
        const [ama, kofi] = [await w.person('ama'), await w.person('kofi')];
        const night = await h.booking(kofi, room, 0, 1);
        const visit = await h.booking(ama, room, 0, 1, forDay());
        w.as(h.owner);
        const desk = async () => (await os('get', '/hotel/front-desk')).body.overview;
        const listed = Object.values(await desk()).filter(Array.isArray).flat();
        expect(listed.find((a) => a.id === visit.id)).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00' });
        expect(listed.find((a) => a.id === night.id)).toMatchObject({ kind: 'NIGHT', from: null, until: null });
        for (const span of ['', '?days=7']) {
            const [rack] = (await os('get', `/hotel/room-rack${span}`)).body.rack;
            expect(rack.stays.map((s) => [s.id, s.kind, s.from, s.until])).toEqual([[night.id, 'NIGHT', null, null], [visit.id, 'DAY', '09:00', '17:00']]);
        }
        clock('09:10');
        expect((await mine('patch', `/${visit.id}/checkin`, {})).status).toBe(200);
        expect((await os('get', '/hotel/room-rack')).body.rack[0]).toMatchObject({ isOccupied: true, guestName: ama.username });
        const inHouse = async () => (await desk()).inHouseList.find((r) => r.id === visit.id);
        clock('17:00');
        expect(await inHouse()).toMatchObject({ kind: 'DAY', until: '17:00', lateDeparture: false });
        clock('17:01');
        expect((await inHouse()).lateDeparture).toBe(true);
        expect((await mine('patch', `/${visit.id}/checkout`)).body.reservation).toMatchObject({ status: 'CHECKED_OUT', kind: 'DAY' });
        expect((await roomRow(room.id)).status).toBe('CLEANING');
    });

    test('F3b: a night guest is late to leave after check-out time, not before', async () => {
        const h = await dayHotel();
        const guest = await w.person('ama');
        const stay = await h.booking(guest, await h.room('101'), -1, 0, { status: 'CHECKED_IN', checkedInAt: at('18:00', -1) });
        w.as(h.owner);
        const late = async () => (await os('get', '/hotel/front-desk')).body.overview.inHouseList.find((r) => r.id === stay.id).lateDeparture;
        clock('09:00');
        expect(await late()).toBe(false);
        clock('09:01');
        expect(await late()).toBe(true);
    });

    test('F4: what waits, until when, and who never came', async () => {
        const { sweepPendingStays } = require('../services/bookingExpiryService');
        const { sweepNoShowReservations } = require('../workers/reservationNoShowWorker');
        const h = await dayHotel();
        const [one, two, three] = [await h.room('101', SOLD), await h.room('102', SOLD), await h.room('103', SOLD)];
        const guest = await w.person('ama');
        clock('15:00');
        const asked = await h.booking(guest, one, 0, 1, { ...forDay(), status: 'PENDING', createdAt: at('14:50') });
        const offered = await h.booking(guest, two, 0, 1, { ...forDay(), status: 'PENDING', createdAt: at('14:50') });
        const missed = await h.booking(guest, three, 0, 1, forDay());
        w.as(h.owner);
        const listed = (await os('get', '/reservations/waiting')).body.waiting.find((r) => r.id === asked.id);
        expect(listed).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00', nights: 0 });
        expect(new Date(listed.answerBy).getTime()).toBeLessThanOrEqual(at('17:00').getTime());
        // Another day is being thought about: that request does not close with this day.
        expect((await os('post', `/reservations/${offered.id}/propose-reschedule`, { proposedStartDatetime: day(4) })).status).toBe(200);
        clock('16:59');
        await sweepNoShowReservations(w.db);
        expect((await row(missed.id)).status).toBe('CONFIRMED');
        clock('17:01');
        await sweepPendingStays(w.db);
        expect([(await row(asked.id)).status, (await row(offered.id)).status]).toEqual(['CANCELLED_BUSINESS', 'PENDING']);
        await sweepNoShowReservations(w.db);
        expect((await row(missed.id)).status).toBe('NO_SHOW');
    });

    test('F5: another day, at the day price', async () => {
        const h = await dayHotel();
        const room = await h.room('101', SOLD);
        const guest = await w.person('ama');
        const asked = await h.booking(guest, room, 3, 4, { ...forDay(3), status: 'PENDING' });
        await h.booking(await w.person('kofi'), room, 5, 7);
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { dayPriceGhs: '140.00' } });
        w.as(h.owner);
        const offer = (start) => os('post', `/reservations/${asked.id}/propose-reschedule`, { proposedStartDatetime: start });
        expect((await offer(day(6))).body).toMatchObject({ code: 'BOOKED', message: 'This room is taken during those hours.' });
        expect((await offer(day(-1))).body.code).toBe('DATES_PAST');
        // The day the other guest arrives, before their check-in time.
        expect((await offer(day(5))).status).toBe(200);
        w.as(guest);
        expect((await mine('get', `/${asked.id}`)).body.reservation.otherDates).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00', priceGhs: '140.00' });
        expect((await mine('post', `/${asked.id}/accept-counter`)).status).toBe(200);
        const moved = await row(asked.id);
        expect(moved).toMatchObject({ status: 'CONFIRMED', dayStay: true, startDatetime: at('09:00', 5), endDatetime: at('17:00', 5) });
        expect(moved.amountGhs.toFixed(2)).toBe('140.00');
        const words = w.sent.map((n) => n.body).join(' ');
        expect(words).toContain('09:00 to 17:00, day stay');
        expect(words).not.toMatch(/night/);
    });

    test('F6: the bill of a day guest', async () => {
        const h = await dayHotel({ businessMeta: { ...TIMES, stayExtras: { lateCheckout: { priceGhs: '80.00', until: '14:00' } } } });
        const room = await h.room('101', SOLD);
        const guest = await w.person('ama');
        const visit = await h.booking(guest, room, 0, 1, { ...forDay(), status: 'CHECKED_IN', checkedInAt: at('09:00') });
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: visit.id } });
        clock('10:00');
        w.as(guest);
        const stays = (method, path, body) => request(w.app)[method](`/api/stays/${visit.id}${path}`).send(body);
        const bill = (await stays('get', '/bill')).body.data;
        expect(bill.items.map((i) => i.name)).toEqual(['Room 101 · Day stay']);
        expect(bill.totals.totalGhs).toBe('120.00');
        const words = 'A day stay ends the same day. To stay longer or the night, ask the front desk.';
        const more = await stays('get', '/extension?nights=1');
        expect([more.status, more.body.code, more.body.message]).toEqual([409, 'DAY_STAY_NO_EXTRAS', words]);
        const extras = (await stays('get', '/extras')).body.data;
        expect(extras.extend).toMatchObject({ possible: false, reason: words });
        expect(extras.lateCheckout).toBeNull();
        // The hotel has the money: the line comes off, as for nights.
        const { STAY } = require('../services/outsidePayments/kinds');
        await w.db.$transaction(async (tx) => {
            const found = await STAY.load(tx, visit.id, { lock: true });
            expect(found).toMatchObject({ title: 'Day stay', amount: '120.00', open: true, blocked: null });
            await STAY.confirm(tx, found, { method: 'MOMO', actor: { id: h.owner.id, name: 'Owner', ip: null }, now: new Date(), test: false });
        });
        expect((await stays('get', '/bill')).body.data).toMatchObject({ items: [], totals: { totalGhs: '0.00' } });
    });

    test('F7: new hours are for new stays', async () => {
        const h = await dayHotel();
        const guest = await w.person('ama');
        const { id } = await h.booking(guest, await h.room('101', SOLD), 3, 4, { ...forDay(3), status: 'PENDING' });
        w.as(h.owner);
        expect((await os('put', '/hotel/settings', { dayStayFrom: '10:00', dayStayUntil: '15:00', checkInTime: '15:00' })).status).toBe(200);
        expect(await row(id)).toMatchObject({ startDatetime: at('09:00', 3), endDatetime: at('17:00', 3) });
        expect((await mine('patch', `/${id}/confirm`)).status).toBe(200);
        expect((await quote(h, `day=${day(4)}`)).body).toMatchObject({ from: '10:00', until: '15:00' });
        // Switched off, a stay already booked is kept.
        await os('put', '/hotel/settings', { dayStayOn: false });
        w.as(guest);
        expect((await mine('get', `/${id}`)).body.reservation).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00', status: 'CONFIRMED' });
    });

    test('F8: moving a guest for the day, and closed days', async () => {
        const h = await dayHotel();
        const [from, free, busy, closed] = [await h.room('101', SOLD), await h.room('102', SOLD), await h.room('103', SOLD), await h.room('104', SOLD)];
        const [ama, kofi] = [await w.person('ama'), await w.person('kofi')];
        const visit = await h.booking(ama, from, 3, 4, forDay(3));
        await h.booking(kofi, free, 3, 4);
        await h.booking(kofi, busy, 2, 4);
        w.as(h.owner);
        expect((await os('post', `/hotel/rooms/${closed.id}/block`, { startDate: day(3), endDate: day(3), reason: 'Painting' })).status).toBe(200);
        expect((await quote(h, `day=${day(3)}`)).body.rooms.find((r) => r.roomId === closed.id)).toMatchObject({ bookable: false, reason: 'BLOCKED' });
        const move = (room) => os('post', `/hotel/front-desk/${visit.id}/move-room`, { newRoomId: room.id });
        expect((await move(busy)).body).toMatchObject({ code: 'BOOKED', message: 'This room is taken during those hours.' });
        expect((await move(closed)).body).toMatchObject({ code: 'BLOCKED', message: 'This room is closed that day.' });
        expect((await move(free)).status).toBe(200);
        expect((await row(visit.id)).serviceItemId).toBe(free.id);
        const block = await os('post', `/hotel/rooms/${free.id}/block`, { startDate: day(3), endDate: day(3) });
        expect(block.body.code).toBe('ROOM_HAS_BOOKINGS');
    });

    test('F9: rooms free tonight, and a story that sells a room', async () => {
        const h = await dayHotel();
        const [room, second] = [await h.room('101', SOLD), await h.room('102')];
        const guest = await w.person('ama');
        await h.booking(guest, room, 0, 1, forDay());
        await h.booking(guest, second, 0, 1);
        const { attachCardFacts } = require('../services/businessCardFactsService');
        const [card] = await attachCardFacts(w.db, [{ id: h.profile.id, category: 'HOSPITALITY' }]);
        // Let for the day until check-in time, the first room is still free tonight.
        expect(card.cardFacts.roomsFree).toBe(1);

        const { readItems } = require('../services/marketplace/storyItems');
        const story = async () => {
            const found = await readItems(w.db, [room, second].map(({ id }) => ({ kind: 'ROOM', id })), new Date());
            return [room, second].map(({ id }) => found.get(`ROOM:${id}`).item);
        };
        const [sold, unsold] = await story();
        expect(sold).toMatchObject({ priceGhs: '300.00', dayPriceGhs: '120.00', dayStay: { from: '09:00', until: '17:00' } });
        expect(unsold).not.toHaveProperty('dayPriceGhs');
        await w.db.businessProfile.update({ where: { id: h.profile.id }, data: { dayStayOn: false } });
        expect((await story())[0]).not.toHaveProperty('dayPriceGhs');
    });
});
