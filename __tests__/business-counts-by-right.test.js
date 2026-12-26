// =============================================================================
// The figures on the business portal's home page, for staff as well as owners.
//
// GET /api/business/reservations/stats, /checkin/stats and /reviews/stats (and
// /checkin/recent, /marketplace/stats and /transit/trips beside them) found
// the business by who OWNS it. Staff, and an admin scoped to a business, were
// answered with zeros or an empty list: "nothing booked" when there were
// bookings. A lookup that failed was swallowed into the same zeros.
//
// Now the owner, staff holding a right for that data (the rights that guard
// the same rows elsewhere) and an admin scoped to the business get the real
// figures. Anyone else gets a 403. The three bodies the portal reads are
// unchanged.
// Real router, real protect, businessActor and requirePermission; Prisma is
// stubbed. The stub refuses a reservation status the database does not have,
// as Prisma does: the reservation figures once counted 'CANCELLED', which is
// not a stored status, and failed for everyone on the real database while a
// stub that accepted anything passed. business-counts-by-right.pg.test.js
// runs the same routes on real PostgreSQL.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-business-counts';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { ReservationStatus } = require('@prisma/client');

const OWNER = 1;        // owns biz-A
const STAFF = 2;        // works at biz-A; rights set per test
const STRANGER = 5;     // no business, no job
const OTHER_OWNER = 7;  // owns biz-B
const ADMIN = 9;

const BUSINESSES = [
    { id: 'biz-A', userId: OWNER, businessName: 'Volta Lodge' },
    { id: 'biz-B', userId: OTHER_OWNER, businessName: 'Keta Rooms' },
];

const DAY = 864e5;
const ago = (days) => new Date(Date.now() - days * DAY);

// What biz-A holds, and what its owner is answered.
// Cancelled is by the guest or by the business; completed is checked out.
const A_RESERVATIONS = { total: 14, pending: 2, confirmed: 3, cancelled: 2, checkedIn: 3, completed: 3, noShow: 1 };
// By when the guest arrived, whatever happened to the booking since.
const A_CHECK_INS = { today: 2, week: 3, month: 4 };
const A_REVIEWS = { total: 5, average: 3.4, distribution: { 5: 2, 4: 1, 3: 0, 2: 1, 1: 1 } };
const B_RESERVATIONS = { total: 6, pending: 4, confirmed: 0, cancelled: 0, checkedIn: 2, completed: 0, noShow: 0 };

const NO_RESERVATIONS = "You do not have permission to see this business's reservations.";
const NO_CHECK_INS = "You do not have permission to see this business's check-ins.";
const NO_REVIEWS = "You do not have permission to see this business's reviews.";

function buildPrisma({ rights = null, employment = 'ACTIVE', adminAccountRole = 'ADMIN' } = {}) {
    let n = 0;
    const booked = (businessProfileId, status, { createdAt = ago(2), checkedInAt = null } = {}) => ({
        id: `res-${++n}`, reservationRef: `RSV-${n}`, businessProfileId, status, createdAt, updatedAt: createdAt, checkedInAt,
        customerId: 40 + n, startDatetime: createdAt, partySize: 2, amountUsdc: '10',
    });
    // "Now" is read when it is compared, so the suite cannot straddle midnight.
    const now = (row, field) => Object.defineProperty(row, field, { get: () => new Date(), enumerable: true });
    const reservations = [
        booked('biz-A', 'PENDING'), booked('biz-A', 'PENDING'),
        // One booked today that has not arrived: never a check-in.
        booked('biz-A', 'CONFIRMED'), booked('biz-A', 'CONFIRMED'), now(booked('biz-A', 'CONFIRMED'), 'createdAt'),
        booked('biz-A', 'CANCELLED_CUSTOMER'), booked('biz-A', 'CANCELLED_BUSINESS'),
        booked('biz-A', 'NO_SHOW'),
        // Arrivals. Booked ten days ago, arrived today:
        now(booked('biz-A', 'CHECKED_IN', { createdAt: ago(10) }), 'checkedInAt'),
        // arrived this week and has checked out; arrived this month; arrived long ago:
        booked('biz-A', 'CHECKED_OUT', { createdAt: ago(20), checkedInAt: ago(3) }),
        booked('biz-A', 'CHECKED_IN', { createdAt: ago(40), checkedInAt: ago(20) }),
        booked('biz-A', 'CHECKED_OUT', { createdAt: ago(90), checkedInAt: ago(60) }),
        // An older front-desk walk-in: no arrival time, made on arrival (today).
        now(booked('biz-A', 'CHECKED_IN'), 'createdAt'),
        // An older finished stay with no arrival time.
        booked('biz-A', 'COMPLETED', { createdAt: ago(45) }),
        // Another business's bookings must never be counted for biz-A.
        booked('biz-B', 'PENDING'), booked('biz-B', 'PENDING'), booked('biz-B', 'PENDING'), booked('biz-B', 'PENDING'),
        booked('biz-B', 'CHECKED_IN', { checkedInAt: ago(1) }), booked('biz-B', 'CHECKED_IN', { checkedInAt: ago(1) }),
    ];
    const reviews = [
        ...[5, 5, 4, 2, 1].map((rating) => ({ businessProfileId: 'biz-A', rating, hiddenAt: null })),
        ...[1, 1].map((rating) => ({ businessProfileId: 'biz-B', rating, hiddenAt: null })),
        // One Azaman has hidden: the shop's figures leave it out.
        { businessProfileId: 'biz-A', rating: 1, hiddenAt: ago(1) },
    ];
    const orders = [
        { businessProfileId: 'biz-A', status: 'COMPLETED', amountUsdc: 30 },
        { businessProfileId: 'biz-A', status: 'COMPLETED', amountUsdc: 12.5 },
        { businessProfileId: 'biz-A', status: 'PAID', amountUsdc: 99 },
        { businessProfileId: 'biz-B', status: 'COMPLETED', amountUsdc: 500 },
    ];
    const products = [{ businessProfileId: 'biz-A' }, { businessProfileId: 'biz-A' }, { businessProfileId: 'biz-B' }];
    const trips = [
        { id: 'trip-1', businessProfileId: 'biz-A', departureAt: ago(-1) },
        { id: 'trip-2', businessProfileId: 'biz-B', departureAt: ago(-1) },
    ];
    const employments = rights
        ? { [STAFF]: { businessProfileId: 'biz-A', userId: STAFF, status: employment, role: 'STAFF', permissions: rights } }
        : {};

    const match = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (k === 'OR') return v.some((either) => match(row, either));
        if (v && typeof v === 'object' && v.gte !== undefined) return row[k] != null && row[k] >= v.gte;
        if (v && typeof v === 'object' && v.in !== undefined) return v.in.includes(row[k]);
        return row[k] === v;
    });
    // As Prisma does: a status the database does not have is refused, not matched against nothing.
    const stored = Object.values(ReservationStatus);
    const realStatuses = (where = {}) => {
        (where.OR || []).forEach(realStatuses);
        const asked = where.status === undefined ? [] : [].concat(where.status.in || where.status);
        const unknown = asked.find((s) => !stored.includes(s));
        if (unknown) throw new Error('Invalid value for argument `status`. Expected ReservationStatus. Got ' + unknown);
        return where;
    };
    const onReservations = (read) => jest.fn(async (args = {}) => read({ ...args, where: realStatuses(args.where) }));
    const count = (rows) => jest.fn(async ({ where } = {}) => rows.filter((r) => match(r, where)).length);
    const findMany = (rows) => jest.fn(async ({ where, select } = {}) => rows.filter((r) => match(r, where))
        .map((r) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r)));

    return {
        user: {
            findUnique: jest.fn(async ({ where }) => ({
                id: where.id, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: ago(400),
                role: where.id === ADMIN ? adminAccountRole : 'USER',
            })),
        },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => BUSINESSES.find((b) => (where.userId !== undefined ? b.userId === where.userId : b.id === where.id)) || null),
            findUnique: jest.fn(async ({ where }) => BUSINESSES.find((b) => b.id === where.id) || null),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => {
                const e = employments[where.userId];
                return e && e.status === where.status ? { businessProfileId: e.businessProfileId, businessProfile: { id: e.businessProfileId } } : null;
            }),
            findUnique: jest.fn(async ({ where }) => {
                const e = employments[where.businessProfileId_userId.userId];
                return e && e.businessProfileId === where.businessProfileId_userId.businessProfileId ? e : null;
            }),
        },
        reservation: {
            count: onReservations(count(reservations)),
            findMany: onReservations(findMany(reservations)),
            groupBy: onReservations(async ({ where }) => {
                const perStatus = {};
                reservations.filter((r) => match(r, where)).forEach((r) => { perStatus[r.status] = (perStatus[r.status] || 0) + 1; });
                return Object.entries(perStatus).map(([status, rows]) => ({ status, _count: { _all: rows } }));
            }),
        },
        businessReview: { count: count(reviews), findMany: findMany(reviews) },
        businessOrder: {
            count: count(orders),
            aggregate: jest.fn(async ({ where }) => ({ _sum: { amountUsdc: orders.filter((o) => match(o, where)).reduce((s, o) => s + o.amountUsdc, 0) } })),
        },
        businessProduct: { count: count(products) },
        transitTrip: { findMany: findMany(trips) },
    };
}

const app = (prisma) => {
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    // As src/routes/index.js mounts it: once, ahead of every router.
    a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
    a.use('/api/business', require('../routes/businessRoutes'));
    return a;
};
const token = (id, role) => jwt.sign({ id, tokenVersion: 0, ...(role ? { role } : {}) }, process.env.JWT_SECRET);
const get = (prisma, path, id, { role, scope } = {}) => {
    const call = request(app(prisma)).get(`/api/business${path}`).set('Authorization', `Bearer ${token(id, role)}`);
    return scope ? call.set('x-admin-business-id', scope) : call;
};
const refused = (res, message) => {
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, message });
};
const noReservationRead = (prisma) => {
    expect(prisma.reservation.groupBy).not.toHaveBeenCalled();
    expect(prisma.reservation.count).not.toHaveBeenCalled();
    expect(prisma.reservation.findMany).not.toHaveBeenCalled();
};

describe('the owner', () => {
    test('is answered with the real figures, in the bodies the portal reads', async () => {
        const prisma = buildPrisma();
        const [reservations, checkIns, reviews] = await Promise.all([
            get(prisma, '/reservations/stats', OWNER),
            get(prisma, '/checkin/stats', OWNER),
            get(prisma, '/reviews/stats', OWNER),
        ]);
        expect([reservations.status, checkIns.status, reviews.status]).toEqual([200, 200, 200]);
        expect(reservations.body).toEqual(A_RESERVATIONS);
        expect(checkIns.body).toEqual(A_CHECK_INS);
        expect(reviews.body).toEqual(A_REVIEWS);
    });

    test('of another business is answered with that business only', async () => {
        const res = await get(buildPrisma(), '/reservations/stats', OTHER_OWNER);
        expect(res.body).toEqual(B_RESERVATIONS);
    });
});

describe('staff', () => {
    // The rights that guard the business's reservation list.
    test.each(['reservations.view', 'reservations.manage', 'hotel.front_desk.manage', 'hotel.guests.view'])(
        'holding only %s get the same reservation and check-in figures as the owner', async (right) => {
            const prisma = buildPrisma({ rights: [right] });
            const reservations = await get(prisma, '/reservations/stats', STAFF);
            const checkIns = await get(prisma, '/checkin/stats', STAFF);
            expect(reservations.status).toBe(200);
            expect(reservations.body).toEqual(A_RESERVATIONS);
            expect(checkIns.status).toBe(200);
            expect(checkIns.body).toEqual(A_CHECK_INS);
        },
    );

    // The rights that guard the business's own review list.
    test.each(['marketing.view', 'reviews.view', 'reviews.respond'])(
        'holding only %s get the same review figures as the owner', async (right) => {
            const res = await get(buildPrisma({ rights: [right] }), '/reviews/stats', STAFF);
            expect(res.status).toBe(200);
            expect(res.body).toEqual(A_REVIEWS);
        },
    );

    test('without a right for that data are refused, and nothing is counted', async () => {
        const prisma = buildPrisma({ rights: ['restaurant.kitchen.view', 'shifts.view'] });
        refused(await get(prisma, '/reservations/stats', STAFF), NO_RESERVATIONS);
        refused(await get(prisma, '/checkin/stats', STAFF), NO_CHECK_INS);
        refused(await get(prisma, '/reviews/stats', STAFF), NO_REVIEWS);
        noReservationRead(prisma);
        expect(prisma.businessReview.findMany).not.toHaveBeenCalled();
    });

    test('a right for one kind of figure does not open the others', async () => {
        const prisma = buildPrisma({ rights: ['reviews.view'] });
        expect((await get(prisma, '/reviews/stats', STAFF)).status).toBe(200);
        refused(await get(prisma, '/reservations/stats', STAFF), NO_RESERVATIONS);
        refused(await get(prisma, '/checkin/stats', STAFF), NO_CHECK_INS);
    });

    test('with no rights at all are refused', async () => {
        refused(await get(buildPrisma({ rights: [] }), '/reservations/stats', STAFF), NO_RESERVATIONS);
    });

    test('who are suspended are refused, whatever rights their record still lists', async () => {
        const prisma = buildPrisma({ rights: ['reservations.manage', 'reviews.view'], employment: 'SUSPENDED' });
        refused(await get(prisma, '/reservations/stats', STAFF), NO_RESERVATIONS);
        refused(await get(prisma, '/reviews/stats', STAFF), NO_REVIEWS);
    });
});

test('someone with no business is refused, never answered with zeros', async () => {
    const prisma = buildPrisma();
    refused(await get(prisma, '/reservations/stats', STRANGER), NO_RESERVATIONS);
    refused(await get(prisma, '/checkin/stats', STRANGER), NO_CHECK_INS);
    refused(await get(prisma, '/reviews/stats', STRANGER), NO_REVIEWS);
    noReservationRead(prisma);
});

describe('an admin', () => {
    test('scoped to a business reads that business\'s figures', async () => {
        const prisma = buildPrisma();
        const forA = await get(prisma, '/reservations/stats', ADMIN, { role: 'ADMIN', scope: 'biz-A' });
        const forB = await get(prisma, '/reservations/stats', ADMIN, { role: 'ADMIN', scope: 'biz-B' });
        expect(forA.status).toBe(200);
        expect(forA.body).toEqual(A_RESERVATIONS);
        expect(forB.body).toEqual(B_RESERVATIONS);
        expect((await get(prisma, '/checkin/stats', ADMIN, { role: 'ADMIN', scope: 'biz-A' })).body).toEqual(A_CHECK_INS);
        expect((await get(prisma, '/reviews/stats', ADMIN, { role: 'ADMIN', scope: 'biz-A' })).body).toEqual(A_REVIEWS);
    });

    test('with no business chosen is refused', async () => {
        refused(await get(buildPrisma(), '/reservations/stats', ADMIN, { role: 'ADMIN' }), NO_RESERVATIONS);
    });

    test('whose account is no longer an admin is refused, even with an admin token', async () => {
        const prisma = buildPrisma({ adminAccountRole: 'USER' });
        const res = await get(prisma, '/reservations/stats', ADMIN, { role: 'ADMIN', scope: 'biz-A' });
        expect(res.status).toBe(403);
        noReservationRead(prisma);
    });
});

test('the business header does nothing for someone who is not an admin', async () => {
    // Staff of biz-A naming biz-B still read biz-A; a stranger naming biz-A reads nothing.
    const prisma = buildPrisma({ rights: ['reservations.view'] });
    expect((await get(prisma, '/reservations/stats', STAFF, { scope: 'biz-B' })).body).toEqual(A_RESERVATIONS);
    refused(await get(prisma, '/reservations/stats', STRANGER, { scope: 'biz-A' }), NO_RESERVATIONS);
});

test('a lookup that fails is an error, not zeros', async () => {
    const prisma = buildPrisma();
    prisma.businessProfile.findFirst.mockRejectedValue(new Error('connection lost'));
    const res = await get(prisma, '/reservations/stats', OWNER);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message: 'We could not check your access. Try again.' });
    noReservationRead(prisma);
});

describe('the other reads beside them, which had the same fault', () => {
    test('recent check-ins: staff with a reservation right read their business\'s; others are refused', async () => {
        const allowed = await get(buildPrisma({ rights: ['reservations.manage'] }), '/checkin/recent', STAFF);
        expect(allowed.status).toBe(200);
        // The three guests in house, each with the date and time they arrived (none recorded for the old walk-in).
        expect(allowed.body).toHaveLength(3);
        expect(allowed.body[0]).toEqual(expect.objectContaining({ reservationRef: expect.any(String), partySize: 2, checkedInAt: expect.any(String) }));
        expect(allowed.body.map((r) => r.checkedInAt === null)).toEqual([false, false, true]);
        refused(await get(buildPrisma({ rights: ['orders.view'] }), '/checkin/recent', STAFF), NO_CHECK_INS);
    });

    test('recent check-ins: a page is 1 to 100 rows (20 unless asked), from row 0 or later', async () => {
        // Unbounded, staff could pull every guest in house in one call.
        const page = async (query) => {
            const prisma = buildPrisma({ rights: ['reservations.manage'] });
            const res = await get(prisma, `/checkin/recent${query}`, STAFF);
            expect(res.status).toBe(200);
            const { take, skip } = prisma.reservation.findMany.mock.calls[0][0];
            return { take, skip };
        };
        expect(await page('')).toEqual({ take: 20, skip: 0 });
        expect(await page('?limit=5&skip=2')).toEqual({ take: 5, skip: 2 });
        expect(await page('?limit=100')).toEqual({ take: 100, skip: 0 });
        expect(await page('?limit=100000')).toEqual({ take: 100, skip: 0 });
        expect(await page('?limit=-5')).toEqual({ take: 1, skip: 0 });
        expect(await page('?limit=0')).toEqual({ take: 20, skip: 0 });
        expect(await page('?skip=-3')).toEqual({ take: 20, skip: 0 });
        expect(await page('?limit=lots&skip=far')).toEqual({ take: 20, skip: 0 });
    });

    test('marketplace figures: an order right, as for the order figures', async () => {
        const allowed = await get(buildPrisma({ rights: ['orders.view'] }), '/marketplace/stats', STAFF);
        expect(allowed.status).toBe(200);
        // `revenue` stays the USDC figure the portal reads; cedis are their own
        // figure beside it, never added in.
        expect(allowed.body).toEqual({ orders: 3, products: 2, reviews: 5, revenue: 42.5, revenueByCurrency: { USDC: '42.50000000', GHS: '0.00' } });
        refused(
            await get(buildPrisma({ rights: ['reviews.view'] }), '/marketplace/stats', STAFF),
            "You do not have permission to see this business's orders.",
        );
    });

    test('trips: a trips right, as for the business\'s trip list', async () => {
        const allowed = await get(buildPrisma({ rights: ['transit.trips.view'] }), '/transit/trips', STAFF);
        expect(allowed.status).toBe(200);
        expect(allowed.body.map((t) => t.id)).toEqual(['trip-1']);
        refused(
            await get(buildPrisma({ rights: ['transit.fleet.view'] }), '/transit/trips', STAFF),
            "You do not have permission to see this business's trips.",
        );
    });
});
