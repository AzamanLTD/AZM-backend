'use strict';

/**
 * RIDE: RESERVE SEATS, PAY THE OPERATOR DIRECTLY, without a database:
 *   • until when the seats are kept (pure);
 *   • the settings: bounds, a business override, one platform-only count,
 *     and the admin routes that show and change them;
 *   • the release worker judges a booking by the time it was given;
 *   • a client cannot write that a booking was paid, sold or confirmed.
 * Everything against PostgreSQL: __tests__/transit-reservation.pg.test.js.
 */

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const reservations = require('../services/transitReservationService');
const settings = require('../services/orderExpirySettingsService');
const { makeDb } = require('./helpers/transitPrismaFake');

const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.UTC(2026, 11, 24, 8, 0);
const held = (departsIn, holdMinutes = 240, cutoffMinutes = 120) => {
    const at = reservations.heldUntil({ departureAt: new Date(now + departsIn), now, holdMinutes, cutoffMinutes });
    return at && (at.getTime() - now) / MIN;
};

describe('until when unpaid seats are kept', () => {
    test('the hold, or the cutoff before departure when that is earlier', () => {
        expect(held(48 * HOUR)).toBe(240);
        expect(held(5 * HOUR)).toBe(180);
        expect(held(2.5 * HOUR)).toBe(30);
    });

    test('near the cutoff the hold is short, and never past half the time left', () => {
        expect(held(2 * HOUR)).toBe(30);
        expect(held(40 * MIN)).toBe(20);
        expect(held(20 * MIN)).toBe(10);
        expect(held(19 * MIN)).toBeNull();
        expect(held(-HOUR)).toBeNull();
    });

    test('a passenger never gets more than the hold', () => {
        expect(held(48 * HOUR, 30)).toBe(30);
        expect(held(2 * HOUR, 30, 1440)).toBe(30);
    });
});

describe('the settings', () => {
    const table = (rows = []) => ({
        orderExpirySetting: {
            rows,
            findMany: async ({ where }) => rows.filter((r) => r.windowKey === where.windowKey && where.scopeKey.in.includes(r.scopeKey)),
            findUnique: async ({ where: { windowKey_scopeKey: k } }) => rows.find((r) => r.windowKey === k.windowKey && r.scopeKey === k.scopeKey) || null,
            upsert: async ({ create }) => { rows.push(create); return create; },
        },
        businessProfile: { findUnique: async ({ where }) => (where.id === 'biz-1' ? { id: 'biz-1' } : null) },
        auditLog: { rows: [], create: async function create({ data }) { this.rows.push(data); return data; } },
    });

    test('defaults sit inside their bounds, and a business override wins', async () => {
        for (const s of await settings.describeWindows(table())) {
            expect(s.minutes).toBe(s.default);
            expect(s.default).toBeGreaterThanOrEqual(s.min);
            expect(s.default).toBeLessThanOrEqual(s.max);
        }
        const db = table([{ windowKey: 'ride.reserveHoldMinutes', scopeKey: 'biz-1', minutes: 90 }]);
        const terms = await reservations.reservationTerms(db, { businessProfileId: 'biz-1', departureAt: new Date(now + 48 * HOUR), now });
        expect(terms).toEqual({ expiresAt: new Date(now + 90 * MIN), seatsPerTrip: 4, openTrips: 3 });
    });

    test('how many trips one person may hold is one platform value', async () => {
        const db = table();
        await expect(settings.setWindow(db, { key: 'ride.reserveOpenTrips', minutes: 5, businessProfileId: 'biz-1' }))
            .rejects.toMatchObject({ code: 'PLATFORM_ONLY' });
        await settings.setWindow(db, { key: 'ride.reserveOpenTrips', minutes: 5 });
        expect(await settings.resolveCount(db, 'ride.reserveOpenTrips')).toBe(5);
    });

    describe('for an admin', () => {
        const ctrl = require('../controllers/adminExpiryWindowsController');
        const call = async (fn, db, { params = {}, query = {}, body = {} } = {}) => {
            db.$transaction = (work) => work(db);
            const out = { status: 200 };
            const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
            await fn({ app: { get: () => db }, params, query, body, user: { id: 7, username: 'admin' }, ip: '::1' }, res);
            return out;
        };

        test('every setting is listed with its bounds and unit', async () => {
            const { body } = await call(ctrl.list, table());
            const by = Object.fromEntries(body.windows.map((w) => [w.key, w]));
            expect(by['ride.reserveHoldMinutes']).toMatchObject({ minutes: 240, min: 30, max: 2880, unit: 'minutes' });
            expect(by['ride.reserveCutoffMinutes']).toMatchObject({ minutes: 120, unit: 'minutes' });
            expect(by['ride.reserveSeatsPerTrip']).toMatchObject({ minutes: 4, unit: 'count' });
            expect(by['ride.seatHoldMinutes']).toMatchObject({ minutes: 8 });
        });

        test('a change is stored and audited; a bad one is neither', async () => {
            const db = table();
            const key = 'ride.reserveHoldMinutes';
            const ok = await call(ctrl.update, db, { params: { key }, body: { minutes: 180, businessProfileId: 'biz-1' } });
            expect(ok).toEqual({ status: 200, body: { success: true, key, businessProfileId: 'biz-1', minutes: 180 } });
            expect(db.auditLog.rows).toHaveLength(1);
            expect(db.auditLog.rows[0]).toMatchObject({ actorId: 7, action: 'UPDATE_EXPIRY_WINDOW', metadata: { key, from: null, to: 180 } });

            for (const [params, body, status] of [
                [{ key }, { minutes: 5 }, 400], [{ key }, { minutes: '180' }, 400], [{ key: 'nope' }, { minutes: 180 }, 400],
                [{ key }, { minutes: 180, businessProfileId: 'nobody' }, 404],
            ]) {
                // eslint-disable-next-line no-await-in-loop
                expect((await call(ctrl.update, db, { params, body })).status).toBe(status);
            }
            expect(db.auditLog.rows).toHaveLength(1);
            expect(db.orderExpirySetting.rows).toHaveLength(1);
        });
    });
});

describe('the release worker', () => {
    const Worker = require('../workers/transitBookingExpiryWorker');
    const cancelled = async (row) => {
        const cancel = jest.spyOn(require('../services/transitBookingService'), 'cancelTransitBooking')
            .mockResolvedValue({ alreadyCancelled: true, booking: row });
        const prisma = { transitBooking: { findMany: async () => [row] } };
        await new Worker(prisma, null, null)._tick();
        const { calls } = cancel.mock;
        cancel.mockRestore();
        return calls.map(([, args]) => args);
    };
    const base = { id: 'b1', bookingRef: 'TRN-1', customerId: 10, businessProfileId: 'bp-1', status: 'PENDING', seats: [], businessProfile: { userId: 20 } };

    test('waits for the time the passenger was given, not the short seat hold', async () => {
        const createdAt = new Date(Date.now() - 2 * HOUR);
        expect(await cancelled({ ...base, createdAt, expiresAt: new Date(Date.now() + HOUR) })).toEqual([]);
        expect(await cancelled({ ...base, createdAt, expiresAt: new Date(Date.now() - HOUR) }))
            .toEqual([expect.objectContaining({ bookingId: 'b1', onlyFromStatuses: ['PENDING'] })]);
        // A booking that was given no time keeps the seat hold from its creation.
        expect(await cancelled({ ...base, createdAt, expiresAt: null })).toHaveLength(1);
    });
});

describe('only the server says a booking is paid', () => {
    test('marks sent with a booking are dropped', async () => {
        const ctrl = require('../controllers/transitController');
        const create = jest.fn(async ({ data }) => ({ id: 'b1', ...data, businessProfile: { userId: 20 } }));
        const db = {
            ...makeDb(),
            transitBooking: { create, count: async () => 0, findUnique: async () => null },
            businessProfile: { findUnique: async () => ({ id: 'bp-1', userId: 20, isSuspended: false, category: 'LOGISTICS' }) },
        };
        const res = { status() { return this; }, json() { return this; } };
        await ctrl.createBooking({
            app: { get: (k) => (k === 'prisma' ? db : null) },
            user: { id: 10 },
            body: {
                businessProfileId: 'bp-1', pickupAddress: 'Circle', dropoffAddress: 'Madina', amountUsdc: 2, scheduledAt: new Date(Date.now() + HOUR).toISOString(),
                metadata: { note: 'two bags', paidBy: 'CASH', channel: 'COUNTER', directPayment: { at: 'x', by: 1 }, confirmed: {}, payout: {}, boarding: {} },
            },
        }, res);
        expect(create).toHaveBeenCalledTimes(1);
        expect(create.mock.calls[0][0].data.bookingRef).toMatch(/^AZM-\d{8}-\d{9}$/);
        expect(create.mock.calls[0][0].data.metadata).toEqual({ note: 'two bags' });
    });

    test('an operator\'s record needs both who and when', () => {
        expect(reservations.directPaymentOf({ metadata: { directPayment: { at: 'x', by: 1 } } })).toBeTruthy();
        for (const metadata of [null, [], {}, { directPayment: true }, { directPayment: { at: 'x' } }, { directPayment: { by: 1 } }]) {
            expect(reservations.directPaymentOf({ metadata })).toBeNull();
        }
    });
});
