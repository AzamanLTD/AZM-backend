/**
 * Booking a table on real PostgreSQL through the real router (2026-12-08).
 *
 * WHAT THIS PROVES
 *   • a guest sees the free times for their party (opening hours, tables
 *     that seat them) and books one; the server picks the table;
 *   • bookings never exceed the floor: two guests booking the last table at
 *     the same time leave exactly one booking; a full time is refused;
 *   • only a restaurant taking bookings can be booked; a guest holds at most
 *     three upcoming bookings there; a guest cancels their own only;
 *   • staff list the day, book by phone, seat the party (a cedi tab opens at
 *     the booked table with the party size, the booking points to it), mark
 *     a no-show; a table with an open bill refuses to seat;
 *   • a guest joins the waitlist from the app, sees their place, and leaves;
 *   • rights: a chef reaches no booking; another business's booking is not
 *     found.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        const as = req.headers['x-test-user'];
        req.user = as ? { id: Number(as) } : global.__TB_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return {
        ...actual,
        protectActive: (req, _res, next) => {
            const as = req.headers['x-test-user'];
            req.user = as ? { id: Number(as) } : global.__TB_USER__;
            next();
        },
    };
});
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => undefined) }));

const { PrismaClient } = require('@prisma/client');
const dineInRoutes = require('../routes/dineInRoutes');
const live = require('../src/sockets/liveChannels');
const NotificationService = require('../services/notificationService');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[table-booking] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

// A day a week ahead, so every slot is in the future.
const DAY = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
const AT = (hhmm) => `${DAY}T${hhmm}:00.000Z`;

run('booking a table (real PostgreSQL)', () => {
    let db;
    let app;
    let seq = 0;
    const NAME = 'TableBooking Test';
    const USER = 'tbook-user';
    const asUser = (user) => { global.__TB_USER__ = user ? { id: user.id } : null; };

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        // The restaurant is told through the one way there is (tellBusiness).
        app.set('notificationService', new NotificationService(db, { to: () => ({ emit() {} }), in: () => ({ fetchSockets: async () => [{}] }) }));
        app.use('/api/dine-in', dineInRoutes);
        live.setLiveIO({ to: () => ({ to() { return this; }, emit() {} }) });
    });
    afterAll(async () => {
        live.setLiveIO(null);
        await cleanup();
        await db.$disconnect();
    });

    async function cleanup() {
        global.__TB_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            await db.tableBooking.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.restaurantWaitlistEntry.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.notification.deleteMany({ where: { user: { username: { startsWith: USER } } } });
            await db.kitchenOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.availabilityRule.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessEmployee.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }
    beforeEach(cleanup);

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`,
                email: `tbook-${tag}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(600000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function seedRestaurant({ accepts = true } = {}) {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-TBK-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
                acceptsReservations: accepts,
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const t2 = await db.businessTable.create({ data: { locationId: location.id, label: 'T2', metadata: { seats: 2 } } });
        const t6 = await db.businessTable.create({ data: { locationId: location.id, label: 'T6', metadata: { seats: 6 } } });
        await db.availabilityRule.create({
            data: { businessProfileId: profile.id, dayOfWeek: [], startTime: '18:00', endTime: '22:00', slotDurationMins: 30, maxBookingsPerSlot: 10 },
        });
        const host = await employ(profile, 'STAFF', ['reservations.manage', 'restaurant.tables.manage', 'restaurant.dinein.manage']);
        const chef = await employ(profile, 'CHEF');
        return { owner, profile, location, t2, t6, host, chef };
    }

    async function employ(profile, role, permissions = EMPLOYEE_ROLE_TEMPLATES[role].permissions) {
        const user = await seedUser(role.toLowerCase());
        await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: user.id, role: EMPLOYEE_ROLE_TEMPLATES[role] ? role : 'STAFF', permissions } });
        return user;
    }

    const slots = (bizId, partySize) => request(app).get('/api/dine-in/bookings/slots').query({ bizId, date: DAY, partySize });
    const book = (bizId, hhmm, partySize, as) => request(app).post('/api/dine-in/bookings').set(as ? { 'x-test-user': String(as.id) } : {}).send({ bizId, startsAt: AT(hhmm), partySize });

    test('a guest sees the free times, books, and the server picks the smallest table that fits', async () => {
        const r = await seedRestaurant();
        const ama = await seedUser('ama');
        asUser(ama);
        const s = await slots(r.profile.bizId, 2);
        expect(s.status).toBe(200);
        expect(s.body).toMatchObject({ partySize: 2, bookingMinutes: 90, largestTable: 6, tooLarge: false, defaultHours: false });
        expect(s.body.slots.map((x) => x.startsAt.slice(11, 16))).toEqual(['18:00', '18:30', '19:00', '19:30', '20:00', '20:30']);

        const b = await book(r.profile.bizId, '19:00', 2);
        expect(b.status).toBe(201);
        expect(b.body.booking).toMatchObject({ partySize: 2, status: 'BOOKED', table: { id: r.t2.id, label: 'T2' } });
        expect(b.body.booking.ref).toMatch(/^TB-[0-9A-F]{8}$/);
        expect(b.body.booking.endsAt).toBe(AT('20:30'));

        // The owner hears of it. The notice is sent after the reply, so wait for it.
        let note = null;
        for (let i = 0; i < 50 && !note; i += 1) {
            note = await db.notification.findFirst({ where: { userId: r.owner.id } });
            if (!note) await new Promise((res) => setTimeout(res, 100));
        }
        expect(note).not.toBeNull();
        expect(note.body).toMatch(/A table for 2 at .* 19:00 \(T2\)/);

        // A second pair at 19:00 gets the six-seat table; a third pair, nothing.
        const kofi = await seedUser('kofi');
        expect((await book(r.profile.bizId, '19:00', 2, kofi)).body.booking.table.label).toBe('T6');
        const esi = await seedUser('esi');
        const full = await book(r.profile.bizId, '19:00', 2, esi);
        expect(full.status).toBe(409);
        expect(full.body.code).toBe('NO_TABLE');
        // And the times say so: 18:00 to 20:00 overlap both bookings.
        const after = await slots(r.profile.bizId, 2);
        const free = Object.fromEntries(after.body.slots.map((x) => [x.startsAt.slice(11, 16), x.available]));
        expect(free).toEqual({ '18:00': false, '18:30': false, '19:00': false, '19:30': false, '20:00': false, '20:30': true });

        const mine = await request(app).get('/api/dine-in/bookings/me');
        expect(mine.body.bookings.map((x) => [x.ref, x.business.name])).toEqual([[b.body.booking.ref, r.profile.businessName]]);
    });

    test('a guest retry recovers the same booking without using another table', async () => {
        const r = await seedRestaurant();
        const guest = await seedUser('retry');
        const send = () => book(r.profile.bizId, '19:00', 2, guest);
        const pair = await Promise.all([send(), send()]);
        expect(pair.map(x => x.status)).toEqual([201, 201]);
        const id = pair[0].body.booking.id;
        expect(pair[1].body.booking.id).toBe(id);
        expect((await send()).body.booking.id).toBe(id);
        expect(await db.tableBooking.count({ where: { businessProfileId: r.profile.id } })).toBe(1);
        asUser(guest);
        expect((await request(app).post(`/api/dine-in/bookings/${id}/cancel`).send({})).status).toBe(200);
        const next = await send();
        expect(next.status).toBe(201);
        expect(next.body.booking.id).not.toBe(id);
    });

    test('a manually selected table must seat the whole party', async () => {
        const r = await seedRestaurant();
        asUser(r.host);
        const saved = await request(app).post('/api/dine-in/bookings/business')
            .send({ startsAt: AT('19:00'), partySize: 5, guestName: 'Mensah family', tableId: r.t2.id });
        expect(saved.status).toBe(409);
        expect(saved.body.code).toBe('TABLE_TOO_SMALL');
        expect(await db.tableBooking.count({ where: { businessProfileId: r.profile.id } })).toBe(0);
    });

    test('two guests booking the last table at once: exactly one booking', async () => {
        const r = await seedRestaurant();
        const a = await seedUser('a');
        const b = await seedUser('b');
        // Party of 5: only T6 fits.
        const [x, y] = await Promise.all([book(r.profile.bizId, '20:00', 5, a), book(r.profile.bizId, '20:00', 5, b)]);
        expect([x.status, y.status].sort()).toEqual([201, 409]);
        expect(await db.tableBooking.count({ where: { businessProfileId: r.profile.id, status: 'BOOKED' } })).toBe(1);
    });

    test('the refusals: bookings off, outside the hours, too large, too many, someone else\'s', async () => {
        const off = await seedRestaurant({ accepts: false });
        const ama = await seedUser('ama');
        asUser(ama);
        expect((await slots(off.profile.bizId, 2)).body.code).toBe('BOOKINGS_OFF');
        expect((await book(off.profile.bizId, '19:00', 2)).body.code).toBe('BOOKINGS_OFF');

        const r = await seedRestaurant();
        expect((await book(r.profile.bizId, '17:00', 2)).body.code).toBe('OUTSIDE_HOURS');
        expect((await book(r.profile.bizId, '21:00', 2)).body.code).toBe('OUTSIDE_HOURS'); // would end after 22:00
        expect((await book(r.profile.bizId, '19:10', 2)).body.code).toBe('OUTSIDE_HOURS'); // not a slot
        const big = await slots(r.profile.bizId, 8);
        expect(big.body.tooLarge).toBe(true);
        expect(big.body.slots.every((x) => !x.available)).toBe(true);
        expect((await request(app).post('/api/dine-in/bookings').send({ bizId: r.profile.bizId, startsAt: AT('19:00'), partySize: 0 })).body.code).toBe('INVALID_PARTY_SIZE');

        for (const t of ['18:00', '19:30', '20:00']) expect((await book(r.profile.bizId, t, 1)).status).toBe(201);
        expect((await book(r.profile.bizId, '20:30', 1)).body.code).toBe('TOO_MANY_BOOKINGS');

        const mine = (await request(app).get('/api/dine-in/bookings/me')).body.bookings[0];
        const other = await seedUser('other');
        const notYours = await request(app).post(`/api/dine-in/bookings/${mine.id}/cancel`).set('x-test-user', String(other.id)).send({});
        expect(notYours.status).toBe(404);
        const cancelled = await request(app).post(`/api/dine-in/bookings/${mine.id}/cancel`).send({});
        expect(cancelled.body.booking).toMatchObject({ status: 'CANCELLED', cancelledBy: 'GUEST' });
        expect((await request(app).post(`/api/dine-in/bookings/${mine.id}/cancel`).send({})).body.code).toBe('BOOKING_NOT_OPEN');

        asUser(r.owner);
        expect((await book(r.profile.bizId, '19:00', 2)).body.code).toBe('OWN_BUSINESS');
    });

    test('staff: the day, a phone booking, seating the party opens the tab; no-shows; rights', async () => {
        const r = await seedRestaurant();
        const ama = await seedUser('ama');
        const online = (await book(r.profile.bizId, '19:00', 2, ama)).body.booking;

        asUser(r.host);
        const phone = await request(app).post('/api/dine-in/bookings/business').send({ startsAt: AT('19:00'), partySize: 5, guestName: 'Mensah family', phone: '0240000000' });
        expect(phone.status).toBe(201);
        expect(phone.body.booking).toMatchObject({ guestName: 'Mensah family', table: { label: 'T6' }, customer: null });
        expect((await request(app).post('/api/dine-in/bookings/business').send({ startsAt: AT('19:00'), partySize: 2 })).body.code).toBe('GUEST_NAME_REQUIRED');

        const day = await request(app).get('/api/dine-in/bookings/business').query({ date: DAY });
        expect(day.status).toBe(200);
        expect(day.body.bookings.map((b) => [b.table.label, b.partySize, b.customer?.username || b.guestName])).toEqual([
            ['T2', 2, ama.username],
            ['T6', 5, 'Mensah family'],
        ]);

        // Ama arrives: a cedi tab opens at T2 for her, two covers.
        const seated = await request(app).post(`/api/dine-in/bookings/business/${online.id}/arrive`).send({});
        expect(seated.status).toBe(200);
        expect(seated.body.booking).toMatchObject({ status: 'SEATED', table: { id: r.t2.id } });
        const tab = await db.dineInTab.findUnique({ where: { id: seated.body.booking.dineInTabId } });
        expect(tab).toMatchObject({ status: 'OPEN', tableId: r.t2.id, customerId: ama.id, currency: 'GHS', partySize: 2 });
        expect((await request(app).post(`/api/dine-in/bookings/business/${online.id}/arrive`).send({})).body.code).toBe('BOOKING_NOT_OPEN');

        // T2 has an open bill: the Mensahs cannot be seated there, but at T6 (their own) they can.
        const atT2 = await request(app).post(`/api/dine-in/bookings/business/${phone.body.booking.id}/arrive`).send({ tableId: r.t2.id });
        expect(atT2.status).toBe(409);
        expect(atT2.body.code).toBe('TABLE_NOT_CLEARED');
        expect((await db.tableBooking.findUnique({ where: { id: phone.body.booking.id } })).status).toBe('BOOKED');
        const walkIn = await request(app).post(`/api/dine-in/bookings/business/${phone.body.booking.id}/arrive`).send({});
        expect(walkIn.status).toBe(200);
        const tab2 = await db.dineInTab.findUnique({ where: { id: walkIn.body.booking.dineInTabId } });
        expect(tab2).toMatchObject({ customerId: null, guestLabel: 'Mensah family', partySize: 5, currency: 'GHS' });

        // A no-show.
        const kofi = await seedUser('kofi');
        const late = (await book(r.profile.bizId, '20:30', 2, kofi)).body.booking;
        asUser(r.host);
        expect((await request(app).post(`/api/dine-in/bookings/business/${late.id}/no-show`).send({})).body.booking.status).toBe('NO_SHOW');

        // A chef reaches nothing; another business does not find this booking.
        asUser(r.chef);
        expect((await request(app).get('/api/dine-in/bookings/business')).status).toBe(403);
        const other = await seedRestaurant();
        asUser(other.owner);
        expect((await request(app).post(`/api/dine-in/bookings/business/${late.id}/cancel`).send({})).status).toBe(404);
    });

    test('the waitlist from the app: join once, see the place, leave', async () => {
        const r = await seedRestaurant();
        const a = await seedUser('a');
        const b = await seedUser('b');
        const join = (u, n) => request(app).post('/api/dine-in/bookings/waitlist').set('x-test-user', String(u.id)).send({ bizId: r.profile.bizId, partySize: n });
        const first = await join(a, 2);
        expect(first.status).toBe(201);
        expect(first.body.entry).toMatchObject({ status: 'WAITING', position: 1, partySize: 2 });
        expect((await join(a, 2)).body.entry.id).toBe(first.body.entry.id);
        const second = await join(b, 4);
        expect(second.body.entry.position).toBe(2);
        const row = await db.restaurantWaitlistEntry.findUnique({ where: { id: second.body.entry.id } });
        expect(row).toMatchObject({ customerId: b.id, partyName: b.username });

        const left = await request(app).post(`/api/dine-in/bookings/waitlist/${first.body.entry.id}/leave`).set('x-test-user', String(a.id)).send({});
        expect(left.body.entry.status).toBe('LEFT');
        const mineB = await request(app).get('/api/dine-in/bookings/waitlist/me').set('x-test-user', String(b.id));
        expect(mineB.body.entries[0]).toMatchObject({ position: 1, business: { name: r.profile.businessName } });
        expect((await request(app).post(`/api/dine-in/bookings/waitlist/${second.body.entry.id}/leave`).set('x-test-user', String(a.id)).send({})).status).toBe(404);
    });
});
