'use strict';

/**
 * WHAT A HOTEL GUEST ASKS FOR DURING A STAY (real PostgreSQL).
 * services/stayRequestService, routes/stayRoutes.js and the hotel's side in
 * routes/businessOSStayFolioRoutes.js.
 *
 *   Q1. Requests: the couple ask for towels (a double tap is one request),
 *       report a dripping tap with a note and ask for a clean; each is a
 *       housekeeping task for room 204 on the hotel's board; the guests see
 *       each move from Asked to Done. Before check-in, and for someone not
 *       on the stay, there is nothing to ask.
 *   Q2. Staying on: the price of one more night is the hotel's cedi rate for
 *       that night; the guest who booked confirms it; it goes on the room
 *       bill (the bill's first line still counts the nights first booked) and
 *       the stay ends a day later. A changed price is refused with the new
 *       one; a night another guest has is refused; the companion cannot.
 *   Q3. The hotel's own late checkout and early check-in: set in the
 *       portal; late checkout goes on the bill and the room is due out
 *       later; it is refused when the next guest needs the room that day.
 *       Early check-in is asked before arriving and goes on the bill when it
 *       opens at check-in.
 *   Q4. With the room bill switched off, requests still work and nothing is
 *       charged.
 *   Q6. Staying on twice by accident (a double tap, or a retry after it went
 *       through) charges once: the second is told the stay changed.
 *   Q7. Staying on and a new booking for the same night at the same moment:
 *       exactly one gets the night.
 *   Q8. Staying on takes the stay, then the business's booking lock, then
 *       the room, before it quotes.
 *   Q9. With late checkout taken the stay is not extended in the app (the
 *       guest is told why), and a room move keeps the late checkout time.
 *   Q10. A bill that opens when the guest stays on keeps the early check-in
 *       it posts marked as posted.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        req.user = global.__SR_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next(), checkBan: (_req, _res, next) => next() };
});

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('what a hotel guest asks for (real PostgreSQL)', () => {
    jest.setTimeout(60000);
    const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
    const lifecycle = require('../services/reservationLifecycleService');

    let db;
    let app;
    let seq = 0;
    const NAME = 'StayRequests Test';
    const USER = 'stayreq-user';
    const as = (user) => { global.__SR_USER__ = user ? { id: user.id, username: user.username } : null; };

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/stays', require('../routes/stayRoutes'));
        app.use('/api/business-os', require('../routes/businessOSStayFolioRoutes'));
    });

    const setSwitch = (on) => db.globalSettings.upsert({
        where: { id: 1 },
        update: { stayFolioEnabled: on, sharedBillsEnabled: on },
        create: { id: 1, stayFolioEnabled: on, sharedBillsEnabled: on },
    });

    async function cleanup() {
        global.__SR_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        const users = await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } });
        const userIds = users.map((u) => u.id);
        if (ids.length) {
            const bills = await db.sharedBill.findMany({ where: { businessProfileId: { in: ids } }, select: { id: true } });
            await db.sharedBillPayment.deleteMany({ where: { billId: { in: bills.map((b) => b.id) } } });
            await db.sharedBill.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessNotification.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.hotelHousekeepingTask.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.reservation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.hotelRateOverride.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.hotelRoom.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        if (userIds.length) {
            await db.auditLog.deleteMany({ where: { actorId: { in: userIds } } }).catch(() => null);
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: { in: userIds } }, { addresseeId: { in: userIds } }] } });
            await db.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => null);
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => { await cleanup(); await setSwitch(true); });
    afterAll(async () => { await cleanup(); await setSwitch(false); await db.$disconnect(); });

    async function seedUser(role) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${role}${stamp}`,
                email: `stayreq-${role}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function seedHotel() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-SR-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'HOSPITALITY',
                kybStatus: 'VERIFIED',
                isVerified: true,
                // This hotel's weekend nights: Saturday and Sunday.
                weekendNights: [6, 0],
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Labadi', address: 'Accra', latitude: 5.56, longitude: -0.15 },
        });
        const room = await db.hotelRoom.create({
            data: {
                businessProfileId: profile.id, locationId: location.id, roomNumber: '204', roomType: 'DELUXE', floor: 2, capacity: 2,
                basePriceUsdc: 0, basePriceGhs: '450.00', weekendPriceGhs: '520.00', amenities: [], imageUrls: [],
            },
        });
        return { owner, profile, location, room };
    }

    const walkIn = (h, guest) => new HotelOpsService(db).createWalkIn(h.profile.id, { customerId: guest.id, roomId: h.room.id, nights: 2 });
    const guestCall = (user, method, path, body) => {
        as(user);
        const r = request(app)[method](`/api/stays/${path}`);
        return method === 'get' ? r : r.send(body || {});
    };
    const addCompanion = async (host, companion, stayId) => {
        await db.friendship.create({ data: { requesterId: host.id, addresseeId: companion.id, status: 'ACCEPTED' } });
        const r = await guestCall(host, 'post', `${stayId}/companions`, { userId: companion.id });
        expect(r.status).toBe(201);
    };
    const billLines = async (stayId) => {
        const tab = await db.dineInTab.findUnique({ where: { reservationId: stayId }, include: { items: { orderBy: { addedAt: 'asc' } } } });
        return tab ? tab.items.map((i) => ({ name: i.name, ghs: i.lineTotalGhs != null ? Number(i.lineTotalGhs).toFixed(2) : null })) : [];
    };

    test('Q1: requests become housekeeping tasks the guests watch', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const kofi = await seedUser('kofi');
        const stranger = await seedUser('x');
        const stay = await walkIn(h, ama);
        await addCompanion(ama, kofi, stay.id);

        const towels = await guestCall(ama, 'post', `${stay.id}/requests`, { kind: 'towels' });
        expect(towels.status).toBe(201);
        expect(towels.body.data.request).toMatchObject({ kind: 'TOWELS', label: 'Fresh towels', status: 'PENDING', statusLabel: 'Asked', done: false });
        const again = await guestCall(ama, 'post', `${stay.id}/requests`, { kind: 'TOWELS' });
        expect(again.status).toBe(200);
        expect(again.body.data).toMatchObject({ duplicate: true, request: { id: towels.body.data.request.id } });

        // The companion reports the tap.
        const tap = await guestCall(kofi, 'post', `${stay.id}/requests`, { kind: 'MAINTENANCE', note: 'The shower tap  drips' });
        expect(tap.status).toBe(201);
        expect(tap.body.data.request).toMatchObject({ kind: 'MAINTENANCE', note: 'The shower tap drips' });
        expect((await guestCall(ama, 'post', `${stay.id}/requests`, { kind: 'AMENITY' })).body.code).toBe('NOTE_REQUIRED');
        expect((await guestCall(ama, 'post', `${stay.id}/requests`, { kind: 'PIZZA' })).body.code).toBe('INVALID_KIND');

        // On the hotel's board, for room 204, tied to the stay.
        const tasks = await db.hotelHousekeepingTask.findMany({ where: { businessProfileId: h.profile.id }, orderBy: { createdAt: 'asc' } });
        expect(tasks.map((t) => [t.taskType, t.roomId, t.reservationId])).toEqual([
            ['GUEST_TOWELS', h.room.id, stay.id],
            ['MAINTENANCE', h.room.id, stay.id],
        ]);
        expect(tasks[1].description).toBe(`Something needs fixing — The shower tap drips · asked by ${kofi.username}`);
        expect(tasks[1].priority).toBeLessThan(tasks[0].priority);
        expect(tasks[1].guestNote).toBe('The shower tap drips');
        // Staff add to the board's words; the guests only ever see their own.
        await db.hotelHousekeepingTask.update({ where: { id: tasks[1].id }, data: { description: `${tasks[1].description} · washer ordered, back Tuesday` } });

        // Housekeeping brings the towels: the guests see Done.
        await db.hotelHousekeepingTask.update({ where: { id: tasks[0].id }, data: { status: 'COMPLETED', completedAt: new Date() } });
        const list = await guestCall(kofi, 'get', `${stay.id}/requests`);
        expect(list.status).toBe(200);
        expect(list.body.data.map((r) => [r.kind, r.statusLabel, r.done, r.note])).toEqual([
            ['MAINTENANCE', 'Asked', false, 'The shower tap drips'],
            ['TOWELS', 'Done', true, null],
        ]);

        // Someone not on the stay sees nothing and cannot ask.
        expect((await guestCall(stranger, 'get', `${stay.id}/requests`)).status).toBe(404);
        expect((await guestCall(stranger, 'post', `${stay.id}/requests`, { kind: 'TOWELS' })).status).toBe(404);
    });

    test('Q1b: before check-in there is nothing to ask', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const start = new Date(Date.now() + 3 * 86400000);
        const stay = await db.reservation.create({
            data: {
                reservationRef: `RES-SR${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: ama.id,
                serviceItemId: h.room.id, startDatetime: start, endDatetime: new Date(start.getTime() + 2 * 86400000),
                amountUsdc: 0, status: 'CONFIRMED',
            },
        });
        const r = await guestCall(ama, 'post', `${stay.id}/requests`, { kind: 'TOWELS' });
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('STAY_NOT_CHECKED_IN');
    });

    test('Q2: one more night at the hotel\'s price, on the room bill', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const kofi = await seedUser('kofi');
        const stay = await walkIn(h, ama);
        await addCompanion(ama, kofi, stay.id);
        const end = new Date(stay.endDatetime);
        const weekend = [0, 6].includes(end.getUTCDay());
        const price = weekend ? '520.00' : '450.00';

        const quote = await guestCall(ama, 'get', `${stay.id}/extension?nights=1`);
        expect(quote.status).toBe(200);
        expect(quote.body.data).toMatchObject({ nights: 1, totalGhs: price, available: true, reason: null });
        expect(quote.body.data.nightly).toHaveLength(1);

        // The companion cannot change the stay.
        expect((await guestCall(kofi, 'get', `${stay.id}/extension?nights=1`)).body.code).toBe('HOST_ONLY');
        expect((await guestCall(kofi, 'post', `${stay.id}/extension`, { nights: 1, totalGhs: price, from: quote.body.data.from })).status).toBe(403);

        // The hotel changes that night's rate between the quote and the tap.
        const night = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
        const override = await db.hotelRateOverride.create({
            data: { businessProfileId: h.profile.id, roomId: h.room.id, date: night, priceUsdc: 0, priceGhs: '600.00' },
        });
        const from = quote.body.data.from;
        const changed = await guestCall(ama, 'post', `${stay.id}/extension`, { nights: 1, totalGhs: price, from });
        expect(changed.status).toBe(409);
        expect(changed.body).toMatchObject({ code: 'PRICE_CHANGED', quote: { totalGhs: '600.00' } });
        // The bill (opened when the companion was added) has the booked nights only.
        // The two nights first booked start today, so their price depends on the
        // day the test runs: a night dated Saturday or Sunday (UTC) is the
        // weekend rate, any other is the base rate.
        const firstNight = new Date(stay.startDatetime);
        let booked = 0;
        for (let i = 0; i < 2; i += 1) {
            const night = new Date(Date.UTC(firstNight.getUTCFullYear(), firstNight.getUTCMonth(), firstNight.getUTCDate() + i));
            booked += [0, 6].includes(night.getUTCDay()) ? 520 : 450;
        }
        expect(await billLines(stay.id)).toEqual([{ name: 'Room 204 · 2 nights', ghs: booked.toFixed(2) }]);
        await db.hotelRateOverride.delete({ where: { id: override.id } });

        const ok = await guestCall(ama, 'post', `${stay.id}/extension`, { nights: 1, totalGhs: price, from });
        expect(ok.status).toBe(200);
        expect(new Date(ok.body.data.endDatetime).getTime()).toBe(end.getTime() + 86400000);
        const lines = await billLines(stay.id);
        expect(lines[0].name).toBe('Room 204 · 2 nights');
        expect(lines[1]).toMatchObject({ ghs: price });
        expect(lines[1].name).toMatch(/^Room 204 · 1 more night from /);
        const after = await db.reservation.findUnique({ where: { id: stay.id } });
        expect(after.metadata.extensions).toHaveLength(1);
        const room = await db.hotelRoom.findUnique({ where: { id: h.room.id } });
        expect(new Date(room.checkoutDueAt).getTime()).toBe(end.getTime() + 86400000);

        // Another guest has the next night: refused, nothing charged.
        const next = new Date(after.endDatetime);
        const other = await seedUser('y');
        await db.reservation.create({
            data: {
                reservationRef: `RES-SQ${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: other.id,
                serviceItemId: h.room.id, startDatetime: next, endDatetime: new Date(next.getTime() + 86400000), amountUsdc: 0, status: 'CONFIRMED',
            },
        });
        const q2 = await guestCall(ama, 'get', `${stay.id}/extension?nights=1`);
        expect(q2.body.data).toMatchObject({ available: false });
        const taken = await guestCall(ama, 'post', `${stay.id}/extension`, { nights: 1, totalGhs: q2.body.data.totalGhs || price, from: q2.body.data.from });
        expect(taken.status).toBe(409);
        expect(taken.body.code).toBe('ROOM_NOT_FREE');
        expect(await billLines(stay.id)).toHaveLength(2);
    });

    test('Q3: the hotel\'s late checkout and early check-in', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stay = await walkIn(h, ama);

        // Not offered until the hotel sets it.
        let extras = await guestCall(ama, 'get', `${stay.id}/extras`);
        expect(extras.body.data).toMatchObject({ lateCheckout: null, earlyCheckIn: null, extend: { possible: true } });

        as(h.owner);
        const bad = await request(app).put('/api/business-os/hotel/stay-extras').send({ lateCheckout: { priceGhs: '0', until: '14:00' } });
        expect(bad.status).toBe(400);
        const set = await request(app).put('/api/business-os/hotel/stay-extras').send({
            lateCheckout: { priceGhs: '150', until: '14:00' }, earlyCheckIn: { priceGhs: '100.50', from: '10:00' },
        });
        expect(set.status).toBe(200);
        expect(set.body.data).toEqual({ lateCheckout: { priceGhs: '150.00', until: '14:00' }, earlyCheckIn: { priceGhs: '100.50', from: '10:00' } });

        extras = await guestCall(ama, 'get', `${stay.id}/extras`);
        expect(extras.body.data.lateCheckout).toMatchObject({ priceGhs: '150.00', until: '14:00', possible: true, taken: null });
        expect(extras.body.data.earlyCheckIn).toMatchObject({ possible: false }); // already checked in

        expect((await guestCall(ama, 'post', `${stay.id}/late-checkout`, { priceGhs: '120.00' })).body.code).toBe('PRICE_CHANGED');
        const late = await guestCall(ama, 'post', `${stay.id}/late-checkout`, { priceGhs: '150.00' });
        expect(late.status).toBe(200);
        expect(late.body.data).toMatchObject({ until: '14:00', priceGhs: '150.00' });
        expect(new Date(late.body.data.checkoutDueAt).getUTCHours()).toBe(14);
        expect((await billLines(stay.id)).slice(-1)[0]).toEqual({ name: 'Late checkout until 14:00', ghs: '150.00' });
        expect((await guestCall(ama, 'post', `${stay.id}/late-checkout`, { priceGhs: '150.00' })).body.code).toBe('ALREADY_TAKEN');

        // The next guest's stay starts the day this one ends: early check-in
        // is asked before arriving, and late checkout for this stay is not possible.
        const bea = await seedUser('bea');
        const end = new Date(stay.endDatetime);
        const arrive = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() + 1, 14));
        const next = await db.reservation.create({
            data: {
                reservationRef: `RES-SE${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: bea.id,
                serviceItemId: h.room.id, startDatetime: arrive, endDatetime: new Date(arrive.getTime() + 86400000), amountUsdc: 0, status: 'CONFIRMED',
            },
        });
        const early = await guestCall(bea, 'post', `${next.id}/early-check-in`, { priceGhs: '100.50' });
        expect(early.status).toBe(200);
        expect(early.body.data).toMatchObject({ from: '10:00', priceGhs: '100.50', status: 'REQUESTED' });
        expect(await billLines(next.id)).toEqual([]);

        // Bea arrives (the room is free once Ama has left); the bill opens with her early check-in on it.
        await db.reservation.update({ where: { id: stay.id }, data: { status: 'CHECKED_OUT' } });
        await db.hotelRoom.update({ where: { id: h.room.id }, data: { currentReservationId: null, status: 'AVAILABLE' } });
        await lifecycle.checkInReservation(db, { reservationId: next.id, businessProfileId: h.profile.id });
        const bill = await guestCall(bea, 'get', `${next.id}/bill`);
        expect(bill.status).toBe(200);
        expect(bill.body.data.items.map((i) => [i.name, i.lineTotalGhs])).toContainEqual(['Early check-in from 10:00', '100.50']);
        const again = await guestCall(bea, 'get', `${next.id}/bill`);
        expect(again.body.data.items.filter((i) => i.name.startsWith('Early check-in'))).toHaveLength(1);
        expect((await db.reservation.findUnique({ where: { id: next.id } })).metadata.earlyCheckIn.status).toBe('POSTED');
    });

    test('Q3b: late checkout is refused when the next guest needs the room that day', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stay = await walkIn(h, ama);
        as(h.owner);
        await request(app).put('/api/business-os/hotel/stay-extras').send({ lateCheckout: { priceGhs: '150.00', until: '14:00' } });
        const bea = await seedUser('bea');
        const end = new Date(stay.endDatetime);
        // Bea arrives the day Ama leaves, as Ama goes.
        const arrive = new Date(end.getTime());
        await db.reservation.create({
            data: {
                reservationRef: `RES-SL${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: bea.id,
                serviceItemId: h.room.id, startDatetime: arrive, endDatetime: new Date(arrive.getTime() + 86400000), amountUsdc: 0, status: 'CONFIRMED',
            },
        });
        const extras = await guestCall(ama, 'get', `${stay.id}/extras`);
        expect(extras.body.data.lateCheckout).toMatchObject({ possible: false, reason: expect.stringMatching(/next guest/) });
        const r = await guestCall(ama, 'post', `${stay.id}/late-checkout`, { priceGhs: '150.00' });
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('ROOM_NEEDED');
        expect(await billLines(stay.id)).toEqual([]);
    });

    const extendBody = async (user, stayId) => {
        const q = await guestCall(user, 'get', `${stayId}/extension?nights=1`);
        expect(q.status).toBe(200);
        return { nights: 1, totalGhs: q.body.data.totalGhs, from: q.body.data.from };
    };
    const extraNights = async (stayId) => (await billLines(stayId)).filter((l) => / more night/.test(l.name));

    test('Q6: a double tap on stay on charges once', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stay = await walkIn(h, ama);
        const end = new Date(stay.endDatetime).getTime();
        const body = await extendBody(ama, stay.id);
        expect((await guestCall(ama, 'post', `${stay.id}/extension`, { nights: 1, totalGhs: body.totalGhs })).body.code).toBe('QUOTE_REQUIRED');

        as(ama);
        const both = await Promise.all([1, 2].map(() => request(app).post(`/api/stays/${stay.id}/extension`).send(body)));
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        const refused = both.find((r) => r.status === 409);
        expect(refused.body.code).toBe('STAY_CHANGED');
        expect(refused.body.quote.from).toBe(new Date(end + 86400000).toISOString());

        // A retry after it went through is refused too.
        const retry = await guestCall(ama, 'post', `${stay.id}/extension`, body);
        expect(retry.body.code).toBe('STAY_CHANGED');
        expect(await extraNights(stay.id)).toHaveLength(1);
        const after = await db.reservation.findUnique({ where: { id: stay.id } });
        expect(new Date(after.endDatetime).getTime()).toBe(end + 86400000);
        expect(after.metadata.extensions).toHaveLength(1);
    });

    test('Q7: staying on and a new booking for the same night: one gets it', async () => {
        const { BOOKING_LOCK_NAMESPACE } = require('../services/stayPaymentService');
        const { findOverlappingStay } = require('../services/hotelRoomAvailability');
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const bea = await seedUser('bea');
        const stay = await walkIn(h, ama);
        const night = new Date(stay.endDatetime);
        const body = await extendBody(ama, stay.id);
        // A booking as services/stayPaymentService makes one: the business's
        // booking lock, the room, then is the room free for that night.
        const book = () => db.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${h.profile.id}::text, ${BOOKING_LOCK_NAMESPACE}::bigint))`;
            await tx.$executeRaw`SELECT id FROM "HotelRoom" WHERE "id" = ${h.room.id} FOR UPDATE`;
            const end = new Date(night.getTime() + 86400000);
            if (await findOverlappingStay(tx, { businessProfileId: h.profile.id, roomId: h.room.id, start: night, end })) return null;
            return tx.reservation.create({
                data: {
                    reservationRef: `RES-SC${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: bea.id,
                    serviceItemId: h.room.id, startDatetime: night, endDatetime: end, amountUsdc: 0, status: 'CONFIRMED',
                },
            });
        });
        as(ama);
        const [extended, booked] = await Promise.all([
            request(app).post(`/api/stays/${stay.id}/extension`).send(body),
            book().catch((err) => ({ failed: err })),
        ]);
        const extendedWon = extended.status === 200;
        const bookedWon = Boolean(booked && booked.id);
        expect(extendedWon !== bookedWon).toBe(true);
        if (!extendedWon) expect(extended.body.code).toBe('ROOM_NOT_FREE');
        const holders = await db.reservation.findMany({
            where: {
                serviceItemId: h.room.id, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
                startDatetime: { lt: new Date(night.getTime() + 86400000) }, endDatetime: { gt: night },
            },
        });
        expect(holders).toHaveLength(1);
        expect(await extraNights(stay.id)).toHaveLength(extendedWon ? 1 : 0);
    });

    test('Q8: the stay, the booking lock, then the room, before the quote', async () => {
        const requests = require('../services/stayRequestService');
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stay = await walkIn(h, ama);
        const body = await extendBody(ama, stay.id);
        const raw = [];
        const watched = new Proxy(db, {
            get(target, key) {
                if (key !== '$transaction') return target[key];
                return (fn, opts) => target.$transaction((tx) => fn(new Proxy(tx, {
                    get(t, k) {
                        if (k === '$executeRaw') return (strings, ...values) => { raw.push(strings.join('?')); return t.$executeRaw(strings, ...values); };
                        return t[k];
                    },
                })), opts);
            },
        });
        await requests.extendStay(watched, { reservationId: stay.id, userId: ama.id, ...body });
        const at = (re) => raw.findIndex((q) => re.test(q));
        const stayLock = at(/FROM "Reservation".*FOR UPDATE/s);
        const bookingLock = at(/pg_advisory_xact_lock/);
        const roomLock = at(/FROM "HotelRoom".*FOR UPDATE/s);
        expect(stayLock).toBeGreaterThanOrEqual(0);
        expect(stayLock).toBeLessThan(bookingLock);
        expect(bookingLock).toBeLessThan(roomLock);
    });

    test('Q9: late checkout taken: no extension in the app; a room move keeps the time', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stay = await walkIn(h, ama);
        as(h.owner);
        await request(app).put('/api/business-os/hotel/stay-extras').send({ lateCheckout: { priceGhs: '150.00', until: '14:00' } });
        const body = await extendBody(ama, stay.id);
        expect((await guestCall(ama, 'post', `${stay.id}/late-checkout`, { priceGhs: '150.00' })).status).toBe(200);

        const quote = await guestCall(ama, 'get', `${stay.id}/extension?nights=1`);
        expect(quote.status).toBe(409);
        expect(quote.body.code).toBe('LATE_CHECKOUT_TAKEN');
        expect(quote.body.message).toMatch(/front desk/);
        const post = await guestCall(ama, 'post', `${stay.id}/extension`, body);
        expect(post.body.code).toBe('LATE_CHECKOUT_TAKEN');
        const extras = await guestCall(ama, 'get', `${stay.id}/extras`);
        expect(extras.body.data.extend).toMatchObject({ possible: false, reason: expect.stringMatching(/late checkout/) });
        expect(await extraNights(stay.id)).toHaveLength(0);

        // The front desk moves the couple: the new room is due out at 14:00 too.
        const other = await db.hotelRoom.create({
            data: { businessProfileId: h.profile.id, locationId: h.location.id, roomNumber: '305', roomType: 'DELUXE', floor: 3, capacity: 2, basePriceUsdc: 0, basePriceGhs: '450.00', amenities: [], imageUrls: [] },
        });
        await new HotelOpsService(db).moveRoom(stay.id, { newRoomId: other.id, reason: 'AC broken' }, h.profile.id);
        const moved = await db.hotelRoom.findUnique({ where: { id: other.id } });
        const end = new Date(stay.endDatetime);
        expect(new Date(moved.checkoutDueAt).toISOString()).toBe(new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), 14)).toISOString());
    });

    test('Q10: a bill opened by staying on keeps its early check-in posted', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        as(h.owner);
        await request(app).put('/api/business-os/hotel/stay-extras').send({ earlyCheckIn: { priceGhs: '100.50', from: '10:00' } });
        const start = new Date(Date.now() - 3600000);
        const stay = await db.reservation.create({
            data: {
                reservationRef: `RES-SP${String(Date.now()).slice(-6)}`, businessProfileId: h.profile.id, customerId: ama.id,
                serviceItemId: h.room.id, startDatetime: start, endDatetime: new Date(start.getTime() + 2 * 86400000), amountUsdc: 0, status: 'CONFIRMED',
            },
        });
        expect((await guestCall(ama, 'post', `${stay.id}/early-check-in`, { priceGhs: '100.50' })).status).toBe(200);
        // The room bill is off when she arrives: no bill opens at check-in.
        await setSwitch(false);
        await lifecycle.checkInReservation(db, { reservationId: stay.id, businessProfileId: h.profile.id });
        expect(await db.dineInTab.findUnique({ where: { reservationId: stay.id } })).toBeNull();
        await setSwitch(true);

        const body = await extendBody(ama, stay.id);
        expect((await guestCall(ama, 'post', `${stay.id}/extension`, body)).status).toBe(200);
        const lines = await billLines(stay.id);
        expect(lines.filter((l) => l.name.startsWith('Early check-in'))).toEqual([{ name: 'Early check-in from 10:00', ghs: '100.50' }]);
        const after = await db.reservation.findUnique({ where: { id: stay.id } });
        expect(after.metadata.earlyCheckIn.status).toBe('POSTED');
        expect(after.metadata.extensions).toHaveLength(1);
    });

    test('Q5: the guest messages the front desk; the hotel answers in the same thread', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stranger = await seedUser('x');
        const stay = await walkIn(h, ama);
        try {
            const first = await guestCall(ama, 'post', `${stay.id}/front-desk`, { text: 'Can we have a late dinner at 10?' });
            expect(first.status).toBe(201);
            const again = await guestCall(ama, 'post', `${stay.id}/front-desk`, { text: 'For two, please.' });
            expect(again.status).toBe(201);
            const convs = await db.businessConversation.findMany({ where: { businessProfileId: h.profile.id } });
            expect(convs).toHaveLength(1);
            expect(convs[0]).toMatchObject({ channel: 'CUSTOMER_SUPPORT', participantAId: h.owner.id, participantBId: ama.id });

            // The hotel answers through its own Messages route.
            const { BusinessDirectMessageService } = require('../services/businessOS/businessDirectMessageService');
            await new BusinessDirectMessageService(db, null).send({ user: { id: h.owner.id }, businessId: h.profile.id, userId: ama.id, text: 'Yes, the kitchen is open until 11.' });
            const thread = await guestCall(ama, 'get', `${stay.id}/front-desk`);
            expect(thread.status).toBe(200);
            expect(thread.body.data.businessProfileId).toBe(h.profile.id);
            expect(thread.body.data.messages.map((m) => m.text ?? m.content)).toEqual([
                'Can we have a late dinner at 10?', 'For two, please.', 'Yes, the kitchen is open until 11.',
            ]);

            expect((await guestCall(stranger, 'post', `${stay.id}/front-desk`, { text: 'hi' })).status).toBe(404);
            expect((await guestCall(ama, 'post', `${stay.id}/front-desk`, { text: '  ' })).status).toBe(400);
        } finally {
            const convs = await db.businessConversation.findMany({ where: { businessProfileId: h.profile.id } });
            await db.message.deleteMany({ where: { conversationId: { in: convs.map((c) => c.conversationId) } } });
            await db.businessConversation.deleteMany({ where: { businessProfileId: h.profile.id } });
            await db.conversation.deleteMany({ where: { id: { in: convs.map((c) => c.conversationId) } } });
        }
    });

    test('Q4: switched off — requests still work, nothing is charged', async () => {
        await setSwitch(false);
        const h = await seedHotel();
        const ama = await seedUser('ama');
        const stay = await walkIn(h, ama);
        expect((await guestCall(ama, 'post', `${stay.id}/requests`, { kind: 'HOUSEKEEPING' })).status).toBe(201);
        const quote = await guestCall(ama, 'get', `${stay.id}/extension?nights=1`);
        expect(quote.status).toBe(403);
        expect(quote.body.code).toBe('STAY_FOLIO_DISABLED');
        const extras = await guestCall(ama, 'get', `${stay.id}/extras`);
        expect(extras.body.data).toMatchObject({ charging: false, extend: { possible: false } });
        expect(await db.dineInTab.count({ where: { businessProfileId: h.profile.id } })).toBe(0);
    });
});
