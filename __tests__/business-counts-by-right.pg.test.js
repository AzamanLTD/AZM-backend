/**
 * The home page figures, on the real schema.
 *
 * business-counts-by-right.test.js checks who is answered, with Prisma
 * stubbed. A stub cannot tell whether the database accepts a query: GET
 * /api/business/reservations/stats counted a status 'CANCELLED' that
 * ReservationStatus does not have. Prisma refuses that, so the route answered
 * 500 to the owner, while a stubbed Prisma answered happily.
 *
 * Here the real routers run on real PostgreSQL with rows in every stored
 * status:
 *   - a cancellation, by the guest or by the business, counts as cancelled;
 *   - a guest who has checked out counts as completed;
 *   - a check-in counts from the date and time the guest arrived
 *     (checkedInAt), not from when the booking was made, and still counts
 *     after the guest has checked out;
 *   - staff with a reservation right read the same figures as the owner;
 *   - the at-risk alerts read real rows. The overdue-housekeeping alert asked
 *     for a status 'DONE' that HousekeepingStatus does not have; its error was
 *     swallowed and the alert never appeared.
 */
const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[business-counts] TEST_DATABASE_URL not set — skipping.');

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

describeDb('home page figures by right (real PostgreSQL)', () => {
    const express = require('express');
    const request = require('supertest');
    const jwt = require('jsonwebtoken');

    let prisma;
    const made = { users: [], businesses: [] };
    const who = {};
    let biz;
    let other;

    const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const DAY = 864e5;
    const ago = (days) => new Date(Date.now() - days * DAY);

    const user = async (tag) => {
        const u = uniq();
        const row = await prisma.user.create({ data: { username: `cnt_${tag}_${u}`, email: `cnt_${tag}_${u}@test.local`, password: 'x' } });
        made.users.push(row.id);
        return row;
    };
    const business = async (ownerId, name) => {
        const row = await prisma.businessProfile.create({ data: { userId: ownerId, bizId: `BIZ-${uniq()}`.slice(0, 30), businessName: name } });
        made.businesses.push(row.id);
        return row;
    };
    // What can exist. The database refuses two active bookings (PENDING,
    // CONFIRMED, CHECKED_IN) of one business that overlap in time unless they
    // are for different rooms: the reservation-capacity trigger
    // (infra/install-reservation-capacity-overlay.js), which answers as a
    // unique violation. So every active booking here has a room of its own,
    // as a lodge's guests do. A booking that is over holds no room.
    const HOLDS_A_ROOM = ['PENDING', 'CONFIRMED', 'CHECKED_IN'];
    let roomNo = 100;
    const room = (businessProfileId) => prisma.hotelRoom.create({
        data: { businessProfileId, roomNumber: String(++roomNo), roomType: 'STANDARD', basePriceUsdc: '40' },
    });
    let ref = 0;
    const booked = async (businessProfileId, status, over = {}) => prisma.reservation.create({
        data: {
            reservationRef: `CNT-${Date.now()}-${ref++}`,
            businessProfileId,
            customerId: who.guest.id,
            status,
            serviceItemId: HOLDS_A_ROOM.includes(status) ? (await room(businessProfileId)).id : null,
            startDatetime: ago(1),
            endDatetime: ago(-1),
            amountUsdc: '10',
            ...over,
        },
    });

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-business-counts';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();

        who.owner = await user('owner');
        who.frontDesk = await user('desk');
        who.cook = await user('cook');
        who.guest = await user('guest');
        who.otherOwner = await user('other');
        biz = await business(who.owner.id, 'Counts Test Lodge');
        other = await business(who.otherOwner.id, 'Counts Test Other');
        await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: who.frontDesk.id, role: 'RECEPTIONIST', permissions: ['reservations.manage'] } });
        await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: who.cook.id, role: 'CHEF', permissions: ['restaurant.kitchen.view'] } });

        // Every stored status.
        await booked(biz.id, 'PENDING');
        await booked(biz.id, 'PENDING');
        await booked(biz.id, 'CONFIRMED');                              // booked now, not arrived: never a check-in
        await booked(biz.id, 'CANCELLED_CUSTOMER', { cancelledAt: ago(1) });
        await booked(biz.id, 'CANCELLED_BUSINESS', { cancelledAt: ago(1) });
        await booked(biz.id, 'NO_SHOW');
        // Arrivals, by when the guest arrived.
        who.arrivedNow = await booked(biz.id, 'CHECKED_IN', { createdAt: ago(10), checkedInAt: new Date() });  // booked 10 days ago, arrived today
        await booked(biz.id, 'CHECKED_OUT', { createdAt: ago(20), checkedInAt: ago(3), checkedOutAt: ago(1) }); // arrived this week, since left
        who.arrivedLongAgo = await booked(biz.id, 'CHECKED_IN', { createdAt: ago(40), checkedInAt: ago(20) }); // arrived this month
        await booked(biz.id, 'CHECKED_OUT', { createdAt: ago(90), checkedInAt: ago(60), checkedOutAt: ago(58) }); // long ago
        who.walkIn = await booked(biz.id, 'CHECKED_IN');               // an older walk-in: no arrival time, made on arrival (now)
        await booked(biz.id, 'COMPLETED', { createdAt: ago(45) });      // an older finished stay with no arrival time
        // Another business's rows are never counted here.
        await booked(other.id, 'PENDING');
        who.otherArrival = await booked(other.id, 'CHECKED_IN', { checkedInAt: new Date() });

        const reviewed = (businessProfileId, rating) => prisma.businessReview.create({ data: { businessProfileId, reviewerId: who.guest.id, rating, sourceType: 'RESERVATION' } });
        await reviewed(biz.id, 5);
        await reviewed(biz.id, 4);
        await reviewed(biz.id, 2);
        await reviewed(other.id, 1);
    });

    afterAll(async () => {
        if (!prisma) return;
        const businessProfileId = { in: made.businesses };
        await prisma.businessReview.deleteMany({ where: { businessProfileId } });
        await prisma.hotelHousekeepingTask.deleteMany({ where: { businessProfileId } });
        await prisma.hotelRoom.deleteMany({ where: { businessProfileId } });
        await prisma.reservation.deleteMany({ where: { businessProfileId } });
        await prisma.businessEmployee.deleteMany({ where: { businessProfileId } });
        await prisma.businessProfile.deleteMany({ where: { id: businessProfileId } });
        await prisma.user.deleteMany({ where: { id: { in: made.users } } });
        await prisma.$disconnect();
    });

    const app = () => {
        const a = express();
        a.set('prisma', prisma);
        a.use(express.json());
        a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        a.use('/api/business', require('../routes/businessRoutes'));
        a.use('/api/business-os', require('../routes/businessOSRoutes'));
        return a;
    };
    const get = (path, as) => request(app()).get(path)
        .set('Authorization', `Bearer ${jwt.sign({ id: as.id, tokenVersion: 0 }, process.env.JWT_SECRET)}`);

    const RESERVATIONS = { total: 12, pending: 2, confirmed: 1, cancelled: 2, checkedIn: 3, completed: 3, noShow: 1 };
    // today: the guest who booked 10 days ago and arrived today, and the walk-in.
    // week: and the guest who arrived 3 days ago and has since checked out.
    // month: and the guest who arrived 20 days ago.
    // Never the booking made today that has not arrived. "Today" is read when
    // it is compared, so a run that crosses midnight still agrees with the server.
    const today = (arrivals) => {
        const midnight = new Date();
        midnight.setHours(0, 0, 0, 0);
        return arrivals.filter((at) => at >= midnight).length;
    };
    const checkIns = () => ({ today: today([who.arrivedNow.checkedInAt, who.walkIn.createdAt]), week: 3, month: 4 });

    test('reservation figures: every stored status lands in a figure, and they add up', async () => {
        const res = await get('/api/business/reservations/stats', who.owner);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(RESERVATIONS);
        const { total, ...parts } = res.body;
        expect(Object.values(parts).reduce((a, b) => a + b, 0)).toBe(total);
    });

    test('check-ins count from the date and time the guest arrived', async () => {
        const res = await get('/api/business/checkin/stats', who.owner);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(checkIns());
    });

    test('review figures', async () => {
        const res = await get('/api/business/reviews/stats', who.owner);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ total: 3, average: 3.67, distribution: { 5: 1, 4: 1, 3: 0, 2: 1, 1: 0 } });
    });

    test('staff with a reservation right read the same figures; without one they are refused', async () => {
        expect((await get('/api/business/reservations/stats', who.frontDesk)).body).toEqual(RESERVATIONS);
        expect((await get('/api/business/checkin/stats', who.frontDesk)).body).toEqual(checkIns());
        expect((await get('/api/business/reviews/stats', who.frontDesk)).status).toBe(403);
        expect((await get('/api/business/reservations/stats', who.cook)).status).toBe(403);
        expect((await get('/api/business/reservations/stats', who.guest)).status).toBe(403);
    });

    test('another business is answered with its own rows only', async () => {
        const res = await get('/api/business/reservations/stats', who.otherOwner);
        expect(res.body).toEqual({ total: 2, pending: 1, confirmed: 0, cancelled: 0, checkedIn: 1, completed: 0, noShow: 0 });
        expect((await get('/api/business/checkin/stats', who.otherOwner)).body).toEqual({ today: today([who.otherArrival.checkedInAt]), week: 1, month: 1 });
    });

    test('recent check-ins: guests in house, latest arrival first, each with its arrival date and time', async () => {
        const res = await get('/api/business/checkin/recent', who.frontDesk);
        expect(res.status).toBe(200);
        expect(res.body.map((r) => r.id)).toEqual([who.arrivedNow.id, who.arrivedLongAgo.id, who.walkIn.id]);
        expect(new Date(res.body[0].checkedInAt).getTime()).toBe(who.arrivedNow.checkedInAt.getTime());
        expect(res.body[2].checkedInAt).toBeNull();
    });

    test('recent check-ins: a page is bounded, and a negative skip is not an error', async () => {
        const inHouse = [who.arrivedNow.id, who.arrivedLongAgo.id, who.walkIn.id];
        const page = async (query) => {
            const res = await get(`/api/business/checkin/recent${query}`, who.frontDesk);
            expect(res.status).toBe(200);
            return res.body.map((r) => r.id);
        };
        expect(await page('?limit=100000')).toEqual(inHouse);
        expect(await page('?limit=1')).toEqual(inHouse.slice(0, 1));
        expect(await page('?limit=2&skip=1')).toEqual(inHouse.slice(1));
        // Prisma reads a negative take as "the last rows" and refuses a negative
        // skip, which the route answered with 500. Both now mean the first page.
        expect(await page('?limit=-2')).toEqual(inHouse.slice(0, 1));
        expect(await page('?skip=-1')).toEqual(inHouse);
    });

    test('the other reads beside them run on the real schema', async () => {
        const stats = await get('/api/business/marketplace/stats', who.owner);
        expect(stats.status).toBe(200);
        expect(stats.body).toEqual({ orders: 0, products: 0, reviews: 3, revenue: 0, revenueByCurrency: { USDC: '0.00000000', GHS: '0.00' } });
        const trips = await get('/api/business/transit/trips', who.owner);
        expect(trips.status).toBe(200);
        expect(trips.body).toEqual([]);
    });

    test('at-risk alerts read real rows and link to the portal pages', async () => {
        await booked(biz.id, 'PENDING', { createdAt: ago(1) });   // waiting more than two hours
        const room = await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '12', roomType: 'STANDARD', basePriceUsdc: '40' } });
        const task = (status) => prisma.hotelHousekeepingTask.create({ data: { businessProfileId: biz.id, roomId: room.id, taskType: 'CHECKOUT_CLEAN', priority: 1, status, createdAt: ago(0.25) } });
        await task('PENDING');       // six hours old and not done: overdue
        await task('COMPLETED');     // six hours old but done: no alert
        await task('INSPECTED');

        const res = await get('/api/business-os/dashboard/at-risk', who.owner);
        expect(res.status).toBe(200);
        const linkByType = Object.fromEntries(res.body.items.map((i) => [i.type, i.link]));
        expect(linkByType).toEqual({
            HOUSEKEEPING_OVERDUE: '/hotel-housekeeping',
            RESERVATION_PENDING: '/reservations',
            NEGATIVE_REVIEW: '/reviews',
        });
        expect(res.body.items.filter((i) => i.type === 'HOUSEKEEPING_OVERDUE')).toHaveLength(1);
        await prisma.reservation.deleteMany({ where: { businessProfileId: biz.id, status: 'PENDING', createdAt: { lt: ago(0.5) } } });
    });
});
