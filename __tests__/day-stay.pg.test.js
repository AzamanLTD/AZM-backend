'use strict';

/**
 * ROOMS FOR THE DAY, AND THE WEEKEND SWITCH (real PostgreSQL, real routes and
 * rights): the hotel's own choices and what a guest is sold. The front desk is
 * in day-stay-desk.pg.test.js. The clock is pinned to a time of today.
 *
 *   S1. A hotel that never touched the settings: as before, everywhere.
 *   S2. The weekend switch: off, no price counts it and the rates stay on the
 *       rooms; on again, they count.
 *   S3. Day stays switch on only with both hours and the hotel's own times, and
 *       what they need cannot be taken away while they are on.
 *   S4. The day price: with a room, in a change, in bulk, by room, type and all.
 *   G1. The page and the quote show what this hotel sells by the day.
 *   G2. A guest books the day: hours, price, and their own answer; never paid
 *       from the wallet.
 *   G3. Today closes one hour before the end.
 *   G4. A retry is the same request; the night is another request.
 *   G5. The same room, the same date: the day and the night are both sold.
 *   G6. Two guests ask for the same day at once: one gets it.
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

run('rooms for the day and the weekend switch (real PostgreSQL)', () => {
    jest.setTimeout(120000);
    let w;
    const today = day(0);
    const clock = pinned(today);
    beforeAll(() => { w = createWorld(); });
    afterAll(async () => { jest.useRealTimers(); await w.close(); });
    beforeEach(() => { clock('08:00'); w.sent.length = 0; });

    const os = (method, path, body) => request(w.app)[method](`/api/business-os${path}`).send(body);
    const mine = (method, path, body) => request(w.app)[method](`/api/reservations${path}`).send(body);
    /** The hotel's page: the hotel itself, with its rooms. */
    const page = async (h, query = '') => {
        const { business, hotelRooms } = (await request(w.app).get(`/api/marketplace/business/${h.profile.bizId}${query}`)).body.data;
        return { ...business, hotelRooms };
    };
    const quote = (h, query) => request(w.app).get(`/api/marketplace/business/${h.profile.bizId}/stay-quote?${query}`);
    const ask = (h, body, key) => {
        const req = request(w.app).post(`/api/marketplace/business/${h.profile.bizId}/reservations`);
        return (key ? req.set('Idempotency-Key', key) : req).send(body);
    };
    const row = (id) => w.db.reservation.findUnique({ where: { id } });
    const roomRow = (id) => w.db.hotelRoom.findUnique({ where: { id } });
    const dayHotel = (more) => dayHotelIn(w, more);

    test('S1: a hotel that never touched the settings is as it was', async () => {
        const h = await w.hotel({ weekendNights: [0, 1, 2, 3, 4, 5, 6] });
        const plain = await w.hotel();
        await plain.room('201');
        const room = await h.room('101', { weekendPriceGhs: '450.00', dayPriceGhs: '120.00' });
        expect(await w.db.businessProfile.findUnique({ where: { id: h.profile.id } }))
            .toMatchObject({ weekendPriceOn: null, dayStayOn: false, dayStayFrom: null, dayStayUntil: null });
        w.as(h.owner);
        expect((await os('get', '/hotel/settings')).body.settings)
            .toMatchObject({ weekendPriceOn: true, dayStayOn: false, dayStayFrom: null, dayStayUntil: null });
        const seen = await page(h);
        expect(seen.dayStay).toBeNull();
        expect(seen.hotelRooms[0]).toMatchObject({ weekendPriceGhs: '450.00', dayPriceGhs: null });
        for (const hidden of ['weekendPriceOn', 'dayStayOn', 'dayStayFrom', 'dayStayUntil']) expect(seen).not.toHaveProperty(hidden);
        const nights = await quote(h, `checkIn=${day(3)}&checkOut=${day(5)}`);
        expect(nights.body).toMatchObject({ nights: 2, kind: 'NIGHT', from: null, until: null });
        expect(nights.body.rooms[0]).toMatchObject({ roomId: room.id, totalGhs: '900.00', bookable: true });
        const no = await quote(h, `day=${day(3)}`);
        expect([no.status, no.body.code]).toEqual([409, 'DAY_STAY_OFF']);
        w.as(await w.person('ama'));
        expect((await ask(h, { roomId: room.id, stay: 'DAY', day: day(3) })).body.code).toBe('DAY_STAY_OFF');
        // No room has a weekend price: the switch reads as off.
        w.as(plain.owner);
        expect((await os('get', '/hotel/settings')).body.settings.weekendPriceOn).toBe(false);
    });

    test('S2: the weekend switch, off and on again', async () => {
        const h = await w.hotel({ weekendNights: [0, 1, 2, 3, 4, 5, 6] });
        const room = await h.room('101', { weekendPriceGhs: '450.00' });
        const total = async () => (await quote(h, `checkIn=${day(3)}&checkOut=${day(4)}`)).body.rooms[0].totalGhs;
        const listed = async () => { w.as(h.owner); return (await os('get', `/hotel/rooms?from=${day(3)}&to=${day(4)}`)).body.rooms[0].stayPriceGhs; };
        expect([await total(), await listed()]).toEqual(['450.00', '450.00']);

        expect((await os('put', '/hotel/settings', { weekendPriceOn: false })).body.settings.weekendPriceOn).toBe(false);
        expect([await total(), await listed()]).toEqual(['300.00', '300.00']);
        const seen = await page(h);
        expect(seen.hotelRooms[0]).toMatchObject({ priceGhs: '300.00', weekendPriceGhs: null, weekendPriceUsdc: null });
        expect(seen.weekendNights).toEqual([]);
        expect((await roomRow(room.id)).weekendPriceGhs.toFixed(2)).toBe('450.00');
        w.as(await w.person('ama'));
        const booked = await ask(h, { roomId: room.id, checkInDate: day(3), checkOutDate: day(4) });
        expect((await row(booked.body.reservation.id)).amountGhs.toFixed(2)).toBe('300.00');

        w.as(h.owner);
        expect((await os('put', '/hotel/settings', { weekendPriceOn: true })).body.settings.weekendPriceOn).toBe(true);
        expect((await page(h)).hotelRooms[0].weekendPriceGhs).toBe('450.00');
        expect((await quote(h, `checkIn=${day(5)}&checkOut=${day(6)}`)).body.rooms[0].totalGhs).toBe('450.00');
    });

    test('S3: day stays need their hours and the hotel\'s times', async () => {
        const h = await w.hotel();
        w.as(h.owner);
        const put = async (body) => { const { status, body: b } = await os('put', '/hotel/settings', body); return [status, b.code || b.settings, b.message]; };
        expect(await put({ dayStayOn: true })).toEqual([400, 'DAY_STAY_NOT_READY',
            'To sell rooms for the day, first say when a day stay begins, when a day stay ends, your check-in time and your check-out time.']);
        expect(await put({ dayStayOn: true, dayStayFrom: '09:00', dayStayUntil: '17:00', checkInTime: '17:00' })).toEqual([400, 'DAY_STAY_NOT_READY',
            'To sell rooms for the day, first say your check-out time.']);
        for (const until of ['09:00', '08:00']) {
            expect(await put({ dayStayFrom: '09:00', dayStayUntil: until })).toEqual([400, 'DAY_HOURS_INVALID', 'A day stay must end later than it begins.']);
        }
        expect((await put({ dayStayFrom: '9am' }))[1]).toBe('INVALID_TIME');
        expect((await put({ dayStayOn: 'yes' })).slice(1)).toEqual(['INVALID_SWITCH', 'Say true or false for day stays.']);
        expect((await put({ weekendPriceOn: 1 })).slice(1)).toEqual(['INVALID_SWITCH', 'Say true or false for a weekend price.']);
        expect((await w.db.businessProfile.findUnique({ where: { id: h.profile.id } })).dayStayFrom).toBeNull();

        const on = await put({ dayStayOn: true, dayStayFrom: '09:00', dayStayUntil: '17:00', ...TIMES });
        expect(on).toMatchObject([200, { dayStayOn: true, dayStayFrom: '09:00', dayStayUntil: '17:00', ...TIMES }, undefined]);
        expect((await put({ checkOutTime: null }))[1]).toBe('DAY_STAY_NOT_READY');
        expect((await put({ dayStayUntil: null }))[1]).toBe('DAY_STAY_NOT_READY');
        // Off, the hours stay for next time and may then be cleared.
        expect((await put({ dayStayOn: false }))[1]).toMatchObject({ dayStayOn: false, dayStayFrom: '09:00', dayStayUntil: '17:00' });
        expect((await put({ dayStayUntil: null, checkOutTime: null }))[1]).toMatchObject({ dayStayUntil: null, checkOutTime: null });
        // Reading is for the desk, changing is not.
        w.as(await h.staff('RECEPTIONIST', ['hotel.front_desk.manage']));
        expect((await os('get', '/hotel/settings')).status).toBe(200);
        expect((await os('put', '/hotel/settings', { dayStayOn: false })).status).toBe(403);
        expect((await os('put', '/hotel/room-price', { kind: 'DAY', allRooms: true, priceGhs: '1' })).status).toBe(403);
    });

    test('S4: the day price of a room, a type and every room', async () => {
        const h = await dayHotel();
        const other = await (await dayHotel()).room('101', { dayPriceGhs: '99.00' });
        w.as(h.owner);
        const made = await os('post', '/hotel/rooms', { roomNumber: '101', roomType: 'STANDARD', basePriceGhs: '300', dayPriceGhs: '120.50' });
        expect(made.status).toBeLessThan(300);
        await os('post', '/hotel/rooms/bulk', { startNumber: 201, endNumber: 202, roomType: 'DELUXE', basePriceGhs: '500', dayPriceGhs: '200' });
        const rooms = () => w.db.hotelRoom.findMany({ where: { businessProfileId: h.profile.id }, orderBy: { roomNumber: 'asc' } });
        const prices = async () => (await rooms()).map((r) => r.dayPriceGhs && r.dayPriceGhs.toFixed(2));
        expect(await prices()).toEqual(['120.50', '200.00', '200.00']);
        const [{ id }] = await rooms();
        expect((await os('patch', `/hotel/rooms/${id}`, { dayPriceGhs: null })).status).toBe(200);
        expect(await prices()).toEqual([null, '200.00', '200.00']);

        const set = async (body) => (await os('put', '/hotel/room-price', { kind: 'DAY', ...body })).body;
        expect((await set({ roomType: 'DELUXE', priceGhs: '210' })).data).toEqual({ kind: 'DAY', count: 2, priceGhs: '210.00', cleared: false, roomId: null, roomType: 'DELUXE' });
        expect((await set({ roomId: id, priceGhs: '90.5' })).data).toMatchObject({ count: 1, priceGhs: '90.50', roomId: id });
        expect(await prices()).toEqual(['90.50', '210.00', '210.00']);
        expect((await set({ allRooms: true, priceGhs: '150' })).data.count).toBe(3);
        expect((await set({ allRooms: true, clear: true })).data).toMatchObject({ count: 3, priceGhs: null, cleared: true });
        expect(await prices()).toEqual([null, null, null]);
        for (const [body, code] of [
            [{ priceGhs: '1' }, 'ROOMS_REQUIRED'], [{ allRooms: true, roomType: 'DELUXE', priceGhs: '1' }, 'ROOMS_REQUIRED'],
            [{ allRooms: true }, 'PRICE_REQUIRED'], [{ roomId: other.id, priceGhs: '1' }, 'ROOM_NOT_FOUND'], [{ roomType: 'NONE', priceGhs: '1' }, 'ROOM_TYPE_NOT_FOUND'],
        ]) expect([body, (await set(body)).code]).toEqual([body, code]);
        for (const bad of ['0', '-5', 'free', '1.234']) expect([bad, (await os('put', '/hotel/room-price', { kind: 'DAY', allRooms: true, priceGhs: bad })).status]).toEqual([bad, 400]);
        expect((await roomRow(other.id)).dayPriceGhs.toFixed(2)).toBe('99.00');
    });

    test('S5: the price of a night and of a weekend night, for one, a type and all', async () => {
        const h = await dayHotel();
        const [one, two, suite] = [await h.room('101'), await h.room('102', { weekendPriceUsdc: 9 }), await h.room('201', { roomType: 'SUITE' })];
        const gone = await h.room('301', { retiredAt: new Date() });
        w.as(await h.staff('STAFF', ['hotel.rates.manage']));
        // Whoever sets prices sees the rooms they are for, and changes nothing else of them.
        expect((await os('get', '/hotel/rooms')).body.rooms).toHaveLength(3);
        expect((await os('patch', `/hotel/rooms/${one.id}`, { floor: 2 })).status).toBe(403);
        const set = async (body) => (await os('put', '/hotel/room-price', body)).body;
        const prices = async (field) => Promise.all([one, two, suite, gone].map(async ({ id }) => (await roomRow(id))[field]?.toFixed(2) ?? null));
        expect((await set({ kind: 'NIGHT', allRooms: true, priceGhs: '350' })).data).toMatchObject({ kind: 'NIGHT', count: 3, priceGhs: '350.00' });
        await set({ kind: 'NIGHT', roomType: 'SUITE', priceGhs: '700' });
        await set({ kind: 'NIGHT', roomId: one.id, priceGhs: '340.50' });
        expect(await prices('basePriceGhs')).toEqual(['340.50', '350.00', '700.00', '300.00']);
        expect(await set({ kind: 'NIGHT', allRooms: true, clear: true })).toMatchObject({ code: 'PRICE_REQUIRED', message: 'A room always has a price for a night. Change it instead.' });
        await set({ kind: 'WEEKEND', roomType: 'STANDARD', priceGhs: '400' });
        expect(await prices('weekendPriceGhs')).toEqual(['400.00', '400.00', null, null]);
        await set({ kind: 'WEEKEND', roomId: two.id, clear: true });
        expect(await prices('weekendPriceGhs')).toEqual(['400.00', null, null, null]);
        expect((await roomRow(two.id)).weekendPriceUsdc).toBeNull();
        for (const kind of [undefined, 'HOUR', 'constructor']) expect((await set({ kind, allRooms: true, priceGhs: '1' })).code).toBe('INVALID_KIND');
    });

    test('S6: the night after a day guest is sold while they are still in the room', async () => {
        const h = await dayHotel();
        const room = await h.room('101', { dayPriceGhs: '120.00' });
        const visitor = await w.person('ama');
        const visit = await h.booking(visitor, room, 0, 1, { dayStay: true, startDatetime: new Date(`${today}T09:00:00Z`), endDatetime: new Date(`${today}T17:00:00Z`), status: 'CHECKED_IN', checkedInAt: new Date(`${today}T09:00:00Z`) });
        await w.db.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: visit.id } });
        const tonight = `checkIn=${day(0)}&checkOut=${day(1)}`;
        const said = async () => {
            w.as(h.owner);
            const listed = (await os('get', `/hotel/rooms?from=${day(0)}&to=${day(1)}`)).body.rooms[0];
            return [(await quote(h, tonight)).body.rooms[0].reason, (await page(h, `?${tonight}`)).hotelRooms[0].notBookableReason, listed.notBookableReason];
        };
        clock('12:00');
        expect(await said()).toEqual([null, null, null]);
        // Past their last hour and still there: the room is theirs until they leave.
        clock('17:30');
        expect(await said()).toEqual(['OCCUPIED', 'OCCUPIED', 'OCCUPIED']);
        w.as(await w.person('kofi'));
        expect((await ask(h, { roomId: room.id, checkInDate: day(0), checkOutDate: day(1) })).body.code).toBe('OCCUPIED');
        // A night guest who has not left holds it as before.
        await w.db.reservation.update({ where: { id: visit.id }, data: { dayStay: false, startDatetime: new Date(day(-1)), endDatetime: new Date(day(0)) } });
        clock('12:00');
        expect(await said()).toEqual(['OCCUPIED', 'OCCUPIED', 'OCCUPIED']);
    });

    test('G1: the page and the quote for a day', async () => {
        const h = await dayHotel({ weekendNights: [0, 1, 2, 3, 4, 5, 6] });
        const room = await h.room('101', { dayPriceGhs: '120.00', weekendPriceGhs: '450.00' });
        await h.room('102');
        // The night calendar does not price a day.
        await w.db.hotelRateOverride.create({ data: { businessProfileId: h.profile.id, roomId: room.id, date: new Date(day(3)), priceUsdc: 0, priceGhs: '900.00' } });
        const seen = await page(h, `?day=${day(3)}`);
        expect(seen.dayStay).toEqual({ from: '09:00', until: '17:00' });
        expect(seen.hotelRooms.map((r) => [r.roomNumber, r.dayPriceGhs, r.bookable, r.notBookableReason, r.notBookableText]).sort()).toEqual([
            ['101', '120.00', true, null, null], ['102', null, false, 'NO_PRICE', 'This room is not sold for the day.'],
        ]);
        const res = await quote(h, `day=${day(3)}&guests=2`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00', nights: 0 });
        const of = (answer, number) => answer.body.rooms.find((r) => r.roomNumber === number);
        expect(of(res, '101')).toMatchObject({ roomId: room.id, bookable: true, totalGhs: '120.00', nightly: [], payCurrency: null, feeGhs: null });
        expect(of(res, '102')).toMatchObject({ bookable: false, reason: 'NO_PRICE', totalGhs: null });
        expect(of(await quote(h, `day=${day(3)}&guests=3`), '101')).toMatchObject({ bookable: false, reason: 'TOO_SMALL' });
        for (const [wrong, code] of [['2027-02-30', 'DATES_INVALID'], ['tomorrow', 'DATES_INVALID'], ['', 'DATES_INVALID'], [day(-1), 'DATES_PAST']]) {
            const no = await quote(h, `day=${wrong}`);
            expect([wrong, no.status, no.body.code]).toEqual([wrong, 400, code]);
        }
        // The staff's own list says the same.
        w.as(h.owner);
        expect((await os('get', `/hotel/rooms?day=${day(3)}`)).body.rooms.map((r) => [r.roomNumber, r.bookable, r.stayPriceGhs, r.notBookableReason]))
            .toEqual([['101', true, '120.00', null], ['102', false, null, 'NO_PRICE']]);
        // Switched off, the prices stay on the rooms and nobody sees them.
        await os('put', '/hotel/settings', { dayStayOn: false });
        const off = await page(h);
        expect([off.dayStay, ...off.hotelRooms.map((r) => r.dayPriceGhs)]).toEqual([null, null, null]);
        expect((await roomRow(room.id)).dayPriceGhs.toFixed(2)).toBe('120.00');
    });

    test('G2: a guest books the day and reads it as a day', async () => {
        const h = await dayHotel();
        const room = await h.room('101', { dayPriceGhs: '120.00' });
        const unsold = await h.room('102');
        const guest = await w.person('ama');
        w.as(guest);
        const res = await ask(h, { roomId: room.id, stay: 'DAY', day: day(3), partySize: 2 });
        expect(res.status).toBe(201);
        const { id } = res.body.reservation;
        const booked = await row(id);
        expect(booked).toMatchObject({ dayStay: true, status: 'PENDING', currency: 'GHS', startDatetime: at('09:00', 3), endDatetime: at('17:00', 3), partySize: 2 });
        expect(booked.amountGhs.toFixed(2)).toBe('120.00');
        const words = w.told(h.owner)[0].body;
        expect(words).toMatch(/\d{1,2} \w{3}, 09:00 to 17:00, day stay/);
        expect(words).not.toMatch(/night/);
        const one = (await mine('get', `/${id}`)).body.reservation;
        expect(one).toMatchObject({ kind: 'DAY', from: '09:00', until: '17:00', checkInTime: '09:00', checkOutTime: '17:00' });
        expect((await mine('get', '/me')).body.reservations[0]).toMatchObject({ id, kind: 'DAY', from: '09:00', until: '17:00' });
        w.as(h.owner);
        expect((await mine('get', `/business/${h.profile.bizId}`)).body.reservations[0]).toMatchObject({ id, kind: 'DAY', from: '09:00', until: '17:00' });

        w.as(guest);
        for (const [body, status, code] of [
            [{ roomId: unsold.id, stay: 'DAY', day: day(3) }, 409, 'NO_PRICE'],
            [{ roomId: room.id, stay: 'DAY' }, 400, 'DATES_INVALID'],
            [{ roomId: room.id, stay: 'WEEK', day: day(4) }, 400, 'INVALID_STAY'],
            [{ roomId: room.id, stay: 'DAY', day: day(-1) }, 400, 'DATES_PAST'],
        ]) {
            const no = await ask(h, body);
            expect([body, no.status, no.body.code]).toEqual([body, status, code]);
        }
        w.as(await w.person('kofi'));
        const taken = await ask(h, { roomId: room.id, stay: 'DAY', day: day(3) });
        expect([taken.status, taken.body.code]).toEqual([409, 'BOOKED']);
        expect(await w.db.reservation.count({ where: { businessProfileId: h.profile.id } })).toBe(1);
    });

    test('G3: today can be booked until one hour before the end', async () => {
        const h = await dayHotel();
        const room = await h.room('101', { dayPriceGhs: '120.00' });
        w.as(await w.person('ama'));
        clock('16:01');
        expect((await quote(h, `day=${today}`)).body).toMatchObject({ code: 'DAY_STAY_TOO_LATE', message: 'It is too late for a day stay today. Choose another day.' });
        expect((await ask(h, { roomId: room.id, stay: 'DAY', day: today })).body.code).toBe('DAY_STAY_TOO_LATE');
        clock('16:00');
        expect((await quote(h, `day=${today}`)).body.rooms[0].bookable).toBe(true);
        const res = await ask(h, { roomId: room.id, stay: 'DAY', day: today });
        expect(res.status).toBe(201);
        // The hotel has until the day is over to answer, not longer.
        expect((await row(res.body.reservation.id)).expiresAt.getTime()).toBeLessThanOrEqual(at('17:00').getTime());
    });

    test('G4: the same request twice is one booking; the night is another request', async () => {
        const h = await dayHotel();
        const room = await h.room('101', { dayPriceGhs: '120.00' });
        w.as(await w.person('ama'));
        const body = { roomId: room.id, stay: 'DAY', day: day(3) };
        const first = await ask(h, body, 'visit-1');
        const again = await ask(h, body, 'visit-1');
        expect([first.status, again.body.reservation.id]).toEqual([201, first.body.reservation.id]);
        const night = await ask(h, { roomId: room.id, stay: 'NIGHT', checkInDate: day(3), checkOutDate: day(4) }, 'visit-1');
        expect([night.status, night.body.message]).toEqual([409, 'Idempotency-Key was already used for a different reservation.']);
        // Without a key of their own the two are told apart as well.
        const one = await ask(h, { ...body, day: day(5) });
        const two = await ask(h, { roomId: room.id, checkInDate: day(5), checkOutDate: day(6) });
        expect([one.status, two.status]).toEqual([201, 201]);
        expect(two.body.reservation.id).not.toBe(one.body.reservation.id);
    });

    test('G5: one room is sold for the day and for that same night', async () => {
        const h = await dayHotel();
        const room = await h.room('101', { dayPriceGhs: '120.00' });
        const [ama, kofi] = [await w.person('ama'), await w.person('kofi')];
        w.as(kofi);
        expect((await ask(h, { roomId: room.id, checkInDate: day(3), checkOutDate: day(5) })).status).toBe(201);
        // The day the night guest arrives and the day they leave; not in between.
        const byDay = async (n) => (await quote(h, `day=${day(n)}`)).body.rooms.find((r) => r.roomId === room.id);
        expect([(await byDay(3)).bookable, (await byDay(4)).bookable, (await byDay(5)).bookable]).toEqual([true, false, true]);
        w.as(ama);
        expect((await ask(h, { roomId: room.id, stay: 'DAY', day: day(3) })).status).toBe(201);
        expect(await byDay(3)).toMatchObject({ bookable: false, reason: 'BOOKED' });
        // The other way round: let for the day first, still open for the night after it.
        const second = await h.room('102', { dayPriceGhs: '120.00' });
        await h.booking(ama, second, 3, 4, forDay(3));
        const nights = async (from, to) => (await quote(h, `checkIn=${day(from)}&checkOut=${day(to)}`)).body.rooms.find((r) => r.roomId === second.id);
        expect((await nights(3, 4)).bookable).toBe(true);
        expect(await nights(2, 4)).toMatchObject({ bookable: false, reason: 'BOOKED' });
        // A hotel whose day runs past its check-in time cannot sell both.
        await w.db.businessProfile.update({ where: { id: h.profile.id }, data: { dayStayUntil: '17:30' } });
        const third = await h.room('103', { dayPriceGhs: '120.00' });
        await h.booking(kofi, third, 3, 4);
        expect((await quote(h, `day=${day(3)}`)).body.rooms.find((r) => r.roomId === third.id)).toMatchObject({ bookable: false, reason: 'BOOKED' });
    });

    test.each(['DAY', 'NIGHT'])('G6: two guests ask for the same room at once (%s)', async (stay) => {
        const h = await dayHotel();
        const room = await h.room('101', { dayPriceGhs: '120.00' });
        const controller = require('../controllers/hotelMarketplaceController');
        const call = (user) => new Promise((resolve, reject) => {
            const res = { statusCode: 200, locals: {}, status(c) { this.statusCode = c; return this; }, json(body) { resolve({ status: this.statusCode, body }); return this; } };
            controller.createHotelReservation({
                app: w.app, user, params: { bizId: h.profile.bizId }, headers: {}, get: () => undefined, query: {},
                body: stay === 'DAY' ? { roomId: room.id, stay, day: day(3) }
                    : { roomId: room.id, stay, checkInDate: day(3), checkOutDate: day(4) },
            }, res).catch(reject);
        });
        const guests = [await w.person('ama'), await w.person('kofi')];
        const answers = await Promise.all(guests.map(call));
        expect(answers.map((r) => r.status).sort()).toEqual([201, 409]);
        const winner = answers.findIndex(r => r.status === 201);
        const retry = await call(guests[winner]);
        expect(retry.body.reservation.id).toBe(answers[winner].body.reservation.id);
        expect(await w.db.reservation.count({ where: { businessProfileId: h.profile.id, status: 'PENDING' } })).toBe(1);
    });
});
