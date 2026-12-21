// =============================================================================
// One person owns two businesses; staff of the second act for the second
// only.
//
// Check-in, no-show and check-out, QR check-in, the AZM-ID check-in search,
// QR and ID-check boarding, manual transit check-in, the trip manifest and
// the boarding policy found "the business" by its owner's user id: the
// handlers passed the owner's id (actor.ownerUserId) and the services
// compared it with the reservation's or booking's business owner, or looked
// up "the owner's business" (the oldest). With one person owning both
// businesses, staff of the second could check in, board and read the first
// business's guests and passengers, and read and change the first business's
// policy instead of their own.
//
// Now each acts on the business the caller acts for (services/businessActor)
// and compares businesses by id. The real controllers, businessActor and
// services run here on an in-memory stand-in for Prisma.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const OWNER = 800;
const STAFF = 801;   // works for the owner's second business
const GUEST = 802;
const A = 'biz-a-first';
const B = 'biz-b-second';
const GUEST_AZM = 'AZM-000000802';
const KEY = 'qr_checkin_test_key_0123456789abcdefghij';

const reservationController = require('../controllers/reservationController');
const marketplaceController = require('../controllers/marketplaceController');
const transitController = require('../controllers/transitController');
const { TransitOpsService } = require('../services/businessOS/transitOpsService');
const qr = require('../services/qrCheckInService');

function world() {
    const HOUR = 3600 * 1000;
    const soon = new Date(Date.now() + 30 * 60 * 1000); // boarding is open
    const reservation = (id, businessProfileId) => ({
        id, businessProfileId, customerId: GUEST, reservationRef: `RES-${id}`, status: 'CONFIRMED',
        escrowId: null, serviceItemId: null, metadata: null,
        startDatetime: new Date(Date.now() - HOUR), endDatetime: new Date(Date.now() + 2 * HOUR),
    });
    const trip = (id, businessProfileId) => ({
        id, businessProfileId, origin: 'Accra', destination: 'Kumasi', routeName: null, departureAt: soon, status: 'SCHEDULED',
    });
    const booking = (id, businessProfileId, tripId) => ({
        id, businessProfileId, tripId, customerId: GUEST, bookingRef: `TRN-${id}`, status: 'CONFIRMED',
        escrowId: null, scheduledAt: soon, createdAt: new Date(), metadata: null,
    });
    const t = {
        businessProfile: [
            { id: A, userId: OWNER, createdAt: new Date('2026-01-01'), businessName: 'First Co', businessMeta: {}, isSuspended: false },
            { id: B, userId: OWNER, createdAt: new Date('2026-02-01'), businessName: 'Second Co', businessMeta: {}, isSuspended: false },
        ],
        businessEmployee: [{
            id: 'emp-1', businessProfileId: B, userId: STAFF, status: 'ACTIVE', role: 'MANAGER', hireDate: new Date('2026-03-01'),
            permissions: ['reservations.manage', 'transit.manifests.view', 'transit.manifests.manage', 'settings.manage'],
        }],
        user: [
            { id: OWNER, username: 'owner', azamanId: 'AZM-000000800' },
            { id: STAFF, username: 'staff', azamanId: 'AZM-000000801' },
            { id: GUEST, username: 'kwame', displayName: 'Kwame', legalName: 'Kwame Mensah', azamanId: GUEST_AZM, kycStatus: 'VERIFIED', profilePictureUrl: null },
        ],
        reservation: [reservation('res-a', A), reservation('res-b', B)],
        transitTrip: [trip('trip-a', A), trip('trip-b', B)],
        transitBooking: [booking('book-a', A, 'trip-a'), booking('book-b', B, 'trip-b')],
        transitBookingSeat: [{ bookingId: 'book-a', seatId: '1A', passengerName: null }, { bookingId: 'book-b', seatId: '1A', passengerName: null }],
        smartEscrow: [],
    };

    const rows = (name) => (t[name] = t[name] || []);
    const value = (v) => (v === undefined ? null : v);
    const match = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (k === 'OR') return v.some((w) => match(row, w));
        if (k === 'AND') return [].concat(v).every((w) => match(row, w));
        if (k === 'NOT') return ![].concat(v).some((w) => match(row, w));
        if (k === 'businessProfileId_userId') return match(row, v);
        const have = value(row[k]);
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('in' in v) return v.in.includes(have);
            if ('notIn' in v) return !v.notIn.includes(have);
            if ('not' in v) return have !== value(v.not);
            throw new Error(`stand-in: unsupported filter on ${k}`);
        }
        return have === value(v);
    });
    const sorted = (list, orderBy) => [...list].sort((x, y) => {
        for (const o of [].concat(orderBy)) {
            const [[k, dir]] = Object.entries(o);
            const c = x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0;
            if (c) return dir === 'desc' ? -c : c;
        }
        return 0;
    });
    const RELATIONS = {
        businessProfile: (row) => rows('businessProfile').find((b) => b.id === row.businessProfileId) || null,
        escrow: (row) => (row.escrowId ? rows('smartEscrow').find((e) => e.id === row.escrowId) || null : null),
        customer: (row) => rows('user').find((u) => u.id === row.customerId) || null,
        trip: (row) => (row.tripId ? rows('transitTrip').find((x) => x.id === row.tripId) || null : null),
        seats: (row) => rows('transitBookingSeat').filter((s) => s.bookingId === row.id),
    };
    const shape = (row, args = {}) => {
        if (!row) return null;
        const related = (k, nested) => {
            const r = RELATIONS[k](row);
            const sub = nested === true ? {} : nested;
            return Array.isArray(r) ? r.map((x) => shape(x, sub)) : shape(r, sub);
        };
        if (args.select) {
            return Object.fromEntries(Object.entries(args.select).filter(([, v]) => v).map(([k, v]) => [k,
                RELATIONS[k] && !(k in row) ? related(k, v) : row[k]]));
        }
        const out = { ...row };
        for (const [k, v] of Object.entries(args.include || {})) if (v) out[k] = related(k, v);
        return out;
    };
    const table = (name) => ({
        findUnique: async (args = {}) => shape(rows(name).find((r) => match(r, args.where)), args),
        findFirst: async (args = {}) => {
            let list = rows(name).filter((r) => match(r, args.where));
            if (args.orderBy) list = sorted(list, args.orderBy);
            return shape(list[0], args);
        },
        findMany: async (args = {}) => {
            let list = rows(name).filter((r) => match(r, args.where));
            if (args.orderBy) list = sorted(list, args.orderBy);
            if (args.take) list = list.slice(0, args.take);
            return list.map((r) => shape(r, args));
        },
        count: async (args = {}) => rows(name).filter((r) => match(r, args.where)).length,
        updateMany: async ({ where, data }) => {
            const list = rows(name).filter((r) => match(r, where));
            list.forEach((r) => Object.assign(r, data));
            return { count: list.length };
        },
        update: async ({ where, data, select }) => {
            const row = rows(name).find((r) => match(r, where));
            if (!row) throw new Error(`stand-in: no ${name} to update`);
            Object.assign(row, data);
            return shape(row, { select });
        },
    });
    const tables = {};
    const prisma = new Proxy({}, {
        get: (_, key) => {
            if (key === '$transaction') return async (fn) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn));
            if (key === '$executeRaw') return async () => 1;
            if (typeof key !== 'string' || key === 'then' || key.startsWith('$')) return undefined;
            tables[key] = tables[key] || table(key);
            return tables[key];
        },
    });
    const find = (name, id) => rows(name).find((r) => r.id === id);
    return { prisma, find };
}

const call = async (handler, w, who, { params = {}, body = {}, method = 'POST' } = {}) => {
    const res = { statusCode: 200, body: undefined };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    await handler({
        method, user: { id: who, role: 'USER' }, params, body, query: {}, headers: {},
        app: { get: (k) => (k === 'prisma' ? w.prisma : undefined) },
    }, res);
    return res;
};

beforeAll(() => { process.env.QR_CHECKIN_SIGNING_KEY = KEY; });
afterAll(() => { delete process.env.QR_CHECKIN_SIGNING_KEY; });

describe("staff of an owner's second business", () => {
    test("cannot check in, mark a no-show or check out the first business's reservation", async () => {
        const w = world();
        for (const fn of ['checkInReservation', 'markNoShowReservation', 'checkOutReservation']) {
            const res = await call(reservationController[fn], w, STAFF, { params: { reservationId: 'res-a' }, method: 'PATCH' });
            expect([fn, res.statusCode]).toEqual([fn, 404]);
        }
        expect(w.find('reservation', 'res-a').status).toBe('CONFIRMED');
    });

    test('check in their own business reservation', async () => {
        const w = world();
        const res = await call(reservationController.checkInReservation, w, STAFF, { params: { reservationId: 'res-b' }, method: 'PATCH' });
        expect(res.statusCode).toBe(200);
        expect(w.find('reservation', 'res-b').status).toBe('CHECKED_IN');
    });

    test("cannot check in the first business's guest by QR or by reservation id at the front desk", async () => {
        const w = world();
        const { token } = await qr.generateCheckInToken(w.prisma, { reservationId: 'res-a', customerId: GUEST });
        const byQr = await call(marketplaceController.businessCheckIn, w, STAFF, { body: { token } });
        expect(byQr.statusCode).toBe(400);
        expect(byQr.body.message).toMatch(/does not belong to your business/);
        const byId = await call(marketplaceController.businessCheckIn, w, STAFF, { body: { reservationId: 'res-a' } });
        expect(byId.statusCode).not.toBe(200);
        expect(w.find('reservation', 'res-a').status).toBe('CONFIRMED');

        const { token: own } = await qr.generateCheckInToken(w.prisma, { reservationId: 'res-b', customerId: GUEST });
        expect((await call(marketplaceController.businessCheckIn, w, STAFF, { body: { token: own } })).statusCode).toBe(200);
        expect(w.find('reservation', 'res-b').status).toBe('CHECKED_IN');
    });

    test('search a guest by AZM-ID and see their own business bookings only', async () => {
        const w = world();
        const res = await call(marketplaceController.businessCheckIn, w, STAFF, { body: { azamanId: GUEST_AZM } });
        expect(res.statusCode).toBe(200);
        expect(res.body.reservations.map((r) => r.id)).toEqual(['res-b']);
        expect(res.body.transitBookings.map((b) => b.id)).toEqual(['book-b']);
    });

    test("cannot board the first business's passenger by QR, and board their own", async () => {
        for (const handler of [transitController.transitBoarding, marketplaceController.transitBoarding]) {
            const w = world();
            const { token } = await qr.generateTransitCheckInToken(w.prisma, { bookingId: 'book-a', customerId: GUEST });
            const other = await call(handler, w, STAFF, { body: { token } });
            expect(other.statusCode).toBe(400);
            expect(other.body.message).toMatch(/does not belong to your business/);
            expect(w.find('transitBooking', 'book-a').status).toBe('CONFIRMED');

            const { token: own } = await qr.generateTransitCheckInToken(w.prisma, { bookingId: 'book-b', customerId: GUEST });
            expect((await call(handler, w, STAFF, { body: { token: own } })).statusCode).toBe(200);
            expect(w.find('transitBooking', 'book-b').status).toBe('IN_PROGRESS');
        }
    });

    test("cannot board the first business's passenger by ID check; their own boarding records who boarded", async () => {
        const w = world();
        const other = await call(transitController.boardById, w, STAFF, { params: { id: 'book-a' }, body: { azamanId: GUEST_AZM } });
        expect(other.statusCode).toBe(404);
        expect(w.find('transitBooking', 'book-a').status).toBe('CONFIRMED');

        const own = await call(transitController.boardById, w, STAFF, { params: { id: 'book-b' }, body: { azamanId: GUEST_AZM } });
        expect(own.statusCode).toBe(200);
        expect(w.find('transitBooking', 'book-b').metadata.boarding).toEqual(expect.objectContaining({ method: 'ID_CHECK', by: STAFF }));
    });

    test('board from the Business OS manifest for their own business, recorded as theirs', async () => {
        const w = world();
        const ops = new TransitOpsService(w.prisma);
        await expect(ops.boardPassenger({ bookingId: 'book-a', azamanId: GUEST_AZM, actorUserId: STAFF }, B))
            .rejects.toEqual(expect.objectContaining({ statusCode: 404 }));
        await ops.boardPassenger({ bookingId: 'book-b', azamanId: GUEST_AZM, actorUserId: STAFF }, B);
        expect(w.find('transitBooking', 'book-b').metadata.boarding.by).toBe(STAFF);
        const manifest = await ops.getTripManifest('trip-b', B);
        expect(manifest.passengers.map((p) => p.id)).toEqual(['book-b']);
    });

    test('check a transit passenger in by hand for their own business only', async () => {
        const w = world();
        const other = await call(marketplaceController.transitCheckIn, w, STAFF, { params: { id: 'book-a' } });
        expect(other.statusCode).toBe(400);
        expect(w.find('transitBooking', 'book-a').status).toBe('CONFIRMED');
        const own = await call(marketplaceController.transitCheckIn, w, STAFF, { params: { id: 'book-b' } });
        expect(own.statusCode).toBe(200);
        expect(w.find('transitBooking', 'book-b').status).toBe('IN_PROGRESS');
    });

    test("read their own trip's manifest, and the first business's trip reads as missing", async () => {
        const w = world();
        const other = await call(transitController.tripManifest, w, STAFF, { params: { id: 'trip-a' }, method: 'GET' });
        expect(other.statusCode).toBe(404);
        const own = await call(transitController.tripManifest, w, STAFF, { params: { id: 'trip-b' }, method: 'GET' });
        expect(own.statusCode).toBe(200);
        expect(own.body.manifest.passengers.map((p) => p.id)).toEqual(['book-b']);
    });

    test('read and change their own business boarding policy, never the first business', async () => {
        const w = world();
        const set = await call(transitController.setBoardingPolicy, w, STAFF, { body: { allowIdCheck: false }, method: 'PUT' });
        expect(set.statusCode).toBe(200);
        expect(w.find('businessProfile', B).businessMeta.transitBoarding.allowIdCheck).toBe(false);
        expect(w.find('businessProfile', A).businessMeta).toEqual({});

        const read = await call(transitController.getBoardingPolicy, w, STAFF, { method: 'GET' });
        expect(read.body.policy).toEqual({ allowIdCheck: false });
        // The owner acts for the first business, whose policy is unchanged.
        const owners = await call(transitController.getBoardingPolicy, w, OWNER, { method: 'GET' });
        expect(owners.body.policy).toEqual({ allowIdCheck: true });
    });
});
