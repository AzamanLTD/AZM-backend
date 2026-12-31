'use strict';

// Exercise the report, the staff route and the cancellation service together.
// The database and delivery adapters here are local test doubles.
jest.mock('../src/config/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (_req, _res, next) => next(),
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (_req, _res, next) => next() }));
jest.mock('../middleware/requirePermission', () => ({
    requirePermission: (right) => (req, res, next) => {
        if (right === 'transit.trips.manage' && req.headers['x-view-only']) return res.sendStatus(403);
        req.businessProfileId = 'biz';
        next();
    },
    resolveBusinessContext: async () => ({ businessProfileId: 'biz' }),
}));
jest.mock('../services/outsidePayments/refunds', () => ({ oweForCancelled: jest.fn(async () => null) }));
jest.mock('../services/outsidePayments', () => ({ announce: jest.fn() }));
jest.mock('../services/bookingEscrowService', () => ({
    _refundBookingEscrowTx: jest.fn(async () => null),
    REFUND_CLAIMABLE: ['FUNDED'], RELEASE_CLAIMABLE: ['FUNDED'],
}));
jest.mock('../services/feeRefundPolicy', () => ({
    REFUND_CAUSE: { BUSINESS_CANCELLED: 'BUSINESS_CANCELLED' }, refundsFeeNow: jest.fn(async () => true),
}));

const express = require('express');
const request = require('supertest');
const router = require('../routes/businessOSRoutes');
const { _refundBookingEscrowTx } = require('../services/bookingEscrowService');
const { oweForCancelled } = require('../services/outsidePayments/refunds');
const { tripReport } = require('../services/transitTripSettlement');

const scope = { tripId: 'trip', businessProfileId: 'biz' };
const url = '/api/business-os/transit/trips/trip';
const row = (id = 'b') => ({
    id, tripId: 'trip', customerId: 5, status: 'CONFIRMED', currency: 'GHS',
    amountGhs: '23.00', amountUsdc: 0, seats: [{ seatId: 'A' }, { seatId: 'B' }],
    metadata: { buyer: { name: 'private' } },
});

function fixture() {
    const trip = {
        id: 'trip', businessProfileId: 'biz', status: 'SCHEDULED', routeName: 'North',
        departureAt: new Date('2027-01-22T14:00:00Z'), vehicleId: 'bus',
    };
    const bookings = [row()];
    const payments = [];
    const escrows = [];
    const events = [];
    const db = {
        transitTrip: {
            findUnique: jest.fn(async () => ({ ...trip })),
            findFirst: jest.fn(async () => ({ ...trip, bookings })),
            updateMany: jest.fn(async () => { events.push('cancel'); return { count: 1 }; }),
        },
        transitVehicle: { findUnique: async () => ({ capacity: 20 }) },
        transitBooking: {
            findMany: jest.fn(async ({ where }) => where.status || where.id ? [] : bookings),
            updateMany: jest.fn(async () => { events.push('booking'); return { count: 1 }; }),
        },
        smartEscrow: { findMany: async () => escrows, findUnique: async () => escrows[0] },
        outsidePayment: { findMany: async () => payments },
        driverAssignment: { findMany: async () => [] },
        cargoParcel: { findMany: async () => [] },
    };
    const lock = async (sql) => {
        const table = sql.join('?').match(/FROM "(\w+)"/)[1];
        events.push(table);
        if (table === 'SmartEscrow') return escrows;
        if (table === 'TransitBooking') return bookings;
        return [{ id: 'trip' }];
    };
    const tx = { ...db, $queryRaw: jest.fn(lock), $executeRaw: jest.fn(lock) };
    db.$transaction = jest.fn(async work => {
        const result = await work(tx);
        if (events.includes('cancel')) trip.status = 'CANCELLED';
        events.push('commit');
        return result;
    });
    const app = express();
    app.set('prisma', db);
    app.set('notificationService', { sendNotification: async () => events.push('notice') });
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 2 }; next(); });
    app.use('/api/business-os', router);
    const report = () => tripReport(db, scope);
    const cancel = review => request(app).post(url + '/cancel').send({ cancellationReview: review });
    return { trip, bookings, payments, escrows, events, db, tx, app, report, cancel };
}

beforeEach(() => jest.clearAllMocks());

test('the reviewed trip stays locked through the claims and notices follow the commit', async () => {
    const { app, cancel, db, events, tx } = fixture();
    const res = await request(app).get(url + '/report').expect(200);
    const { cancellationReview, money } = res.body.report;
    expect(cancellationReview).toMatch(/^[a-f0-9]{64}$/);
    expect(money.sold).toBe('23.00');
    expect(JSON.stringify(res.body)).not.toContain('private');
    const result = await cancel(cancellationReview).expect(200);
    expect(result.body.cancelled).toBe(true);
    expect(events).toEqual(['TransitTrip', 'SmartEscrow', 'TransitBooking', 'TransitBookingSeat',
        'OutsidePayment', 'booking', 'cancel', 'commit', 'notice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['trip', 'biz']);
    for (const [sql] of [...tx.$queryRaw.mock.calls, ...tx.$executeRaw.mock.calls]) {
        expect(sql.join('?')).toContain('FOR UPDATE NOWAIT');
    }
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(oweForCancelled).toHaveBeenCalledWith(tx, { kind: 'SEAT', id: 'b', actor: 2 });
    await cancel(cancellationReview).expect(409);
    expect(db.transitBooking.updateMany).toHaveBeenCalledTimes(1);
});

test('an empty trip can be reviewed but acquiring a new reservation invalidates it', async () => {
    const { bookings, cancel, report, db } = fixture();
    bookings.length = 0;
    const first = await report();
    expect(first.seats.sold).toBe(0);
    bookings.push({ ...row(), status: 'PENDING' });
    expect((await report()).seats.sold).toBe(0);
    await cancel(first.cancellationReview).expect(409);
    expect(db.transitTrip.updateMany).not.toHaveBeenCalled();
    bookings.length = 0;
    await cancel(first.cancellationReview).expect(200);
});

test('a missing amount stays unknown and an actual zero has a different review', async () => {
    const { report, bookings } = fixture();
    bookings[0].amountGhs = null;
    const first = await report();
    expect(first.money).toMatchObject({ sold: null, amountUnknown: 1 });
    bookings[0].amountGhs = '0.00';
    expect((await report()).cancellationReview).not.toBe(first.cancellationReview);
});

test('database order, notes, reminders and buyer contact changes do not invalidate a review', async () => {
    const { report, bookings, escrows, payments } = fixture();
    bookings.push(row('a'));
    bookings[0].escrowId = 'e';
    escrows.push({ id: 'e', status: 'FUNDED' }, { id: 'd', status: 'FUNDED' });
    payments.push({ id: 'f' }, { id: 'g' });
    const first = await report();
    bookings[0].metadata.buyer.name = 'changed';
    bookings[0].updatedAt = new Date();
    bookings[0].seats.reverse();
    bookings.reverse();
    escrows.reverse();
    payments.reverse();
    expect((await report()).cancellationReview).toBe(first.cancellationReview);
});

test.each([
    ['same-price passenger replacement', f => { f.bookings[0].id = 'other'; }],
    ['seat move', f => { f.bookings[0].seats[0].seatId = 'C'; }],
    ['price', f => { f.bookings[0].amountGhs = '23.01'; }],
    ['vehicle', f => { f.trip.vehicleId = 'new'; }],
    ['trip time', f => { f.trip.departureAt = new Date('2027-01-22T15:00:00Z'); }],
    ['cash', f => { f.bookings[0].metadata = { channel: 'COUNTER', paidBy: 'CASH' }; }],
    ['late direct payment', f => { f.bookings[0].metadata.directPayment = { at: 'today', by: 3 }; }],
    ['partial receipt', f => { f.payments.push({ id: 'p', billId: 'b', received: '1.00' }); }],
    ['escrow status', f => { f.escrows[0].status = 'DISPUTED'; }],
])('rejects a changed %s with no claims or announcements', async (_name, change) => {
    const f = fixture();
    f.bookings[0].escrowId = 'e';
    f.escrows.push({ id: 'e', status: 'FUNDED' });
    const first = await f.report();
    change(f);
    const res = await f.cancel(first.cancellationReview).expect(409);
    expect(res.body.code).toBe('TRIP_REVIEW_CHANGED');
    expect(f.db.transitBooking.updateMany).not.toHaveBeenCalled();
    expect(f.db.transitTrip.updateMany).not.toHaveBeenCalled();
    expect(_refundBookingEscrowTx).not.toHaveBeenCalled();
    expect(f.events).not.toContain('notice');
});

test('even a fresh review cannot cancel an on-road delay', async () => {
    const { report, trip, cancel } = fixture();
    trip.status = 'DELAYED';
    trip.metadata = { departedAt: '2027-01-22T14:01:00Z' };
    await cancel((await report()).cancellationReview).expect(409);
});

test('an escrow failure aborts the transaction without notices or partial success', async () => {
    const f = fixture();
    f.bookings.push({ ...row('c'), escrowId: 'e' });
    f.escrows.push({ id: 'e', status: 'FUNDED' });
    _refundBookingEscrowTx.mockRejectedValueOnce(new Error('internal failure'));
    const res = await f.cancel((await f.report()).cancellationReview).expect(503);
    expect(_refundBookingEscrowTx).toHaveBeenCalledWith(f.tx, expect.objectContaining({ escrowId: 'e' }));
    expect(res.body.code).toBe('TRIP_CANCELLATION_UNCONFIRMED');
    expect(res.text).not.toContain('internal failure');
    expect(f.events).not.toContain('commit');
    expect(f.events).not.toContain('notice');
});

test.each([null, ' ', 'z'.repeat(64), 32, {}, []])('malformed review %j never falls back to the old path', async value => {
    const { cancel, db } = fixture();
    expect((await cancel(value).expect(400)).body.code).toBe('INVALID_TRIP_REVIEW');
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.transitTrip.findFirst).not.toHaveBeenCalled();
});

test('the token never replaces permissions or a tenant-scoped trip lock', async () => {
    const { report, cancel, tx, db } = fixture();
    const { cancellationReview } = await report();
    await cancel(cancellationReview).set('x-view-only', 'true').expect(403);
    expect(db.$transaction).not.toHaveBeenCalled();
    tx.$queryRaw.mockResolvedValueOnce([]);
    await cancel(cancellationReview).expect(404);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
});

test('older clients without a review retain the per-booking cancellation path', async () => {
    const { cancel, tx, events } = fixture();
    await cancel().expect(200);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(events).toEqual(['booking', 'commit', 'cancel', 'notice']);
});

test('an escrow linked between the lock reads cannot be claimed with a stale lock set', async () => {
    const { report, cancel, tx, db } = fixture();
    const { cancellationReview } = await report();
    tx.$queryRaw.mockResolvedValueOnce([{ id: 'trip' }]).mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'b', escrowId: 'new' }]);
    await cancel(cancellationReview).expect(409);
    expect(db.transitBooking.updateMany).not.toHaveBeenCalled();
    expect(oweForCancelled).not.toHaveBeenCalled();
});

test.each([{ code: 'P2034' }, { code: 'P2010', meta: { code: '55P03' } }])(
    'a competing write asks for a fresh review without claiming a booking', async err => {
        const { report, cancel, tx, db, events } = fixture();
        tx.$executeRaw.mockRejectedValueOnce(err);
        const res = await cancel((await report()).cancellationReview).expect(409);
        expect(res.body.code).toBe('TRIP_REVIEW_CHANGED');
        expect(db.transitBooking.updateMany).not.toHaveBeenCalled();
        expect(events).not.toContain('notice');
    });

test('reviewed cancellation runs the locking SQL and rolls back on in-memory PostgreSQL', () => {
    const { execFileSync } = require('node:child_process');
    const path = require('node:path');
    const result = execFileSync(process.execPath, [
        path.join(__dirname, '../test-support/transit-cancellation-review-pglite-run.js'),
    ], {
        encoding: 'utf8', timeout: 60000,
        env: { NODE_ENV: 'test', NODE_PATH: process.env.NODE_PATH, SystemRoot: process.env.SystemRoot },
    });
    expect(result).toContain('PASS reviewed trip locks, business scope, rollback, commit and replay');
}, 70000);

describe('cashier review of fares paid to the operator', () => {
    test('subtracts acknowledged parts once, leaving completed payments and the sales figure separate', async () => {
        const { bookings, payments, report } = fixture();
        bookings.push({ ...row('paid'), metadata: { directPayment: { at: '2026-12-01', by: 1 } } },
            { ...row('missed'), status: 'NO_SHOW' }, { ...row('hold'), status: 'PENDING' });
        payments.push({ billId: 'b', amount: '23.00', received: '8.37', status: 'WAITING' },
            { billId: 'paid', amount: '23.00', received: '23.00' });
        const summary = await report();
        expect(summary.direct).toEqual({ currency: 'GHS', paid: '23.00', partialReceived: '8.37', toCollect: '14.63' });
        expect(summary.money.sold).toBe('69.00');
        payments[0].received = '0.00';
        expect((await report()).direct.toCollect).toBe('23.00');
    });

    test.each([{ received: null }, { received: '-1' }, { received: '28' },
        { amount: '12' }, { refundState: 'OWED' }])('unclear proof keeps the balance unknown %j', async patch => {
        const { payments, report } = fixture();
        payments.push({ billId: 'b', amount: '23.00', received: '8.50', ...patch });
        expect((await report()).direct).toMatchObject({ partialReceived: null, toCollect: null });
    });
});
