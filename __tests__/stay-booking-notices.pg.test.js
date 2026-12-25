'use strict';

/**
 * NOBODY MISSES A BOOKING (real PostgreSQL, real routes and rights).
 *
 *   A1. A new request is told to the owner and to staff who can answer, once,
 *       with the page it opens and until when to answer. Staff without the
 *       right hear nothing.
 *   A2. Accepting and declining are told to the guest, with their stay's page.
 *   A3. "Waiting for you": every request that waits, for any date, with the
 *       time left, for the desk and the owner; not another hotel's.
 *   A4. The reminder before time runs out goes once, to whoever it waits for.
 *   A5. Other dates: the offer is in the guest's own answer with its price;
 *       yes moves the booking, fixes that price and confirms it; no sends the
 *       request back with a fresh window. The business cannot say yes for the
 *       guest, and nobody else's reservation can be answered.
 *   A6. A request is not closed while the guest thinks about other dates.
 *   A7. A guest's request reaches housekeeping, and the guest hears when it is
 *       done, once.
 *   A8. The same notices serve another kind of business.
 *   A9. The general reservation route refuses a hotel stay with its own price.
 *   A10. The hotel's check-in and check-out times are in the guest's answer.
 */
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__STAY_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__STAY_USER__; next(); }, checkBan: (_req, _res, next) => next() };
});
// Webhooks go out on a connection of their own, which is not what is tested here.
jest.mock('../services/webhookDispatcher', () => ({ dispatch: async () => {} }));

const request = require('supertest');
const { createWorld, day } = require('./helpers/stayHotel');
const { sweepAnswerReminders } = require('../services/reservationWaiting');
const { sweepPendingStays } = require('../services/bookingExpiryService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('nobody misses a booking (real PostgreSQL)', () => {
    jest.setTimeout(90000);
    let w;
    beforeAll(() => { w = createWorld(); });
    afterAll(() => w.close());
    beforeEach(() => { w.sent.length = 0; });

    const ask = (h, room, from, to, more = {}) => request(w.app).post(`/api/marketplace/business/${h.profile.bizId}/reservations`)
        .send({ roomId: room.id, checkInDate: day(from), checkOutDate: day(to), ...more });

    async function requested({ from = 30, to = 32 } = {}) {
        const h = await w.hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        w.as(guest);
        const res = await ask(h, room, from, to);
        expect(res.status).toBe(201);
        return { ...h, room1: room, guest, id: res.body.reservation.id };
    }

    test('A1: a new request reaches the owner and the desk, once, and nobody else', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        const desk = await h.staff('RECEPTIONIST');
        const cook = await h.staff('CHEF');
        const guest = await w.person('ama');
        w.as(guest);
        const res = await ask(h, room, 30, 32);
        expect(res.status).toBe(201);
        for (const who of [h.owner, desk]) {
            const [notice, ...more] = w.told(who);
            expect(more).toEqual([]);
            expect(notice.title).toBe('New request');
            expect(notice.body).toContain('Room 101');
            expect(notice.body).toContain('2 nights');
            expect(notice.body).toContain('GH₵ 600.00');
            expect(notice.body).toContain('Answer by');
            expect(notice.actionPayload).toMatchObject({ opens: 'RESERVATION', reservationId: res.body.reservation.id });
        }
        expect(w.told(cook)).toEqual([]);
        expect(w.told(guest)).toEqual([]);
    });

    test('A2: the guest hears yes, and hears no with the reason', async () => {
        const yes = await requested();
        w.sent.length = 0;
        w.as(yes.owner);
        expect((await request(w.app).patch(`/api/reservations/${yes.id}/confirm`)).status).toBe(200);
        expect(w.told(yes.guest)).toHaveLength(1);
        expect(w.told(yes.guest)[0]).toMatchObject({ title: 'Your stay is confirmed', actionPayload: { route: `/stays/${yes.id}`, reservationId: yes.id } });
        // Pressed twice: told once.
        await request(w.app).patch(`/api/reservations/${yes.id}/confirm`);
        expect(w.told(yes.guest)).toHaveLength(1);

        const no = await requested();
        w.sent.length = 0;
        w.as(no.owner);
        expect((await request(w.app).patch(`/api/reservations/${no.id}/decline`).send({ reason: 'Full for a wedding' })).status).toBe(200);
        expect(w.told(no.guest)).toHaveLength(1);
        expect(w.told(no.guest)[0].body).toContain('Full for a wedding');
    });

    test('A3: everything that waits, for any date, for the desk and the owner only', async () => {
        const h = await requested({ from: 60, to: 61 });
        const other = await requested();
        const desk = await h.staff('RECEPTIONIST');
        const cook = await h.staff('CHEF');
        for (const who of [h.owner, desk]) {
            w.as(who);
            const res = await request(w.app).get('/api/business-os/reservations/waiting');
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ count: 1, forYou: 1 });
            expect(res.body.waiting[0]).toMatchObject({
                id: h.id, waitingFor: 'BUSINESS', checkIn: day(60), checkOut: day(61), nights: 1, amountGhs: '300.00',
                room: { roomNumber: '101' }, guest: { name: h.guest.username, hasAzaman: true }, otherDates: null,
            });
            expect(res.body.waiting[0].minutesLeft).toBeGreaterThan(100);
            expect(res.body.waiting[0].minutesLeft).toBeLessThanOrEqual(120);
        }
        w.as(cook);
        expect((await request(w.app).get('/api/business-os/reservations/waiting')).status).toBe(403);
        expect(other.id).not.toBe(h.id);
    });

    test('A4: one reminder, half an hour before the request is closed', async () => {
        const h = await requested();
        w.sent.length = 0;
        const row = await w.db.reservation.findUnique({ where: { id: h.id } });
        const at = (minutes) => new Date(row.createdAt.getTime() + minutes * 60000);
        const service = w.app.get('notificationService');
        await sweepAnswerReminders(w.db, { notificationService: service, now: at(60) });
        expect(w.told(h.owner)).toEqual([]);
        await sweepAnswerReminders(w.db, { notificationService: service, now: at(95) });
        await sweepAnswerReminders(w.db, { notificationService: service, now: at(96) });
        expect(w.told(h.owner)).toHaveLength(1);
        expect(w.told(h.owner)[0].title).toBe('25 minutes left to answer');
        expect(w.told(h.guest)).toEqual([]);
    });

    test('A5: other dates, offered, seen by the guest with their price, and taken', async () => {
        const h = await requested();
        const desk = await h.staff('RECEPTIONIST');
        await w.db.hotelRateOverride.create({ data: { businessProfileId: h.profile.id, roomType: 'STANDARD', date: new Date(day(41)), priceGhs: '450.50' } });
        w.sent.length = 0;
        w.as(desk);
        const offered = await request(w.app).post(`/api/business-os/reservations/${h.id}/propose-reschedule`)
            .send({ proposedStartDatetime: day(40), proposedEndDatetime: day(42), message: 'We have a wedding that week' });
        expect(offered.status).toBe(200);
        expect(w.told(h.guest)).toHaveLength(1);
        expect(w.told(h.guest)[0].actionPayload).toMatchObject({ action: 'COUNTER_PROPOSAL', reservationId: h.id, route: `/stays/${h.id}` });

        // Not the business's to accept.
        const forced = await request(w.app).post(`/api/business-os/reservations/${h.id}/respond-reschedule`).send({ accept: true });
        expect(forced.status).toBe(409);
        expect(forced.body.code).toBe('GUEST_ANSWERS');

        // A stranger's yes finds nothing.
        w.as(await w.person('kofi'));
        expect((await request(w.app).post(`/api/reservations/${h.id}/accept-counter`)).status).toBe(404);

        w.as(h.guest);
        const mine = await request(w.app).get(`/api/reservations/${h.id}`);
        expect(mine.body.reservation.otherDates).toMatchObject({ checkIn: day(40), checkOut: day(42), nights: 2, priceGhs: '750.50', message: 'We have a wedding that week' });
        w.sent.length = 0;
        const yes = await request(w.app).post(`/api/reservations/${h.id}/accept-counter`);
        expect(yes.status).toBe(200);
        const row = await w.db.reservation.findUnique({ where: { id: h.id } });
        expect(row).toMatchObject({ status: 'CONFIRMED', proposedStartDatetime: null });
        expect(row.startDatetime.toISOString().slice(0, 10)).toBe(day(40));
        expect(row.amountGhs.toFixed(2)).toBe('750.50');
        expect(w.told(h.owner)).toHaveLength(1);
        expect(w.told(h.owner)[0].title).toBe('The guest said yes');
        expect(w.told(desk)).toHaveLength(1);
        // A second tap finds no offer.
        expect((await request(w.app).post(`/api/reservations/${h.id}/accept-counter`)).status).toBe(409);
    });

    test('A5: no sends the request back to the hotel with a fresh window', async () => {
        const h = await requested();
        w.as(h.owner);
        await request(w.app).post(`/api/business-os/reservations/${h.id}/propose-reschedule`).send({ proposedStartDatetime: day(40), proposedEndDatetime: day(42) });
        const waits = await request(w.app).get('/api/business-os/reservations/waiting');
        expect(waits.body).toMatchObject({ count: 1, forYou: 0 });
        expect(waits.body.waiting[0].waitingFor).toBe('GUEST');
        w.as(h.guest);
        w.sent.length = 0;
        expect((await request(w.app).post(`/api/reservations/${h.id}/decline-counter`)).status).toBe(200);
        expect(w.told(h.owner)[0].title).toBe('The guest said no');
        const row = await w.db.reservation.findUnique({ where: { id: h.id } });
        expect(row.status).toBe('PENDING');
        expect(row.startDatetime.toISOString().slice(0, 10)).toBe(day(30));
        expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(100 * 60000);
        expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(120 * 60000);
    });

    test('A5: dates the room is taken for cannot be offered; a taken-back offer is told', async () => {
        const h = await requested();
        await h.booking(await w.person('esi'), h.room1, 40, 43);
        w.as(h.owner);
        const taken = await request(w.app).post(`/api/business-os/reservations/${h.id}/propose-reschedule`).send({ proposedStartDatetime: day(41), proposedEndDatetime: day(42) });
        expect(taken.status).toBe(409);
        expect(taken.body.code).toBe('BOOKED');
        expect((await request(w.app).post(`/api/business-os/reservations/${h.id}/propose-reschedule`).send({ proposedStartDatetime: day(50), proposedEndDatetime: day(51) })).status).toBe(200);
        w.sent.length = 0;
        const back = await request(w.app).post(`/api/business-os/reservations/${h.id}/respond-reschedule`).send({ accept: false });
        expect(back.body).toMatchObject({ success: true, action: 'rejected' });
        expect(w.told(h.guest)[0].title).toBe('Other dates taken back');
    });

    test('A6: the request stays open while the guest thinks, and closes after their time', async () => {
        const h = await requested();
        w.as(h.owner);
        await request(w.app).post(`/api/business-os/reservations/${h.id}/propose-reschedule`).send({ proposedStartDatetime: day(40), proposedEndDatetime: day(42) });
        const status = async () => (await w.db.reservation.findUnique({ where: { id: h.id } })).status;
        await sweepPendingStays(w.db, { now: new Date(Date.now() + 5 * 3600000) });
        expect(await status()).toBe('PENDING');
        await sweepPendingStays(w.db, { now: new Date(Date.now() + 25 * 3600000) });
        expect(await status()).not.toBe('PENDING');
    });

    test('A7: housekeeping hears what the guest asks for; the guest hears it is done, once', async () => {
        const h = await w.hotel();
        const room = await h.room('204', { status: 'OCCUPIED' });
        const guest = await w.person('ama');
        const maid = await h.staff('HOUSEKEEPER');
        const stay = await h.booking(guest, room, 0, 2, { status: 'CHECKED_IN', checkedInAt: new Date() });
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { currentReservationId: stay.id } });
        w.as(guest);
        const asked = await request(w.app).post(`/api/stays/${stay.id}/requests`).send({ kind: 'TOWELS', note: 'Two please' });
        expect(asked.status).toBeLessThan(300);
        expect(w.told(maid)).toHaveLength(1);
        expect(w.told(maid)[0].title).toContain('Room 204');
        expect(w.told(maid)[0].actionPayload.opens).toBe('ROOM_TASK');
        const task = await w.db.hotelHousekeepingTask.findFirst({ where: { reservationId: stay.id } });
        w.as(maid);
        await request(w.app).post(`/api/business-os/hotel/housekeeping/${task.id}/take`);
        w.sent.length = 0;
        expect((await request(w.app).post(`/api/business-os/hotel/housekeeping/${task.id}/complete`).send({})).status).toBe(200);
        await request(w.app).post(`/api/business-os/hotel/housekeeping/${task.id}/complete`).send({});
        expect(w.told(guest)).toHaveLength(1);
        expect(w.told(guest)[0].actionPayload.route).toBe(`/stays/${stay.id}`);
    });

    test('A8: a business that is not a hotel gets the same notices', async () => {
        const h = await w.hotel({ category: 'FREELANCE_SERVICES' });
        const guest = await w.person('ama');
        w.as(guest);
        const start = new Date(Date.now() + 5 * 86400000).toISOString();
        const res = await request(w.app).post('/api/reservations').send({ bizId: h.profile.bizId, startDatetime: start, endDatetime: new Date(Date.parse(start) + 3600000).toISOString(), partySize: 1, amountUsdc: 5 });
        expect(res.status).toBe(201);
        expect(w.told(h.owner)[0].title).toBe('New request');
        w.as(h.owner);
        expect((await request(w.app).patch(`/api/reservations/${res.body.reservation.id}/confirm`)).status).toBe(200);
        expect(w.told(guest)[0]).toMatchObject({ title: 'Your booking is confirmed', actionPayload: { route: '/bookings?tab=reservations' } });
    });

    test('A9: a hotel stay with a price of its own is refused, and nothing is written', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        w.as(await w.person('ama'));
        const res = await request(w.app).post('/api/reservations')
            .send({ bizId: h.profile.bizId, serviceItemId: room.id, startDatetime: day(10), endDatetime: day(12), amountUsdc: 1, currency: 'GHS', amountGhs: '1.00' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('CHOOSE_A_ROOM');
        expect(await w.db.reservation.count({ where: { businessProfileId: h.profile.id } })).toBe(0);
        expect(w.sent).toEqual([]);
    });

    test('A10: check-in and check-out times reach the guest, the rest of the hotel\'s settings do not', async () => {
        const h = await requested();
        w.as(h.guest);
        const before = (await request(w.app).get(`/api/reservations/${h.id}`)).body.reservation;
        expect(before).toMatchObject({ checkInTime: null, checkOutTime: null });
        w.as(h.owner);
        expect((await request(w.app).put('/api/business-os/hotel/settings').send({ checkInTime: '14:00', checkOutTime: '11:30' })).status).toBe(200);
        w.as(h.guest);
        const one = (await request(w.app).get(`/api/reservations/${h.id}`)).body.reservation;
        expect(one).toMatchObject({ checkInTime: '14:00', checkOutTime: '11:30' });
        expect(one.businessProfile.businessMeta).toBeUndefined();
        const list = (await request(w.app).get('/api/reservations/me')).body;
        expect((list.reservations || list.data)[0]).toMatchObject({ checkInTime: '14:00', checkOutTime: '11:30' });
    });
});
