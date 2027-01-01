'use strict';

/**
 * WALK-INS AND THE ROOM BILL (real PostgreSQL, real routes and rights).
 *
 *   E1. A walk-in ends at the checkout day, as a booking does: one night leaves
 *       tomorrow night to whoever booked it.
 *   E2. A guest without an Azaman account is taken by name and phone, shows by
 *       name on the desk and the rack, and checks out.
 *   E3. What cannot be: no guest named, a bad phone, too many nights, too many
 *       people, a deposit over the price, another hotel's room.
 *   E4. The desk and marketplace compete for the last room tonight.
 *   E4. Online and desk guests racing for the last room cannot both book.
 *   E5. Two requests for the same booking return the same reservation.
 *   E6. A cancelled night can be blocked and reopened without reviving a stale request.
 *   F1. Nights paid straight to the hotel are not on the room bill.
 *   F2. A deposit the desk took comes off the nights, on the bill and in what
 *       the guest is asked to pay outside.
 *   F3. Paid straight to the hotel after the bill opened: the nights come off.
 *       Brought or settled with them on it, they are paid there and nowhere else.
 *   F4. While proof of that payment waits, the bill is not brought or settled.
 */
// Keep the two concurrent requests independent of the suite's single w.as user.
const mockActors = new Map();
function mockSignIn(req, _res, next) {
    req.user = mockActors.get(req.get('x-test-actor')) ?? global.__STAY_USER__;
    next();
}
jest.mock('../middleware/authMiddleware', () => ({
    protect: mockSignIn,
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: mockSignIn, checkBan: (_req, _res, next) => next() };
});
jest.mock('../services/webhookDispatcher', () => ({ dispatch: async () => {} }));

const request = require('supertest');
const { createWorld, day } = require('./helpers/stayHotel');
const folio = require('../services/stayFolioService');
const { STAY } = require('../services/outsidePayments/kinds');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const OS = '/api/business-os';

run('walk-ins and the room bill (real PostgreSQL)', () => {
    jest.setTimeout(90000);
    let w;
    const rooms = (on) => w.db.globalSettings.upsert({ where: { id: 1 }, update: { stayFolioEnabled: on }, create: { id: 1, stayFolioEnabled: on } });
    beforeAll(async () => { w = createWorld(); await rooms(true); });
    afterAll(async () => { await rooms(false); await w.close(); });

    const walkIn = (body) => request(w.app).post(`${OS}/hotel/front-desk/walk-in`).send(body);

    test('E1: one night leaves tomorrow night to whoever booked it', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        const tomorrow = await h.booking(await w.person('ama'), room, 1, 3);
        const guest = await w.person('kofi');
        const desk = await h.staff('RECEPTIONIST');
        w.as(desk);
        const before = Date.now();
        const res = await walkIn({ customerId: guest.id, roomId: room.id, nights: 1 });
        expect(res.status).toBe(200);
        const row = await w.db.reservation.findUnique({ where: { id: res.body.data.id } });
        expect([row.startDatetime, row.endDatetime].map((d) => d.toISOString())).toEqual([`${day(0)}T00:00:00.000Z`, `${day(1)}T00:00:00.000Z`]);
        expect(row.checkedInAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(row).toMatchObject({ status: 'CHECKED_IN', customerId: guest.id, guestName: null, metadata: { by: desk.id } });
        expect(row.amountGhs.toFixed(2)).toBe('300.00');
        expect((await w.db.reservation.findUnique({ where: { id: tomorrow.id } })).status).toBe('CONFIRMED');
    });

    test('E2: a traveller without Azaman, by name and phone, from arrival to checkout', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        w.as(await h.staff('RECEPTIONIST'));
        const res = await walkIn({ guestName: '  Yaa   Asante ', guestPhone: '024 412 3456', roomId: room.id, nights: 2, partySize: 2, notes: 'Late dinner' });
        expect(res.status).toBe(200);
        const { id } = res.body.data;
        expect(await w.db.reservation.findUnique({ where: { id } })).toMatchObject({ customerId: null, guestName: 'Yaa Asante', guestPhone: '+233244123456', partySize: 2, customerNotes: 'Late dinner' });
        const { overview } = (await request(w.app).get(`${OS}/hotel/front-desk`)).body;
        expect(overview.inHouseList[0]).toMatchObject({ id, guest: { name: 'Yaa Asante', phone: '+233244123456', hasAzaman: false }, customer: { id: null, username: 'Yaa Asante' } });
        expect((await request(w.app).get(`${OS}/hotel/room-rack`)).body.rack[0]).toMatchObject({ isOccupied: true, guestName: 'Yaa Asante' });
        const list = await request(w.app).get(`/api/reservations/business/${h.profile.bizId}`);
        expect(list.status).toBe(200);
        expect(list.body.reservations[0].guest.name).toBe('Yaa Asante');
        // Nobody to scan or type an AZM-ID for, and nobody to send a proof.
        expect((await request(w.app).post(`/api/reservations/${id}/checkin-by-id`).send({ azamanId: 'AZM-123456789' })).status).toBe(409);
        expect(await w.db.$transaction((tx) => STAY.load(tx, id, { lock: true }))).toBeNull();
        const out = await request(w.app).patch(`/api/reservations/${id}/checkout`);
        expect(out.status).toBe(200);
        expect((await w.db.hotelRoom.findUnique({ where: { id: room.id } })).status).toBe('CLEANING');
    });

    test('E3: what cannot be is said plainly, and takes no room', async () => {
        const h = await w.hotel();
        const room = await h.room('101');
        const theirs = await (await w.hotel()).room('101');
        w.as(h.owner);
        const base = { guestName: 'Yaa', roomId: room.id, nights: 1 };
        for (const [body, code] of [
            [{ ...base, guestName: ' ' }, 'GUEST_REQUIRED'],
            [{ ...base, guestPhone: '12' }, 'INVALID_PHONE'],
            [{ ...base, nights: 61 }, 'INVALID_NIGHTS'],
            [{ ...base, nights: 1.5 }, 'INVALID_NIGHTS'],
            [{ ...base, partySize: 3 }, 'TOO_SMALL'],
            [{ ...base, depositGhs: '300.01' }, 'DEPOSIT_TOO_LARGE'],
            [{ ...base, roomId: theirs.id }, 'ROOM_NOT_FOUND'],
            [{ customerId: 999999999, roomId: room.id }, 'CUSTOMER_NOT_FOUND'],
        ]) {
            const res = await walkIn(body);
            expect([code, res.body.code]).toEqual([code, code]);
        }
        expect(await w.db.hotelRoom.findUnique({ where: { id: room.id } })).toMatchObject({ status: 'AVAILABLE', currentReservationId: null });
        expect(await w.db.reservation.count({ where: { businessProfileId: h.profile.id } })).toBe(0);
    });

    test('E4: a walk-in and online guest cannot both take the last room tonight', async () => {
        const h = await w.hotel();
        const room = await h.room('104');
        const desk = await h.staff('RECEPTIONIST');
        const visitor = await w.person('visitor');
        const online = await w.person('online');
        w.as(null);
        mockActors.set('desk', { id: desk.id, username: desk.username });
        mockActors.set('online', { id: online.id, username: online.username });
        try {
            const [counter, web] = await Promise.all([
                walkIn({ customerId: visitor.id, roomId: room.id, nights: 1 }).set('x-test-actor', 'desk'),
                request(w.app).post(`/api/marketplace/business/${h.profile.bizId}/reservations`)
                    .set('x-test-actor', 'online')
                    .send({ roomId: room.id, checkInDate: day(0), checkOutDate: day(1) }),
            ]);
            expect([[200, 409], [409, 201]]).toContainEqual([counter.status, web.status]);
            const deskWon = counter.status === 200;
            const rows = await w.db.reservation.findMany({ where: { businessProfileId: h.profile.id } });
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                id: deskWon ? counter.body.data.id : web.body.reservation.id,
                customerId: deskWon ? visitor.id : online.id,
                serviceItemId: room.id,
                status: deskWon ? 'CHECKED_IN' : 'PENDING',
                currency: 'GHS',
            });
            expect(rows[0].amountGhs.toFixed(2)).toBe('300.00');
            expect(await w.db.hotelRoom.findUnique({ where: { id: room.id } })).toMatchObject({
                currentReservationId: deskWon ? rows[0].id : null,
                status: deskWon ? 'OCCUPIED' : 'AVAILABLE',
            });
        } finally {
            mockActors.clear();
        }
    });

    test('E5: concurrent retries return the same reservation and one billable stay', async () => {
        const h = await w.hotel();
        const room = await h.room('105');
        const guest = await w.person('guest');
        w.as(guest);
        const book = () => request(w.app).post(`/api/marketplace/business/${h.profile.bizId}/reservations`)
            .set('Idempotency-Key', 'one-request')
            .send({ roomId: room.id, checkInDate: day(2), checkOutDate: day(3) });
        const replies = await Promise.all([book(), book()]);
        expect(replies.map(r => r.status).sort()).toEqual([200, 201]);
        expect(replies.find(r => r.status === 200).body.replayed).toBe(true);
        expect(replies[0].body.reservation.id).toBe(replies[1].body.reservation.id);
        expect(await w.db.reservation.count({ where: { businessProfileId: h.profile.id } })).toBe(1);
    });

    test('E6: cancel, hold for repairs, reopen and retry across the checkout boundary', async () => {
        const h = await w.hotel();
        const room = await h.room('106');
        const guest = await w.person('visitor');
        const next = await w.person('next');
        w.as(guest);
        const reserve = (key, from = 2) => request(w.app)
            .post(`/api/marketplace/business/${h.profile.bizId}/reservations`)
            .set('Idempotency-Key', key)
            .send({ roomId: room.id, checkInDate: day(from), checkOutDate: day(from + 1) });
        const first = await reserve('original');
        expect(first.status).toBe(201);
        const originalId = first.body.reservation.id;
        const cancel = await request(w.app).patch(`/api/reservations/${originalId}/cancel`).send({});
        expect(cancel.status).toBe(200);
        expect(cancel.body.reservation.status).toBe('CANCELLED_CUSTOMER');
        const hold = await w.db.hotelRoomBlock.create({
            data: { roomId: room.id, startDate: new Date(day(2)), endDate: new Date(day(3)), reason: 'Repair' },
        });
        w.as(next);
        const blocked = await reserve('replacement');
        expect(blocked.status).toBe(409);
        expect(blocked.body.code).toBe('BLOCKED');
        expect((await reserve('following-night', 3)).status).toBe(201);
        await w.db.hotelRoomBlock.delete({ where: { id: hold.id } });
        const replacement = await reserve('replacement');
        expect(replacement.status).toBe(201);
        expect(replacement.body.reservation.customerId).toBe(next.id);
        w.as(guest);
        const replay = await reserve('original');
        expect(replay.status).toBe(200);
        expect(replay.body.reservation).toMatchObject({ id: originalId, status: 'CANCELLED_CUSTOMER' });
        expect(await w.db.reservation.count({ where: { serviceItemId: room.id, status: 'PENDING' } })).toBe(2);
    });

    /** A guest in the hotel for two nights at GH₵ 300. */
    async function inHouse(data = {}) {
        const h = await w.hotel();
        const guest = await w.person('ama');
        const stay = await h.booking(guest, await h.room('101'), 0, 2, { status: 'CHECKED_IN', checkedInAt: new Date(), ...data });
        const bill = async () => { w.as(guest); return (await request(w.app).get(`/api/stays/${stay.id}/bill`)).body.data; };
        const paidDirectly = () => w.db.$transaction(async (tx) => {
            const found = await STAY.load(tx, stay.id, { lock: true });
            await STAY.confirm(tx, found, { method: 'MOMO', actor: { id: h.owner.id, name: 'Owner', ip: null }, now: new Date(), test: false });
        });
        const seen = () => w.db.$transaction((tx) => STAY.load(tx, stay.id, { lock: false }));
        return { ...h, guest, stay, bill, paidDirectly, seen };
    }

    test('F1: nights the hotel confirmed as paid are not charged again', async () => {
        const s = await inHouse({ metadata: { directPayment: { method: 'MOMO', at: new Date().toISOString(), amountGhs: '600.00' } } });
        const bill = await s.bill();
        expect(bill).toMatchObject({ status: 'OPEN', items: [], totals: { totalGhs: '0.00' } });
        // Nothing to pay: checkout is not held.
        w.as(s.owner);
        expect((await request(w.app).patch(`/api/reservations/${s.stay.id}/checkout`)).status).toBe(200);
    });

    test('F2: a deposit comes off the nights, everywhere', async () => {
        const s = await inHouse({ depositGhs: '100.50' });
        expect((await s.seen()).amount).toBe('499.50');
        const bill = await s.bill();
        expect(bill.items).toHaveLength(1);
        expect(bill.items[0]).toMatchObject({ name: 'Room 101 · 2 nights, less the GH₵ 100.50 deposit', lineTotalGhs: '499.50' });
        const whole = await inHouse({ depositGhs: '600.00' });
        expect((await whole.bill()).items).toEqual([]);
        // Without a deposit: as before.
        const plain = await inHouse();
        expect((await plain.bill()).items[0]).toMatchObject({ name: 'Room 101 · 2 nights', lineTotalGhs: '600.00' });
    });

    test('F3: paid directly after the bill opened, the nights come off; on a bill already brought, they stay there', async () => {
        const s = await inHouse();
        expect((await s.bill()).items).toHaveLength(1);
        await w.db.$transaction(async (tx) => {
            const tab = await tx.dineInTab.findUnique({ where: { reservationId: s.stay.id } });
            await tx.dineInTabItem.create({ data: { dineInTabId: tab.id, name: 'Room 101 · 2 more nights from Fri', quantity: 1, unitPriceUsdc: 0, lineTotalUsdc: 0, unitPriceGhs: '50.00', lineTotalGhs: '50.00', addedBy: s.owner.id } });
        });
        await s.paidDirectly();
        expect((await s.bill()).items.map((i) => i.name)).toEqual(['Room 101 · 2 more nights from Fri']);

        const brought = await inHouse();
        await brought.bill();
        await w.db.dineInTab.update({ where: { reservationId: brought.stay.id }, data: { status: 'FINALIZED' } });
        expect((await brought.seen()).blocked).toMatchObject({ code: 'ON_ROOM_BILL', instead: { kind: 'TABLE' } });
        await expect(brought.paidDirectly()).rejects.toMatchObject({ code: 'BILL_CHANGED' });
        expect((await w.db.reservation.findUnique({ where: { id: brought.stay.id } })).metadata?.directPayment).toBeUndefined();
    });

    test.each(['cash', 'app'])('a receipt between review and %s settlement keeps the nights open', async (mode) => {
        const s = await inHouse();
        await s.bill();
        const args = { reservationId: s.stay.id, businessProfileId: s.profile.id, actorId: s.owner.id };
        const arrive = jest.fn(async (work, options) => {
            await w.db.$executeRaw`INSERT INTO "OutsidePayment" (id,kind,"billId",business,owner,payer,amount,status,version,test)
                VALUES (${`pay-${s.stay.id}`},'STAY',${s.stay.id},${s.profile.id},${s.owner.id}::int,${s.guest.id}::int,600.00,'WAITING',1,false)`;
            return w.db.$transaction(work, options);
        });
        const desk = new Proxy({}, { get: (_, field) => field === '$transaction' ? arrive : w.db[field] });
        const settle = mode === 'cash' ? folio.settleRoomBillCash(desk, { ...args, cashReceived: '600.00' })
            : folio.finalizeRoomBill(desk, args);
        await expect(settle).rejects.toMatchObject({ code: 'PAYMENT_BEING_CHECKED' });
        expect(arrive).toHaveBeenCalledTimes(1);
        expect(await w.db.dineInTab.findUnique({ where: { reservationId: s.stay.id } })).toMatchObject({ status: 'OPEN' });
    });

    test('F4: the bill waits while proof for the nights is looked at', async () => {
        const s = await inHouse();
        await s.bill();
        await w.db.$executeRaw`INSERT INTO "OutsidePayment" (id,kind,"billId",business,owner,payer,amount,status,version,test)
            VALUES (${`pay-${s.stay.id}`},'STAY',${s.stay.id},${s.profile.id},${s.owner.id}::int,${s.guest.id}::int,600.00,'WAITING',1,false)`;
        for (const settle of [
            () => folio.finalizeRoomBill(w.db, { reservationId: s.stay.id, businessProfileId: s.profile.id, actorId: s.owner.id }),
            () => folio.settleRoomBillCash(w.db, { reservationId: s.stay.id, businessProfileId: s.profile.id, actorId: s.owner.id, cashReceived: '600.00' }),
        ]) await expect(settle()).rejects.toMatchObject({ code: 'PAYMENT_BEING_CHECKED' });
        expect((await w.db.dineInTab.findUnique({ where: { reservationId: s.stay.id } })).status).toBe('OPEN');
        await w.db.$executeRaw`DELETE FROM "OutsidePayment" WHERE id = ${`pay-${s.stay.id}`}`;
        await expect(folio.finalizeRoomBill(w.db, { reservationId: s.stay.id, businessProfileId: s.profile.id, actorId: s.owner.id })).resolves.toBeTruthy();
    });
});
