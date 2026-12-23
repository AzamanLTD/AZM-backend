// __tests__/withdrawal-reject-notice-amount.test.js
// =============================================================================
// The customer's withdrawal notice shows the TRUE amount for every payout kind.
//
// THE DEFECT: the rejection notice was built from `withdrawal.amount`. A
// native-GHS payout keeps a zero USDC mirror in that column and its real money
// in `amountGhs`, so rejecting a parked GHS payout told the customer
// "Your withdrawal of 0 was rejected" while GHS 80.00 came back.
//
// PINNED HERE (no database):
//   1. The figure helper picks GHS for native-GHS rows, USDC otherwise, and
//      returns null (never 0) when no positive amount is known.
//   2. Rejecting a parked native-GHS payout through resolveManualReview sends
//      a notice with the refunded GHS figure.
//   3. With no knowable amount the notice is worded without a figure.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn() }));
jest.mock('../utils/audit', () => ({ audit: jest.fn(async () => {}) }));
jest.mock('../services/payoutProviderOwnership', () => ({
    resolvePayoutOwner: jest.fn(async () => ({ status: 'UNKNOWN' })),
}));
jest.mock('../src/services/nativeGhsWithdrawalService', () => ({
    reverseNativeGhsWithdrawal: jest.fn(),
}));

const { Prisma } = require('@prisma/client');
const { withdrawalNoticeFigure } = require('../utils/withdrawalNoticeAmount');
const nativeGhsWithdrawalService = require('../src/services/nativeGhsWithdrawalService');

describe('withdrawalNoticeFigure', () => {
    test('native GHS uses the refunded GHS figure, never the zero USDC mirror', () => {
        const w = { amount: new Prisma.Decimal(0), amountGhs: new Prisma.Decimal('80.00'), settlementCurrency: 'GHS_NATIVE' };
        expect(withdrawalNoticeFigure(w, { refundedAmount: 80, refundedCurrency: 'GHS' })).toBe('GHS 80.00');
    });

    test('native GHS falls back to amountGhs when the refunded figure is missing', () => {
        const w = { amount: new Prisma.Decimal(0), amountGhs: new Prisma.Decimal('125.5'), settlementCurrency: 'GHS_NATIVE' };
        expect(withdrawalNoticeFigure(w)).toBe('GHS 125.50');
        expect(withdrawalNoticeFigure(w, { refundedAmount: NaN, refundedCurrency: 'GHS' })).toBe('GHS 125.50');
    });

    test('a GHS refund marks the payout native even when the mirror lacks settlementCurrency', () => {
        const w = { amount: new Prisma.Decimal(0), amountGhs: null, settlementCurrency: null };
        expect(withdrawalNoticeFigure(w, { refundedAmount: '42.10', refundedCurrency: 'GHS' })).toBe('GHS 42.10');
    });

    test('native GHS with no known amount returns null, never 0', () => {
        const w = { amount: new Prisma.Decimal(0), amountGhs: null, settlementCurrency: 'GHS_NATIVE' };
        expect(withdrawalNoticeFigure(w)).toBeNull();
        expect(withdrawalNoticeFigure({ ...w, amountGhs: new Prisma.Decimal(0) })).toBeNull();
    });

    test('USDC payouts use the refunded amount, then amount', () => {
        const w = { amount: new Prisma.Decimal('20'), amountGhs: null, settlementCurrency: null };
        expect(withdrawalNoticeFigure(w)).toBe('20.00 USDC');
        expect(withdrawalNoticeFigure(w, { refundedAmount: 20.5 })).toBe('20.50 USDC');
    });

    test('small USDC amounts keep their digits instead of rounding to 0.00', () => {
        const w = { amount: new Prisma.Decimal('0.004'), settlementCurrency: null };
        expect(withdrawalNoticeFigure(w)).toBe('0.004 USDC');
    });

    test('zero, negative or missing USDC amounts return null', () => {
        expect(withdrawalNoticeFigure({ amount: new Prisma.Decimal(0) })).toBeNull();
        expect(withdrawalNoticeFigure({ amount: -3 })).toBeNull();
        expect(withdrawalNoticeFigure({})).toBeNull();
        expect(withdrawalNoticeFigure(null)).toBeNull();
    });
});

describe('resolveManualReview REJECT notice for a native-GHS payout', () => {
    const { resolveManualReview } = require('../controllers/adminController');

    function buildPrisma(withdrawal) {
        return {
            withdrawal: {
                findUnique: jest.fn(async () => withdrawal),
                findFirst: jest.fn(async () => ({ status: 'NEEDS_MANUAL_REVIEW' })),
            },
            transactionHistory: {
                findUnique: jest.fn(async () => ({
                    id: 'tx-1', txHash: 'ref-ghs-1', status: 'PENDING', settlementCurrency: 'GHS_NATIVE',
                })),
            },
            fiatProviderEvent: { count: jest.fn(async () => 0) },
            $queryRawUnsafe: jest.fn(async (sql, ...args) => {
                if (sql.includes('SELECT "transactionHistoryId" FROM "Withdrawal"')) {
                    return [{ transactionHistoryId: 'tx-1' }];
                }
                if (sql.includes('"entityType" = $1') && args[0] === 'WITHDRAWAL') {
                    return [{ reason: 'AMOUNT_EXCEEDS_THRESHOLD', reference: 'ref-ghs-1', details: { phase: 'PRE_DISPATCH' }, lastSeenAt: new Date() }];
                }
                return [];
            }),
        };
    }

    async function reject(withdrawal) {
        const prisma = buildPrisma(withdrawal);
        const sendNotification = jest.fn(async () => ({}));
        const req = {
            user: { id: 1, username: 'ops' },
            params: { id: String(withdrawal.id) },
            body: { action: 'REJECT', reason: 'Destination could not be verified' },
            ip: '127.0.0.1',
            app: {
                get: (k) => {
                    if (k === 'prisma') return prisma;
                    if (k === 'notificationService') return { sendNotification };
                    return null;
                },
            },
        };
        const res = { status(code) { this.statusCode = code; return this; }, json(p) { this.payload = p; return this; } };
        await resolveManualReview(req, res);
        return { res, sendNotification };
    }

    beforeEach(() => {
        nativeGhsWithdrawalService.reverseNativeGhsWithdrawal.mockReset();
    });

    test('the notice carries the refunded GHS amount, not the zero USDC mirror', async () => {
        nativeGhsWithdrawalService.reverseNativeGhsWithdrawal.mockResolvedValue({ reversed: true, amountGhs: '80.00' });
        const { res, sendNotification } = await reject({
            id: 7, userId: 3, status: 'NEEDS_MANUAL_REVIEW', transactionHistoryId: 'tx-1',
            amount: new Prisma.Decimal(0), amountGhs: new Prisma.Decimal('80.00'), settlementCurrency: 'GHS_NATIVE',
        });
        expect(res.statusCode).toBe(200);
        expect(sendNotification).toHaveBeenCalledTimes(1);
        const { body } = sendNotification.mock.calls[0][0];
        expect(body).toBe('Your withdrawal of GHS 80.00 was rejected: Destination could not be verified. Funds have been returned to your wallet.');
        expect(body).not.toMatch(/of 0\b/);
    });

    test('with no knowable amount the notice has no figure at all', async () => {
        nativeGhsWithdrawalService.reverseNativeGhsWithdrawal.mockResolvedValue({ reversed: true });
        const { res, sendNotification } = await reject({
            id: 8, userId: 3, status: 'NEEDS_MANUAL_REVIEW', transactionHistoryId: 'tx-1',
            amount: new Prisma.Decimal(0), amountGhs: null, settlementCurrency: 'GHS_NATIVE',
        });
        expect(res.statusCode).toBe(200);
        const { body } = sendNotification.mock.calls[0][0];
        expect(body).toBe('Your withdrawal was rejected: Destination could not be verified. Funds have been returned to your wallet.');
    });
});
