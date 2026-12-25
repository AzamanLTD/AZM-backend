'use strict';

/**
 * ROOMS AND PRICES FROM THE PHONE (real PostgreSQL, real routes and rights).
 *
 *   C1. A room is added and edited with beds, floor, prices and up to ten
 *       pictures in order, from our own uploads only; bulk takes the same and
 *       names the numbers it left alone.
 *   C2. The front desk's right reads the rooms and the week; it changes none.
 *   C3. Days closed: the last day is counted in, they are listed with the rooms
 *       and the week, and lifted by id; a booking inside them is a plain no.
 *   C4. A room is retired and brought back; not while a booking stands.
 *   C5. Another hotel's room, closure or type answers like a missing one.
 *   C6. The three ways of checking in take the same two rights.
 *   D1. One price for a run of nights or a set of them, all or none.
 *   D2. Calendar, quote and booking give the same figure to the pesewa.
 *   D3. The hotel picks its weekend: an older hotel keeps Saturday and Sunday
 *       until it does, a new one starts with Friday and Saturday.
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

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const OS = '/api/business-os';

run('rooms and prices from the phone (real PostgreSQL)', () => {
    jest.setTimeout(90000);
    let w;
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    beforeAll(() => { process.env.CLOUDINARY_CLOUD_NAME = 'ours'; w = createWorld(); });
    afterAll(async () => {
        if (cloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = cloud;
        await w.close();
    });
    const pic = (n) => `https://res.cloudinary.com/ours/image/upload/v1/room${n}.jpg`;
    const call = (method, path, body) => request(w.app)[method](`${OS}${path}`).send(body);

    test('C1: add, edit and bulk, with pictures in order', async () => {
        const h = await w.hotel();
        w.as(h.owner);
        const made = await call('post', '/hotel/rooms', {
            roomNumber: '101', roomType: 'DELUXE', floor: 1, capacity: 3, bedConfig: '1 King + 1 Single', basePriceGhs: '450', weekendPriceGhs: '520.50',
            amenities: ['AC', 'WIFI'], imageUrls: [pic(3), pic(1), pic(2)],
        });
        expect(made.status).toBe(201);
        const { room } = made.body;
        expect(room).toMatchObject({ bedConfig: '1 King + 1 Single', floor: 1, capacity: 3, imageUrls: [pic(3), pic(1), pic(2)], basePriceGhs: 450, weekendPriceGhs: 520.5 });

        const reordered = await call('patch', `/hotel/rooms/${room.id}`, { imageUrls: [pic(2), pic(3)], bedConfig: '2 Queen', floor: 2, weekendPriceGhs: null });
        expect(reordered.body.data).toMatchObject({ imageUrls: [pic(2), pic(3)], bedConfig: '2 Queen', floor: 2, weekendPriceGhs: null, basePriceGhs: 450 });

        const elsewhere = await call('patch', `/hotel/rooms/${room.id}`, { imageUrls: ['https://example.com/a.jpg'] });
        expect(elsewhere.status).toBe(400);
        const eleven = await call('patch', `/hotel/rooms/${room.id}`, { imageUrls: Array.from({ length: 11 }, (_, i) => pic(i)) });
        expect(eleven.body.code).toBe('TOO_MANY_PICTURES');
        expect((await w.db.hotelRoom.findUnique({ where: { id: room.id } })).imageUrls).toEqual([pic(2), pic(3)]);
        expect((await call('post', '/hotel/rooms', { roomNumber: '101' })).body).toMatchObject({ code: 'ROOM_NUMBER_TAKEN', message: 'You already have a room 101.' });

        const bulk = await call('post', '/hotel/rooms/bulk', { startNumber: 100, endNumber: 103, roomType: 'STANDARD', floor: 1, bedConfig: '1 Queen', basePriceGhs: '300', capacity: 2, imageUrls: [pic(9)] });
        expect(bulk.body.data).toEqual({ count: 3, skipped: ['101'] });
        const list = (await call('get', '/hotel/rooms?floor=1')).body.rooms;
        expect(list.map((r) => r.roomNumber)).toEqual(['100', '102', '103']);
        expect(list[0]).toMatchObject({ bedConfig: '1 Queen', imageUrls: [pic(9)], bookable: true, ready: true, retired: false, blocks: [] });
    });

    test('C2: the desk reads rooms and the week, and changes nothing', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        w.as(await h.staff('RECEPTIONIST', ['hotel.front_desk.manage']));
        expect((await call('get', '/hotel/rooms')).status).toBe(200);
        expect((await call('get', '/hotel/room-rack?days=7')).status).toBe(200);
        expect((await call('patch', `/hotel/rooms/${room.id}`, { floor: 3 })).status).toBe(403);
        expect((await call('post', `/hotel/rooms/${room.id}/retire`)).status).toBe(403);
        expect((await call('put', '/hotel/rates', { from: day(1), allRooms: true, priceGhs: '1' })).status).toBe(403);
        w.as(await h.staff('CHEF', ['orders.view']));
        expect((await call('get', '/hotel/rooms')).status).toBe(403);
    });

    test('C3: closed days, the last one counted in, listed and lifted', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        await h.booking(guest, room, 13, 15);
        w.as(h.owner);
        const one = await call('post', `/hotel/rooms/${room.id}/block`, { startDate: day(10), endDate: day(10), reason: 'Painting' });
        expect(one.status).toBe(200);
        expect(one.body.data).toMatchObject({ firstDay: day(10), lastDay: day(10), reason: 'Painting' });
        const clash = await call('post', `/hotel/rooms/${room.id}/block`, { startDate: day(12), endDate: day(13) });
        expect(clash.status).toBe(409);
        expect(clash.body).toMatchObject({ code: 'ROOM_HAS_BOOKINGS' });
        expect(clash.body.message).toMatch(/^Room 101 is booked .+ to .+\. Give the guest another room first\.$/);
        expect((await call('post', `/hotel/rooms/${room.id}/block`, { startDate: day(12), endDate: day(11) })).status).toBe(400);
        // The last closed day is the day before the booking: both stand.
        const upTo = await call('post', `/hotel/rooms/${room.id}/block`, { startDate: day(12), endDate: day(12) });
        expect(upTo.status).toBe(200);

        const listed = (await call('get', '/hotel/rooms')).body.rooms[0];
        expect(listed.blocks.map((b) => [b.firstDay, b.lastDay])).toEqual([[day(10), day(10)], [day(12), day(12)]]);
        const [rack] = (await call('get', `/hotel/room-rack?date=${day(9)}&days=7`)).body.rack;
        expect(rack.blocks).toHaveLength(2);
        expect(rack.stays).toHaveLength(1);
        expect(rack.stays[0]).toMatchObject({ guestName: guest.username, status: 'CONFIRMED' });
        const night = async (n) => (await call('get', `/hotel/rooms?from=${day(n)}&to=${day(n + 1)}`)).body.rooms[0];
        expect(await night(9)).toMatchObject({ bookable: true });
        expect(await night(10)).toMatchObject({ bookable: false, notBookableReason: 'BLOCKED' });
        expect(await night(11)).toMatchObject({ bookable: true });
        expect((await call('delete', `/hotel/rooms/block/${one.body.data.id}`)).status).toBe(200);
        expect(await night(10)).toMatchObject({ bookable: true });
    });

    test('C4: a room is let go only when nobody has booked it, and comes back', async () => {
        const h = await w.hotel();
        const [room, kept] = [await h.room('101'), await h.room('102')];
        const booking = await h.booking(await w.person('ama'), room, 20, 22);
        w.as(h.owner);
        const no = await call('post', `/hotel/rooms/${room.id}/retire`);
        expect(no.status).toBe(409);
        expect(no.body).toEqual({ success: false, code: 'ROOM_HAS_BOOKINGS', message: 'Room 101 has a booking. Give the guest another room or cancel it first.' });
        await w.db.reservation.update({ where: { id: booking.id }, data: { status: 'CANCELLED_BUSINESS' } });
        expect((await call('post', `/hotel/rooms/${room.id}/retire`)).status).toBe(200);
        expect((await call('get', '/hotel/rooms')).body.rooms.map((r) => r.id)).toEqual([kept.id]);
        expect((await call('get', '/hotel/rooms?retired=only')).body.rooms[0]).toMatchObject({ id: room.id, retired: true, bookable: false });
        expect((await call('patch', `/hotel/rooms/${room.id}/status`, { status: 'AVAILABLE' })).body.code).toBe('ROOM_RETIRED');
        expect((await call('post', '/hotel/rooms', { roomNumber: '101' })).body.code).toBe('ROOM_RETIRED');
        const quote = (await request(w.app).get(`/api/marketplace/business/${h.profile.bizId}/stay-quote?checkIn=${day(20)}&checkOut=${day(21)}`)).body;
        expect(quote.rooms.map((r) => r.roomId)).toEqual([kept.id]);
        expect((await call('post', `/hotel/rooms/${room.id}/bring-back`)).body.room).toMatchObject({ status: 'AVAILABLE', retiredAt: null });
        expect((await call('get', '/hotel/rooms')).body.rooms).toHaveLength(2);
    });

    test('C5: another hotel\'s ids are missing ones', async () => {
        const [h, other] = [await w.hotel(), await w.hotel()];
        const theirs = await other.room('901', { roomType: 'PENTHOUSE' });
        await h.room('101');
        const block = await w.db.hotelRoomBlock.create({ data: { roomId: theirs.id, startDate: new Date(day(5)), endDate: new Date(day(6)) } });
        w.as(h.owner);
        for (const res of [
            await call('patch', `/hotel/rooms/${theirs.id}`, { floor: 2 }),
            await call('post', `/hotel/rooms/${theirs.id}/retire`),
            await call('post', `/hotel/rooms/${theirs.id}/bring-back`),
            await call('post', `/hotel/rooms/${theirs.id}/block`, { startDate: day(8), endDate: day(8) }),
            await call('delete', `/hotel/rooms/block/${block.id}`),
            await call('put', '/hotel/rates', { roomId: theirs.id, from: day(3), priceGhs: '1' }),
            await call('put', '/hotel/rates', { roomType: 'PENTHOUSE', from: day(3), priceGhs: '1' }),
            await call('get', `/hotel/rate-calendar?roomId=${theirs.id}`),
        ]) expect(res.status).toBe(404);
        expect(await w.db.hotelRateOverride.count({ where: { businessProfileId: { in: [h.profile.id, other.profile.id] } } })).toBe(0);
        // A business id in the body is not listened to.
        const made = await call('post', '/hotel/rooms', { roomNumber: '102', businessProfileId: other.profile.id });
        expect(made.body.room.businessProfileId).toBe(h.profile.id);
    });

    test('C6: scan, ID and the desk take the same two rights', async () => {
        const h = await w.hotel();
        const stay = await h.booking(await w.person('ama'), await h.room('101'), 0, 1);
        const ways = async () => [
            await request(w.app).patch(`/api/reservations/${stay.id}/checkin`).send({}),
            await request(w.app).post(`/api/reservations/${stay.id}/checkin-by-id`).send({ azamanId: 'AZM-000000000' }),
            await request(w.app).get('/api/marketplace/checkin/search?azamanId=AZM-000000000'),
            await request(w.app).post('/api/marketplace/checkin/verify').send({ token: 'nonsense' }),
            await request(w.app).post('/api/marketplace/business/checkin').send({ token: 'nonsense' }),
        ].map((r) => r.status);
        for (const right of ['hotel.front_desk.manage', 'reservations.manage']) {
            w.as(await h.staff('RECEPTIONIST', [right]));
            expect(await ways()).not.toContain(403);
        }
        w.as(await h.staff('CHEF', ['orders.view']));
        expect(await ways()).toEqual([403, 403, 403, 403, 403]);
    });

    test('D1: a run or a set of nights, all or none', async () => {
        const h = await w.hotel();
        await h.room('101');
        w.as(h.owner);
        const run1 = await call('put', '/hotel/rates', { roomType: 'STANDARD', from: day(10), to: day(12), priceGhs: '410.25', note: 'Festival' });
        expect(run1.body.data).toEqual({ nights: [day(10), day(11), day(12)], count: 3, priceGhs: '410.25', cleared: false, roomId: null, roomType: 'STANDARD' });
        await call('put', '/hotel/rates', { roomType: 'STANDARD', nights: [day(12), day(20)], priceGhs: '500' });
        const rows = () => w.db.hotelRateOverride.findMany({ where: { businessProfileId: h.profile.id }, orderBy: { date: 'asc' } });
        expect((await rows()).map((r) => [r.date.toISOString().slice(0, 10), r.priceGhs.toFixed(2)]))
            .toEqual([[day(10), '410.25'], [day(11), '410.25'], [day(12), '500.00'], [day(20), '500.00']]);
        // One bad night and none are changed.
        for (const body of [
            { roomType: 'STANDARD', nights: [day(10), '2027-02-30'], priceGhs: '1' },
            { roomType: 'STANDARD', nights: [day(-1), day(10)], priceGhs: '1' },
            { roomType: 'STANDARD', from: day(10), to: day(9), priceGhs: '1' },
            { roomType: 'STANDARD', from: day(10), to: day(500), priceGhs: '1' },
            { roomType: 'STANDARD', from: day(10), priceGhs: '1.234' },
            { roomType: 'STANDARD', from: day(10) },
            { from: day(10), priceGhs: '1' },
        ]) expect((await call('put', '/hotel/rates', body)).status).toBe(400);
        expect(await rows()).toHaveLength(4);
        expect((await call('put', '/hotel/rates', { roomType: 'STANDARD', from: day(10), to: day(20), clear: true })).status).toBe(200);
        expect(await rows()).toEqual([]);
    });

    test('D1b: a wider choice replaces the narrower ones, and says whose price it is', async () => {
        const h = await w.hotel();
        const [one] = [await h.room('101'), await h.room('102'), await h.room('201', { roomType: 'SUITE' })];
        w.as(h.owner);
        const put = (body) => call('put', '/hotel/rates', { from: day(10), to: day(11), ...body });
        const cells = async (n = 10) => (await call('get', `/hotel/rate-calendar?from=${day(n)}&days=1`)).body.data.calendar[0].cells;
        const says = ({ priceGhs, samePrice, overrideFor }) => [priceGhs, samePrice, overrideFor];
        expect(says((await cells()).STANDARD)).toEqual(['300.00', true, null]);
        await put({ roomId: one.id, priceGhs: '250' });
        await put({ roomType: 'SUITE', priceGhs: '900' });
        expect(says((await cells()).STANDARD)).toEqual(['250.00', false, 'ROOM']);
        expect(says((await cells()).SUITE)).toEqual(['900.00', true, 'TYPE']);
        // The type: its rooms follow, the other type stays.
        await put({ roomType: 'STANDARD', priceGhs: '400' });
        expect(says((await cells()).STANDARD)).toEqual(['400.00', true, 'TYPE']);
        expect(says((await cells()).SUITE)).toEqual(['900.00', true, 'TYPE']);
        // Every room means every room, on those nights only.
        await put({ roomId: one.id, from: day(12), to: day(12), priceGhs: '111' });
        await put({ allRooms: true, priceGhs: '500' });
        expect(Object.values(await cells()).map(says)).toEqual([['500.00', true, 'ALL'], ['500.00', true, 'ALL']]);
        expect(says((await cells(12)).STANDARD)).toEqual(['111.00', false, 'ROOM']);
        // Back to the usual price for all of them.
        await put({ roomId: one.id, priceGhs: '250' });
        await put({ allRooms: true, clear: true });
        expect(Object.values(await cells()).map(says)).toEqual([['300.00', true, null], ['300.00', true, null]]);
    });

    test('D2: calendar, quote and booking say the same to the pesewa', async () => {
        const h = await w.hotel();
        const a = await h.room('101', { basePriceGhs: '333.33', weekendPriceGhs: '444.44' });
        const b = await h.room('102', { basePriceGhs: '390.10' });
        w.as(h.owner);
        // The older way (two prices for one night) and the newer, side by side.
        const date = new Date(day(31));
        await w.db.hotelRateOverride.create({ data: { businessProfileId: h.profile.id, date, priceGhs: '999.99' } });
        await call('put', '/hotel/rates', { roomType: 'STANDARD', from: day(31), priceGhs: '501.07' });
        await call('put', '/hotel/rates', { roomId: b.id, from: day(32), priceGhs: '275.05' });
        const calendar = (await call('get', `/hotel/rate-calendar?from=${day(30)}&days=7`)).body.data.calendar;
        const guest = await w.person('ama');
        w.as(guest);
        const quote = (await request(w.app).get(`/api/marketplace/business/${h.profile.bizId}/stay-quote?checkIn=${day(30)}&checkOut=${day(37)}`)).body;
        const totals = {};
        for (const room of [a, b]) {
            const cells = calendar.map((d) => { const c = d.cells.STANDARD; return c.samePrice ? c.priceGhs : c.rooms.find((r) => r.roomId === room.id).priceGhs; });
            const quoted = quote.rooms.find((r) => r.roomId === room.id);
            expect(quoted.nightly.map((n) => n.priceGhs)).toEqual(cells);
            totals[room.id] = quoted.totalGhs;
        }
        expect(calendar[1].cells.STANDARD).toMatchObject({ priceGhs: '501.07', samePrice: true, hasOverride: true });
        expect(calendar[2].cells.STANDARD).toMatchObject({ priceGhs: '275.05', samePrice: false });
        const booked = await request(w.app).post(`/api/marketplace/business/${h.profile.bizId}/reservations`).send({ roomId: a.id, checkInDate: day(30), checkOutDate: day(37) });
        expect(booked.status).toBe(201);
        expect((await w.db.reservation.findUnique({ where: { id: booked.body.reservation.id } })).amountGhs.toFixed(2)).toBe(totals[a.id]);
    });

    test('D3: the hotel chooses its weekend; until then an older hotel keeps its own', async () => {
        const h = await w.hotel();
        await h.room('101', { basePriceGhs: '100.00', weekendPriceGhs: '150.00' });
        w.as(h.owner);
        const settings = async () => (await call('get', '/hotel/settings')).body.settings;
        const dear = async () => (await call('get', '/hotel/rate-calendar?days=7')).body.data.calendar
            .filter((d) => d.cells.STANDARD.priceGhs === '150.00').map((d) => new Date(d.date).getUTCDay()).sort();
        // Made today: Friday and Saturday nights.
        // Its one room has a weekend price, so it reads as on; day stays are off.
        expect(await settings()).toEqual({
            weekendPriceOn: true, weekendNights: [5, 6], checkInTime: null, checkOutTime: null, dayStayOn: false, dayStayFrom: null, dayStayUntil: null,
        });
        expect(await dear()).toEqual([5, 6]);
        // From before the choice existed: Saturday and Sunday nights.
        await w.db.$executeRaw`UPDATE "BusinessProfile" SET "weekendNights" = NULL WHERE id = ${h.profile.id}`;
        expect((await settings()).weekendNights).toEqual([0, 6]);
        expect(await dear()).toEqual([0, 6]);
        const put = await call('put', '/hotel/settings', { weekendNights: [6, 5, 4] });
        expect(put.body.settings.weekendNights).toEqual([4, 5, 6]);
        expect(await dear()).toEqual([4, 5, 6]);
        for (const weekendNights of [[], [7], ['5'], 5]) expect((await call('put', '/hotel/settings', { weekendNights })).status).toBe(400);
        expect((await call('put', '/hotel/settings', { checkInTime: '25:00' })).status).toBe(400);
        expect((await settings()).weekendNights).toEqual([4, 5, 6]);
    });
});
