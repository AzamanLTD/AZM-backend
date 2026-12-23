// =============================================================================
// Hotel cancellation and no-show terms for paid stays.
//
// Owner decision (28 Nov 2026): the hotel sets its own terms (a late window and
// the share it keeps on a late cancellation or a no-show); Azaman sets the most
// any hotel may keep, in the Fee Lab. The terms in force when the guest pays
// are fixed on the booking.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const terms = require('../services/stayPenaltyTerms');

const revisions = (rows) => ({
    adminMoneySettingRevision: { findMany: jest.fn(async ({ where }) => rows.filter((r) => where.key.in.includes(r.key))) },
});

describe('platform limits', () => {
    test('default to 10% each when Azaman has set nothing', async () => {
        expect(await terms.readLimits(revisions([]))).toEqual({ maxLateCancelBps: 1000, maxNoShowBps: 1000 });
    });

    test('the newest Fee Lab revision wins; a malformed row is ignored', async () => {
        const db = revisions([
            { key: 'stayPenalty.maxLateCancelBps', kind: 'bps', valueInt: 2500, effectiveAt: new Date(), createdAt: new Date() },
            { key: 'stayPenalty.maxNoShowBps', kind: 'enum', valueEnum: 'X', effectiveAt: new Date(), createdAt: new Date() },
        ]);
        expect(await terms.readLimits(db)).toEqual({ maxLateCancelBps: 2500, maxNoShowBps: 1000 });
    });
});

describe('the terms a paying guest gets', () => {
    const hotel = (stayPenalties) => ({ businessMeta: { stayPenalties } });

    test('a hotel that set nothing charges nothing', () => {
        expect(terms.hotelTerms(hotel(undefined))).toEqual({ lateCancelHours: 0, lateCancelBps: 0, noShowBps: 0 });
    });

    test("the hotel's shares, held to Azaman's limits", () => {
        const t = terms.effectiveTerms(terms.hotelTerms(hotel({ lateCancelHours: 48, lateCancelBps: 3000, noShowBps: 500 })), { maxLateCancelBps: 2000, maxNoShowBps: 1000 });
        expect(t).toEqual({ lateCancelHours: 48, lateCancelBps: 2000, noShowBps: 500 });
    });

    test('a late share with no window (or a window with no share) is no late fee', () => {
        const limits = { maxLateCancelBps: 5000, maxNoShowBps: 5000 };
        expect(terms.effectiveTerms({ lateCancelHours: 0, lateCancelBps: 2000, noShowBps: 0 }, limits).lateCancelBps).toBe(0);
        expect(terms.effectiveTerms({ lateCancelHours: 24, lateCancelBps: 0, noShowBps: 0 }, limits).lateCancelHours).toBe(0);
    });

    test('a cancellation inside the window is late; before it, free', () => {
        const t = { lateCancelHours: 48, lateCancelBps: 2000, noShowBps: 0 };
        const start = new Date('2026-12-10T14:00:00Z');
        expect(terms.isLateCancellation(t, start, new Date('2026-12-07T14:00:00Z').getTime())).toBe(false);
        expect(terms.isLateCancellation(t, start, new Date('2026-12-08T14:00:00Z').getTime())).toBe(true);
        expect(terms.isLateCancellation(null, start, Date.now())).toBe(false);
    });

    test('from the check-in day, cancelling costs the larger of the late and no-show shares', () => {
        const t = { lateCancelHours: 48, lateCancelBps: 1000, noShowBps: 2500 };
        const start = new Date('2026-12-10T00:00:00Z');
        expect(terms.cancellationShareBps(t, start, new Date('2026-12-07T12:00:00Z').getTime())).toBe(0);
        expect(terms.cancellationShareBps(t, start, new Date('2026-12-09T12:00:00Z').getTime())).toBe(1000);
        expect(terms.cancellationShareBps(t, start, new Date('2026-12-10T11:00:00Z').getTime())).toBe(2500);
        // No late window, but a no-show share: free before the day, the no-show share on it.
        const noWindow = { lateCancelHours: 0, lateCancelBps: 0, noShowBps: 1000 };
        expect(terms.cancellationShareBps(noWindow, start, new Date('2026-12-09T23:00:00Z').getTime())).toBe(0);
        expect(terms.cancellationShareBps(noWindow, start, new Date('2026-12-10T09:00:00Z').getTime())).toBe(1000);
    });

    test('the terms carry the exact moment a cancellation becomes late', async () => {
        const hotelRow = { businessMeta: { stayPenalties: { lateCancelHours: 24, lateCancelBps: 1000, noShowBps: 0 } } };
        const t = await terms.termsForBooking(revisions([]), hotelRow, new Date('2026-12-01T10:00:00Z'), { startDatetime: new Date('2026-12-10T00:00:00Z') });
        expect(t.lateFrom).toBe('2026-12-09T00:00:00.000Z');
    });

    test('the terms the app showed must match the terms in force', () => {
        const live = { lateCancelHours: 24, lateCancelBps: 1000, noShowBps: 500 };
        expect(terms.termsMatch({ lateCancelHours: 24, lateCancelBps: 1000, noShowBps: 500 }, live)).toBe(true);
        expect(terms.termsMatch({ lateCancelHours: 24, lateCancelBps: 0, noShowBps: 500 }, live)).toBe(false);
        expect(terms.termsMatch(null, live)).toBe(false);
        expect(terms.chargesNothing({ lateCancelHours: 24, lateCancelBps: 0, noShowBps: 0 })).toBe(true);
    });

    test('a booking made before the terms existed carries none', () => {
        expect(terms.bookingTerms({ metadata: { paidStay: true } })).toBeNull();
        expect(terms.bookingTerms({ metadata: { stayTerms: { lateCancelHours: 24, lateCancelBps: 1500, noShowBps: 800 } } }))
            .toEqual({ lateCancelHours: 24, lateCancelBps: 1500, noShowBps: 800 });
    });
});

describe('the hotel saves its terms', () => {
    const prismaFor = () => {
        const business = { id: 'bp-1', businessMeta: { stayCheckIn: { allowIdCheck: true } } };
        const db = {
            business,
            ...revisions([{ key: 'stayPenalty.maxNoShowBps', kind: 'bps', valueInt: 1500, effectiveAt: new Date(), createdAt: new Date() }]),
            $executeRaw: jest.fn(async () => 1),
            businessProfile: {
                findUnique: jest.fn(async () => business),
                update: jest.fn(async ({ data }) => Object.assign(business, data)),
            },
        };
        db.$transaction = jest.fn(async (fn) => fn(db));
        return db;
    };

    test('within the limits: saved beside the other settings, with the row locked', async () => {
        const prisma = prismaFor();
        const out = await terms.setHotelTerms(prisma, { businessProfileId: 'bp-1', lateCancelHours: 24, lateCancelBps: 1000, noShowBps: 1500 });
        expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
        expect(out.terms).toEqual({ lateCancelHours: 24, lateCancelBps: 1000, noShowBps: 1500 });
        expect(prisma.business.businessMeta.stayCheckIn).toEqual({ allowIdCheck: true });
        expect(prisma.business.businessMeta.stayPenalties).toEqual(expect.objectContaining({ lateCancelHours: 24, noShowBps: 1500 }));
    });

    test('above a limit is refused, naming the limit', async () => {
        await expect(terms.setHotelTerms(prismaFor(), { businessProfileId: 'bp-1', lateCancelHours: 24, lateCancelBps: 1000, noShowBps: 2000 }))
            .rejects.toMatchObject({ httpStatus: 422, code: 'ABOVE_LIMIT', message: expect.stringContaining('15%') });
    });

    test('a window over a week, or a fractional share, is refused', async () => {
        await expect(terms.setHotelTerms(prismaFor(), { businessProfileId: 'bp-1', lateCancelHours: 200, lateCancelBps: 0, noShowBps: 0 }))
            .rejects.toMatchObject({ code: 'INVALID_WINDOW' });
        await expect(terms.setHotelTerms(prismaFor(), { businessProfileId: 'bp-1', lateCancelHours: 24, lateCancelBps: 10.5, noShowBps: 0 }))
            .rejects.toMatchObject({ code: 'INVALID_SHARE' });
    });
});

describe('cancelling a paid stay', () => {
    jest.resetModules();
    const escrowMock = {
        _refundBookingEscrowTx: jest.fn(async () => ({})),
        _splitReleaseFundedEscrowTx: jest.fn(async () => ({ penaltyAmount: 36, refundAmount: 144 })),
        _releaseBookingEscrowTx: jest.fn(),
        REFUND_CLAIMABLE: ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'],
    };
    jest.doMock('../services/bookingEscrowService', () => escrowMock);
    jest.doMock('../services/feeRefundPolicy', () => ({ REFUND_CAUSE: { CUSTOMER_CANCELLED: 'CUSTOMER_CANCELLED', NO_SHOW: 'NO_SHOW', EXPIRED: 'EXPIRED', BUSINESS_CANCELLED: 'BUSINESS_CANCELLED' }, refundsFeeNow: jest.fn(async () => false) }));
    const lifecycle = require('../services/reservationLifecycleService');

    const stay = (startIso, stayTerms) => ({
        id: 'r-1', customerId: 10, status: 'CONFIRMED', startDatetime: new Date(startIso),
        metadata: { paidStay: true, ...(stayTerms ? { stayTerms } : {}) },
        escrow: { id: 'e-1', status: 'FUNDED' }, businessProfile: { userId: 7 },
    });
    const prismaWith = (reservation) => {
        const tx = {
            reservation: {
                findUnique: jest.fn(async () => reservation),
                updateMany: jest.fn(async () => ({ count: 1 })),
            },
            smartEscrow: { updateMany: jest.fn(async () => ({ count: 1 })) },
        };
        return { tx, $transaction: jest.fn(async (fn) => fn(tx)), reservation: tx.reservation };
    };

    beforeEach(() => jest.clearAllMocks());

    test('on the check-in day: the larger share, so a no-show cannot be dodged', async () => {
        const started = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const prisma = prismaWith(stay(started, { lateCancelHours: 0, lateCancelBps: 0, noShowBps: 1500 }));
        await lifecycle.cancelReservation(prisma, { reservationId: 'r-1', customerId: 10 });
        expect(escrowMock._splitReleaseFundedEscrowTx.mock.calls[0][1]).toEqual(expect.objectContaining({ penaltyPct: 0.15, reason: 'Cancelled on the check-in day' }));
    });

    test('inside the late window: the hotel keeps its share, the rest comes back', async () => {
        const soon = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
        const prisma = prismaWith(stay(soon, { lateCancelHours: 48, lateCancelBps: 2000, noShowBps: 0 }));
        await lifecycle.cancelReservation(prisma, { reservationId: 'r-1', customerId: 10 });
        expect(escrowMock._splitReleaseFundedEscrowTx).toHaveBeenCalledTimes(1);
        expect(escrowMock._splitReleaseFundedEscrowTx.mock.calls[0][1]).toEqual(expect.objectContaining({
            escrowId: 'e-1', penaltyPct: 0.2, maxPct: 1, bookingOutcome: 'CANCELLED_CUSTOMER', bookingId: 'r-1',
        }));
        expect(escrowMock._refundBookingEscrowTx).not.toHaveBeenCalled();
    });

    test('before the window, or with no terms: a full refund as before', async () => {
        const later = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
        await lifecycle.cancelReservation(prismaWith(stay(later, { lateCancelHours: 48, lateCancelBps: 2000, noShowBps: 0 })), { reservationId: 'r-1', customerId: 10 });
        await lifecycle.cancelReservation(prismaWith(stay(new Date(Date.now() + 3600 * 1000).toISOString(), null)), { reservationId: 'r-1', customerId: 10 });
        expect(escrowMock._splitReleaseFundedEscrowTx).not.toHaveBeenCalled();
        expect(escrowMock._refundBookingEscrowTx).toHaveBeenCalledTimes(2);
    });
});
