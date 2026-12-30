// =============================================================================
// POST /api/business-os/transit/irops/reassign moves the whole trip.
//
// The reassignment moved only booking.tripId: the seat rows stayed on the old
// trip, booking.vehicleId still named the broken-down vehicle, PENDING
// bookings were left on the cancelled trip, and the replacement's seat
// counter ignored the passengers moved onto it. Now seats, bookings
// (PENDING, CONFIRMED and boarded), vehicle and both counters move in one
// transaction (services/transitTripReassign), or nothing does.
//
// Real router, auth and requirePermission; Prisma is an in-memory stand-in
// whose $transaction works on a copy and keeps it only on success, so a
// refused reassignment is shown to change nothing.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { planSeatMoves } = require('../services/transitTripReassign');

const OWNER = 500;
const STRANGER = 501;
const BIZ = 'biz-transit';
const FUTURE = new Date(Date.now() + 3 * 864e5);

const seat = (seatId, tier, extra = {}) => ({ seatId, row: 1, col: 1, type: 'WINDOW', ...(tier ? { tier } : {}), ...extra });

function world({ targetLayout, sourceStatus = 'SCHEDULED' } = {}) {
    return {
        businessProfile: [{ id: BIZ, userId: OWNER, createdAt: new Date('2026-01-01') }],
        transitVehicle: [
            { id: 'bus-old', businessProfileId: BIZ, isActive: true, capacity: 4 },
            { id: 'bus-new', businessProfileId: BIZ, isActive: true, capacity: 4 },
        ],
        transitSeatMap: [
            { vehicleId: 'bus-old', layout: [seat('1A', 'VIP'), seat('1B', 'VIP'), seat('2A'), seat('2B'), seat('3A', 'ECONOMY')] },
            ...(targetLayout ? [{ vehicleId: 'bus-new', layout: targetLayout }] : []),
        ],
        transitTrip: [{
            id: 'trip-1', businessProfileId: BIZ, vehicleId: 'bus-old', routeName: 'Accra - Kumasi', origin: 'Accra', destination: 'Kumasi',
            departureAt: FUTURE, fareUsdc: 10, availableSeats: 1, status: sourceStatus, metadata: { tierFares: { VIP: 20 } },
        }],
        transitBooking: [
            { id: 'bk-paid', businessProfileId: BIZ, tripId: 'trip-1', vehicleId: 'bus-old', status: 'CONFIRMED', createdAt: new Date('2026-12-01'), escrowId: null },
            { id: 'bk-hold', businessProfileId: BIZ, tripId: 'trip-1', vehicleId: 'bus-old', status: 'PENDING', createdAt: new Date('2026-12-02'), escrowId: null },
            { id: 'bk-boarded', businessProfileId: BIZ, tripId: 'trip-1', vehicleId: 'bus-old', status: 'IN_PROGRESS', createdAt: new Date('2026-12-03'), escrowId: null },
            { id: 'bk-gone', businessProfileId: BIZ, tripId: 'trip-1', vehicleId: 'bus-old', status: 'CANCELLED', createdAt: new Date('2026-11-01'), escrowId: null },
        ],
        transitBookingSeat: [
            { id: 's-1', bookingId: 'bk-paid', tripId: 'trip-1', seatId: '1A', createdAt: new Date('2026-12-01') },
            { id: 's-2', bookingId: 'bk-paid', tripId: 'trip-1', seatId: '2A', createdAt: new Date('2026-12-01') },
            { id: 's-3', bookingId: 'bk-hold', tripId: 'trip-1', seatId: '1B', createdAt: new Date('2026-12-02') },
            { id: 's-4', bookingId: 'bk-boarded', tripId: 'trip-1', seatId: '3A', createdAt: new Date('2026-12-03') },
        ],
        cargoParcel: [{ id: 'cg-1', transitTripId: 'trip-1', status: 'PENDING' }],
        smartEscrow: [],
        driverAssignment: [],
        cargoParcelEvent: [],
    };
}

// A small Prisma: equality, { in }, { notIn }, { not } and { gte } filters.
const test1 = (v, cond) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        if ('in' in cond) return cond.in.includes(v);
        if ('notIn' in cond) return !cond.notIn.includes(v);
        if ('not' in cond) return v !== cond.not;
        if ('gte' in cond) return v >= cond.gte;
        if ('lt' in cond) return v < cond.lt;
    }
    return v === cond;
};
const matches = (row, where = {}) => Object.entries(where).every(([k, c]) => test1(row[k], c));
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => k in row).map((k) => [k, row[k]])) : row);
const apply = (row, data) => {
    for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && 'increment' in v) row[k] += v.increment;
        else if (v && typeof v === 'object' && 'decrement' in v) row[k] -= v.decrement;
        else row[k] = v;
    }
    return row;
};

function client(db, calls) {
    const t = (name) => ({
        findFirst: async ({ where, select } = {}) => { const r = db[name].find((x) => matches(x, where)); return r ? pick(r, select) : null; },
        findMany: async ({ where, select } = {}) => db[name].filter((x) => matches(x, where)).map((r) => {
            if (name === 'transitBooking' && select && select.seats) {
                return { ...pick(r, select), seats: db.transitBookingSeat.filter((s) => s.bookingId === r.id).map((s) => pick(s, select.seats.select)) };
            }
            return pick(r, select);
        }),
        findUnique: async ({ where, include } = {}) => {
            const r = db[name].find((x) => matches(x, where));
            if (!r) return null;
            if (name === 'transitTrip' && include && include.vehicle) {
                const v = db.transitVehicle.find((x) => x.id === r.vehicleId);
                return { ...r, vehicle: { ...v, seatMap: db.transitSeatMap.find((m) => m.vehicleId === v.id) || null } };
            }
            return r;
        },
        create: async ({ data }) => { const r = { id: `${name}-new-${db[name].length + 1}`, ...data }; db[name].push(r); calls.push(['create', name, r]); return r; },
        update: async ({ where, data }) => {
            const r = db[name].find((x) => matches(x, where));
            if (!r) throw new Error(`${name} ${JSON.stringify(where)} not found`);
            if (name === 'transitBookingSeat' && db.transitBookingSeat.some((s) => s !== r && s.tripId === (data.tripId ?? r.tripId) && s.seatId === (data.seatId ?? r.seatId))) {
                throw Object.assign(new Error('Unique constraint failed on (tripId, seatId)'), { code: 'P2002' });
            }
            return apply(r, data);
        },
        createMany: async ({ data }) => { data.forEach((d) => db[name].push({ ...d })); return { count: data.length }; },
        updateMany: async ({ where, data }) => { const rows = db[name].filter((x) => matches(x, where)); rows.forEach((r) => apply(r, data)); return { count: rows.length }; },
    });
    const c = {};
    for (const name of Object.keys(db)) c[name] = t(name);
    c.$queryRawUnsafe = async () => { calls.push(['lock']); return []; };
    c.$executeRaw = async () => { calls.push(['lock']); return 0; };
    return c;
}

function app(db) {
    const calls = [];
    const base = client(db, calls);
    const prisma = {
        ...base,
        user: { findUnique: async ({ where }) => ({ id: where.id, role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false }) },
        businessProfile: {
            findFirst: async ({ where, select } = {}) => { const r = db.businessProfile.find((x) => matches(x, where)); return r ? pick(r, select) : null; },
            findUnique: async ({ where, select } = {}) => { const r = db.businessProfile.find((x) => matches(x, where)); return r ? pick(r, select) : null; },
        },
        businessEmployee: { findFirst: async () => null, findUnique: async () => null },
        // Work on a copy; keep it only when the callback succeeds.
        $transaction: async (fn) => {
            const copy = JSON.parse(JSON.stringify(db), (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v));
            const out = await fn(client(copy, calls));
            Object.keys(copy).forEach((k) => { db[k] = copy[k]; });
            return out;
        },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return { a, calls };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const reassign = (a, id, body) => request(a).post('/api/business-os/transit/irops/reassign').set('Authorization', token(id))
    .send({ sourceTripId: 'trip-1', targetVehicleId: 'bus-new', reason: 'Breakdown at Nkawkaw', ...body });

const seatsOf = (db, tripId) => Object.fromEntries(db.transitBookingSeat.filter((s) => s.tripId === tripId).map((s) => [s.id, s.seatId]));

describe('reassignment moves seats, bookings, vehicle and counters together', () => {
    test('same seat map: everyone keeps their seat; PENDING and boarded passengers move too', async () => {
        const db = world({ targetLayout: [seat('1A', 'VIP'), seat('1B', 'VIP'), seat('2A'), seat('2B'), seat('3A', 'ECONOMY'), seat('3B', 'ECONOMY')] });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(200);
        const newTripId = res.body.newTripId;
        expect(res.body.passengerCount).toBe(3);
        expect(res.body.seatChanges).toEqual([]);

        // Seat rows left the old trip, unchanged.
        expect(seatsOf(db, 'trip-1')).toEqual({});
        expect(seatsOf(db, newTripId)).toEqual({ 's-1': '1A', 's-2': '2A', 's-3': '1B', 's-4': '3A' });

        // Every live booking follows, with the new vehicle; a cancelled one stays.
        const byId = Object.fromEntries(db.transitBooking.map((b) => [b.id, b]));
        for (const id of ['bk-paid', 'bk-hold', 'bk-boarded']) {
            expect(byId[id]).toMatchObject({ tripId: newTripId, vehicleId: 'bus-new', scheduledAt: FUTURE });
        }
        expect(byId['bk-hold'].status).toBe('PENDING');
        expect(byId['bk-gone']).toMatchObject({ tripId: 'trip-1', vehicleId: 'bus-old' });

        // Counters: 6 bookable less 4 moved; the source gets its 4 back.
        const trips = Object.fromEntries(db.transitTrip.map((t) => [t.id, t]));
        expect(trips[newTripId]).toMatchObject({ vehicleId: 'bus-new', availableSeats: 2, status: 'SCHEDULED', departureAt: FUTURE });
        // The replacement keeps the route name and the cedi prices; every moved
        // booking remembers the change (a full refund route until departure).
        expect(trips[newTripId].routeName).toBe('Accra - Kumasi');
        expect(trips[newTripId].metadata.replacementFor).toBe('trip-1');
        expect(byId['bk-paid'].metadata.reassigned).toMatchObject({ fromTripId: 'trip-1' });
        expect(trips[newTripId].metadata).toMatchObject({ tierFares: { VIP: 20 }, replacementFor: 'trip-1' });
        expect(trips['trip-1']).toMatchObject({ status: 'CANCELLED', availableSeats: 5 });

        expect(db.cargoParcel[0].transitTripId).toBe(newTripId);
    });

    test('a seat missing or of another tier on the target: the passenger gets a free seat of their own tier', async () => {
        // 1A is ECONOMY here (was VIP), 2A does not exist; VIP seats are 5A/5B.
        const db = world({ targetLayout: [seat('1A', 'ECONOMY'), seat('5A', 'VIP'), seat('5B', 'VIP'), seat('2B'), seat('2C'), seat('3A', 'ECONOMY')] });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(200);
        const newTripId = res.body.newTripId;
        // Paid passengers are placed first: bk-paid gets 5A, the PENDING hold 5B.
        expect(seatsOf(db, newTripId)).toEqual({ 's-1': '5A', 's-2': '2B', 's-3': '5B', 's-4': '3A' });
        expect(res.body.seatChanges).toEqual(expect.arrayContaining([
            { bookingId: 'bk-paid', from: '1A', to: '5A', tier: 'VIP' },
            { bookingId: 'bk-paid', from: '2A', to: '2B', tier: 'STANDARD' },
            { bookingId: 'bk-hold', from: '1B', to: '5B', tier: 'VIP' },
        ]));
        expect(res.body.seatChanges).toHaveLength(3);
        expect(db.transitTrip.find((t) => t.id === newTripId).availableSeats).toBe(2);
    });

    test('blocked and walkway cells on the target are never used', async () => {
        const db = world({ targetLayout: [
            seat('1A', 'VIP', { status: 'BLOCKED' }), seat('1B', 'VIP'), seat('9Z', 'VIP'),
            seat('X1', null, { type: 'NONE' }), seat('2A'), seat('2B'), seat('3A', 'ECONOMY'),
        ] });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(200);
        const taken = Object.values(seatsOf(db, res.body.newTripId));
        expect(taken).not.toContain('1A');
        expect(taken).not.toContain('X1');
        expect(taken.sort()).toEqual(['1B', '2A', '3A', '9Z']);
        // 5 bookable seats (1B, 9Z, 2A, 2B, 3A; 1A is blocked, X1 a walkway), less 4 moved.
        expect(db.transitTrip.find((t) => t.id === res.body.newTripId).availableSeats).toBe(1);
    });
});

describe('notices after a committed coach replacement', () => {
    function changedSeats() {
        const db = world({ targetLayout: [seat('5A', 'VIP'), seat('5B', 'VIP'), seat('2B'), seat('2C'), seat('3A', 'ECONOMY')] });
        db.transitBooking.forEach((booking, i) => { booking.customerId = 701 + i; });
        return db;
    }

    test('one private notice per moved booking includes every changed seat, even for a group', async () => {
        const db = changedSeats();
        const { a } = app(db);
        const prisma = a.get('prisma');
        const commit = prisma.$transaction;
        prisma.$transaction = async (work) => {
            const result = await commit(work);
            // A new buyer can book the replacement while the notices are going out.
            db.transitBooking.push({ id: 'later', customerId: 705, tripId: result.newTrip.id, status: 'CONFIRMED' });
            return result;
        };
        const sendNotification = jest.fn();
        a.set('notificationService', { sendNotification });
        const shared = jest.spyOn(require('../src/sockets/liveChannels'), 'emitTrip');
        try {
            const res = await reassign(a, OWNER);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ success: true, passengersTold: 3, passengersToldBySms: 0, passengersNotReached: 0 });
            expect(res.body).not.toHaveProperty('bookingIds');
            const sent = sendNotification.mock.calls.map(([notice]) => notice);
            expect(sent.map(n => n.userId).sort()).toEqual([701, 702, 703]);
            const group = sent.find(n => n.userId === 701);
            expect(group.actionPayload).toMatchObject({ bookingId: 'bk-paid', tripId: res.body.newTripId });
            expect(group.body).toContain('1A to 5A');
            expect(group.body).toContain('2A to 2B');
            expect(group.body).toContain('cancel in the app');
            expect(JSON.stringify(group)).not.toMatch(/bk-hold|bk-boarded|1B|5B/);
            const single = sent.find(n => n.userId === 702);
            expect(single.body).toContain('Your seat is now 5B (was 1B)');
            expect(JSON.stringify(single)).not.toMatch(/bk-paid|1A|5A|2A|2B/);
            const unchanged = sent.find(n => n.userId === 703);
            expect(unchanged.body).toContain('another coach');
            expect(unchanged.body).not.toMatch(/seat/i);
            expect(shared).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(shared.mock.calls)).not.toMatch(/bookingId|bk-|seat|1A|5A|2A|2B|1B|5B/);
        } finally {
            shared.mockRestore();
        }
    });

    test('a long route still fits every change on the group counter ticket into one queued SMS', async () => {
        const db = changedSeats();
        db.transitTrip[0].origin = 'A'.repeat(240);
        db.transitTrip[0].destination = 'B'.repeat(240);
        db.transitBooking[0].customerId = null;
        db.transitBooking[0].metadata = { buyer: { phone: '0240000000' } };
        db.globalSettings = [{ id: 1, rideCounterSmsEnabled: true }];
        db.businessMessagingConfig = [{ businessProfileId: BIZ, smsConnected: true }];
        db.businessMessageLog = [];
        db.notification = [];
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ passengersTold: 2, passengersToldBySms: 1, passengersNotReached: 0 });
        expect(db.businessMessageLog).toHaveLength(1);
        const [sms] = db.businessMessageLog;
        expect(sms).toMatchObject({ status: 'QUEUED', recipient: '0240000000' });
        expect(sms.message).toContain('1A to 5A');
        expect(sms.message).toContain('2A to 2B');
        expect(sms.message).toContain('See the counter before departure.');
        expect(sms.message).not.toMatch(/cancel in the app|bk-|1B|5B/);
        expect(db.notification).toHaveLength(2);
        expect(JSON.stringify(db.notification)).not.toMatch(/0240000000|bk-paid|1A|5A|2A|2B/);
    });

    test('a failed app notice and a counter buyer without a phone both need follow-up, with no duplicate change', async () => {
        const db = changedSeats();
        db.transitBooking[1].customerId = null;
        const { a } = app(db);
        const sendNotification = jest.fn().mockRejectedValueOnce(new Error('unavailable'));
        a.set('notificationService', { sendNotification });
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, passengersTold: 1, passengersToldBySms: 0, passengersNotReached: 2 });
        expect(sendNotification.mock.calls.map(([n]) => n.userId)).toEqual([701, 703]);
        const replay = await reassign(a, OWNER);
        expect(replay.status).toBe(409);
        expect(replay.body.code).toBe('TRIP_NOT_REASSIGNABLE');
        expect(sendNotification).toHaveBeenCalledTimes(2);
        expect(db.transitTrip).toHaveLength(2);
        expect(db.transitBooking[0].tripId).toBe(res.body.newTripId);
    });

    test('an unavailable notice list leaves the counts unknown and the replacement committed', async () => {
        const db = changedSeats();
        const { a } = app(db);
        a.get('prisma').transitBooking.findMany = jest.fn().mockRejectedValue(new Error('unavailable'));
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, passengersTold: null, passengersToldBySms: null, passengersNotReached: null });
        expect(db.transitTrip).toHaveLength(2);
        expect(db.transitBooking[0].tripId).toBe(res.body.newTripId);
    });

    test('an unexpected queue error does not interrupt the other bookings or repeat the replacement', async () => {
        const db = changedSeats();
        db.transitBooking[0].customerId = null;
        const { a } = app(db);
        const sendNotification = jest.fn();
        a.set('notificationService', { sendNotification });
        const queue = jest.spyOn(require('../services/transitCounterSaleService'), 'queueSms').mockRejectedValueOnce(new Error('queue unavailable'));
        try {
            const res = await reassign(a, OWNER);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ success: true, passengersTold: 2, passengersToldBySms: 0, passengersNotReached: 1 });
            expect(queue).toHaveBeenCalledTimes(1);
            expect(sendNotification.mock.calls.map(([n]) => n.userId)).toEqual([702, 703]);
            expect(db.transitTrip).toHaveLength(2);
        } finally {
            queue.mockRestore();
        }
    });

    test('a full counter group fits the queue limit and a larger app booking gets a complete fallback', () => {
        const { REASSIGNMENT_TITLE, reassignedBody } = require('../services/transitPassengerNotice');
        const trip = { origin: 'Accra', destination: 'Kumasi' };
        const group = Array.from({ length: 30 }, (_, i) => ({
            from: String(i).padStart(16, 'A'), to: String(i).padStart(16, 'B'),
        }));
        const moved = group.slice(0, 10);
        const body = reassignedBody({ customerId: null }, { trip, when: '06:20', moved });
        expect(`${REASSIGNMENT_TITLE}: ${body}`.length).toBeLessThanOrEqual(500);
        for (const { from, to } of moved) expect(body).toContain(`${from} to ${to}`);
        const large = reassignedBody({ customerId: 701 }, { trip, when: '06:20', moved: group });
        expect(large).toContain('Open My trips to check your seats.');
        expect(large).not.toContain(moved[0].from);
        expect(large.length).toBeLessThanOrEqual(1000);
    });
});

describe('a reassignment that cannot seat everyone changes nothing', () => {
    const untouched = (db) => {
        expect(db.transitTrip).toHaveLength(1);
        expect(db.transitTrip[0]).toMatchObject({ status: 'SCHEDULED', availableSeats: 1 });
        expect(seatsOf(db, 'trip-1')).toEqual({ 's-1': '1A', 's-2': '2A', 's-3': '1B', 's-4': '3A' });
        expect(db.transitBooking.every((b) => b.tripId === 'trip-1' && b.vehicleId === 'bus-old')).toBe(true);
        expect(db.cargoParcel[0].transitTripId).toBe('trip-1');
    };

    test('not enough seats of a tier (no downgrade, no upgrade)', async () => {
        const db = world({ targetLayout: [seat('1A', 'VIP'), seat('2A'), seat('2B'), seat('3A', 'ECONOMY'), seat('3B', 'ECONOMY')] });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('SEAT_TIER_UNAVAILABLE');
        expect(res.body.detail.unseated).toEqual([{ bookingId: 'bk-hold', seatId: '1B', tier: 'VIP' }]);
        untouched(db);
    });

    test('a replacement vehicle with no seat map', async () => {
        const db = world({ targetLayout: null });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('TARGET_NO_SEAT_MAP');
        untouched(db);
    });

    test('a trip already cancelled is not reassigned again', async () => {
        const db = world({ targetLayout: [seat('1A', 'VIP')], sourceStatus: 'CANCELLED' });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('TRIP_NOT_REASSIGNABLE');
        expect(db.transitTrip).toHaveLength(1);
    });

    test.each(['DEPARTED', 'ARRIVED', 'COMPLETED'])('a %s trip is not reassigned', async (status) => {
        const db = world({ targetLayout: [seat('1A', 'VIP')], sourceStatus: status });
        const { a } = app(db);
        const res = await reassign(a, OWNER);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('TRIP_NOT_REASSIGNABLE');
        expect(db.transitTrip).toHaveLength(1);
    });

    test('someone who does not run the business is refused', async () => {
        const db = world({ targetLayout: [seat('1A', 'VIP')] });
        const { a } = app(db);
        const res = await reassign(a, STRANGER);
        expect(res.status).toBe(403);
        untouched(db);
    });
});

describe('planSeatMoves', () => {
    const row = (id, seatId, bookingStatus = 'CONFIRMED', at = '2026-12-01') => ({ id, bookingId: `b-${id}`, seatId, bookingStatus, bookingCreatedAt: new Date(at), createdAt: new Date(at) });

    test('nothing to move needs no seat map', () => {
        expect(planSeatMoves({ seatRows: [], sourceLayout: null, targetLayout: null })).toEqual([]);
    });

    test('an untagged seat is STANDARD on both sides', () => {
        const moves = planSeatMoves({ seatRows: [row('r1', '4C')], sourceLayout: [seat('4C')], targetLayout: [seat('7A', 'STANDARD')] });
        expect(moves).toEqual([{ rowId: 'r1', bookingId: 'b-r1', from: '4C', to: '7A', tier: 'STANDARD' }]);
    });

    test('a passenger whose own seat exists keeps it even when an earlier passenger needs a move', () => {
        // r1 (earlier, paid) sat on 9A which is gone; r2 (later, PENDING) sat on 2A which exists.
        const moves = planSeatMoves({
            seatRows: [row('r2', '2A', 'PENDING', '2026-12-05'), row('r1', '9A', 'CONFIRMED', '2026-12-01')],
            sourceLayout: [seat('9A'), seat('2A')],
            targetLayout: [seat('2A'), seat('2B')],
        });
        expect(moves.find((m) => m.rowId === 'r2').to).toBe('2A');
        expect(moves.find((m) => m.rowId === 'r1').to).toBe('2B');
    });
});
