jest.mock('../src/services/fiatLiquidityActivationService', () => ({
    isAuthorityModeActive: jest.fn().mockResolvedValue(false),
    readMode: jest.fn().mockResolvedValue({ active: false, latched: false, flagged: false }),
}));

const PayoutBatchWorker = require('../workers/payoutBatchWorker');
const { withTransactions } = require('./helpers/mockTransaction');

// §P.5-D: the worker records dispatch evidence through the liquidity
// authority collaborator before/around every dispatch — stub the boundary.
jest.mock('../src/services/fiatLiquidityService', () => ({
    isAuthorityEnabled: jest.fn().mockResolvedValue(false),
    toExactGhsDecimal: jest.fn((v) => v),
    recordProviderEvent: jest.fn().mockResolvedValue({ replay: false }),
    inTransitIfRecorded: jest.fn().mockResolvedValue({ skipped: true }),
    settleIfRecorded: jest.fn().mockResolvedValue({ skipped: true }),
}));

describe('PayoutBatchWorker canonical withdrawal transaction', () => {
    const settings = {
        autoPayoutEnabled: true,
        autoPayoutMaxAmountUsdc: 200,
        autoPayoutThresholdUsdc: 500,
        autoPayoutIntervalMs: 120000,
    };

    test('atomically claims before dispatching with canonical reference and network', async () => {
        const initiateTransfer = jest.fn().mockResolvedValue({ _provider: 'mtn', provider: 'MTN_MOMO_DISBURSEMENT', status: 'ACCEPTED' });
        const withdrawalUpdate = jest.fn().mockResolvedValue({});
        const withdrawalUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
        const txCreate = jest.fn();
        const txFindMany = jest.fn().mockResolvedValue([{
            id: 'tx-1', txHash: 'canonical-ref-1', status: 'PENDING', userId: 7, amountUsdc: 50,
        }]);
        const prisma = {
            globalSettings: { findUnique: jest.fn().mockResolvedValue(settings) },
            fiatLiquidityState: { findUnique: jest.fn().mockResolvedValue(null) },
            systemFiatPool: { findUnique: jest.fn().mockResolvedValue({ balance: 1000 }) },
        // §P.5-D per-row regime: no reservation row → this is a LEGACY
        // withdrawal; the legacy SystemFiatPool policy applies.
        fiatLiquidityReservation: { findUnique: jest.fn().mockResolvedValue(null) },
            withdrawal: {
                // The claim re-reads the row INSIDE the claim transaction.
                // A real Prisma read honours `select`; the claim transaction re-reads the
                // immutable identity it needs to re-resolve the canonical row, so the fake
                // returns a faithful row rather than an id+status stub.
                findUnique: jest.fn(async (args) => ({
                    id: args && args.where ? args.where.id : 91,
                    status: 'PENDING',
                    userId: 7,
                    amount: 50,
                    destination: '0240000000',
                    network: 'TELECEL',
                    settlementCurrency: 'USDC',
                    createdAt: new Date('2026-08-30T10:00:00.000Z'),
                })),
                findMany: jest.fn().mockResolvedValue([{
                    id: 91, userId: 7, amount: 50, destination: '0240000000', network: 'TELECEL',
                    payoutMethod: 'MTN_MOMO', createdAt: new Date('2026-08-30T10:00:00.000Z'),
                }]),
                update: withdrawalUpdate,
                updateMany: withdrawalUpdateMany,
            },
            transactionHistory: { findMany: txFindMany, findUnique: jest.fn(), create: txCreate },
            $queryRawUnsafe: jest.fn().mockResolvedValue([]), // r18: no bridge link, no bridge-linked exclusions
            $executeRawUnsafe: jest.fn().mockResolvedValue(1), // r18: bridge claim wins (one affected row)
        };
        const worker = new PayoutBatchWorker(withTransactions(prisma), null, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        expect(result.processed).toBe(1);
        expect(withdrawalUpdateMany).toHaveBeenCalledWith({
            // r271e: the dispatch claim accepts APPROVED rows too — an
            // admin-approved payout is dispatched by the worker, never stranded.
            where: { id: 91, status: { in: ['PENDING', 'APPROVED'] } }, data: { status: 'PROCESSING' },
        });
        expect(initiateTransfer).toHaveBeenCalledWith(expect.objectContaining({
            referenceId: 'canonical-ref-1', externalId: 'auto_payout_91', network: 'TELECEL',
        }));
        expect(withdrawalUpdate).not.toHaveBeenCalled();
        expect(txCreate).not.toHaveBeenCalled();
    });

    test('refuses auto-dispatch when another worker has already claimed the withdrawal', async () => {
        const initiateTransfer = jest.fn();
        const prisma = {
            globalSettings: { findUnique: jest.fn().mockResolvedValue(settings) },
            fiatLiquidityState: { findUnique: jest.fn().mockResolvedValue(null) },
            systemFiatPool: { findUnique: jest.fn().mockResolvedValue({ balance: 1000 }) },
        // §P.5-D per-row regime: no reservation row → this is a LEGACY
        // withdrawal; the legacy SystemFiatPool policy applies.
        fiatLiquidityReservation: { findUnique: jest.fn().mockResolvedValue(null) },
            withdrawal: {
                // The claim re-reads the row INSIDE the claim transaction.
                // A real Prisma read honours `select`; the claim transaction re-reads the
                // immutable identity it needs to re-resolve the canonical row, so the fake
                // returns a faithful row rather than an id+status stub.
                findUnique: jest.fn(async (args) => ({
                    id: args && args.where ? args.where.id : 91,
                    status: 'PENDING',
                    userId: 7,
                    amount: 50,
                    destination: '0240000000',
                    network: 'TELECEL',
                    settlementCurrency: 'USDC',
                    createdAt: new Date('2026-08-30T10:00:00.000Z'),
                })),
                findMany: jest.fn().mockResolvedValue([{
                    id: 93, userId: 7, amount: 50, destination: '0240000000', network: 'MTN',
                    payoutMethod: 'MTN_MOMO', createdAt: new Date('2026-08-30T10:00:00.000Z'),
                }]),
                update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            transactionHistory: {
                findMany: jest.fn().mockResolvedValue([{ id: 'tx-3', txHash: 'ref-3', status: 'PENDING', amountUsdc: 50 }]),
                findUnique: jest.fn(),
            },
            $queryRawUnsafe: jest.fn().mockResolvedValue([]), // r18: no bridge link, no bridge-linked exclusions
            $executeRawUnsafe: jest.fn().mockResolvedValue(1), // r18: bridge claim wins (one affected row)
        };
        const worker = new PayoutBatchWorker(withTransactions(prisma), null, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        expect(result.processed).toBe(0);
        expect(result.flagged).toBe(0);
        expect(result.details.errors).toEqual([{ id: 93, reason: 'WITHDRAWAL_ALREADY_CLAIMED' }]);
        expect(initiateTransfer).not.toHaveBeenCalled();
    });

    test('flags ambiguous canonical transaction correlation instead of dispatching', async () => {
        const initiateTransfer = jest.fn();
        const prisma = {
            globalSettings: { findUnique: jest.fn().mockResolvedValue(settings) },
            fiatLiquidityState: { findUnique: jest.fn().mockResolvedValue(null) },
            systemFiatPool: { findUnique: jest.fn().mockResolvedValue({ balance: 1000 }) },
        // §P.5-D per-row regime: no reservation row → this is a LEGACY
        // withdrawal; the legacy SystemFiatPool policy applies.
        fiatLiquidityReservation: { findUnique: jest.fn().mockResolvedValue(null) },
            withdrawal: {
                // The claim re-reads the row INSIDE the claim transaction.
                // A real Prisma read honours `select`; the claim transaction re-reads the
                // immutable identity it needs to re-resolve the canonical row, so the fake
                // returns a faithful row rather than an id+status stub.
                findUnique: jest.fn(async (args) => ({
                    id: args && args.where ? args.where.id : 91,
                    status: 'PENDING',
                    userId: 7,
                    amount: 50,
                    destination: '0240000000',
                    network: 'TELECEL',
                    settlementCurrency: 'USDC',
                    createdAt: new Date('2026-08-30T10:00:00.000Z'),
                })),
                findMany: jest.fn().mockResolvedValue([{
                    id: 92, userId: 7, amount: 50, destination: '0240000000', network: 'AIRTELTIGO',
                    payoutMethod: 'MTN_MOMO', createdAt: new Date('2026-08-30T10:00:00.000Z'),
                }]),
                update: jest.fn().mockResolvedValue({}),
                // §r41: parking is a conditional PENDING-only claim (updateMany)
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            transactionHistory: {
                findMany: jest.fn().mockResolvedValue([
                    { id: 'tx-1', txHash: 'ref-1', status: 'PENDING', amountUsdc: 50 },
                    { id: 'tx-2', txHash: 'ref-2', status: 'PENDING', amountUsdc: 50 },
                ]),
                findUnique: jest.fn(),
            },
            $queryRawUnsafe: jest.fn().mockResolvedValue([]), // r18: no bridge link, no bridge-linked exclusions
            $executeRawUnsafe: jest.fn().mockResolvedValue(1), // r18: bridge claim wins (one affected row)
        };
        const worker = new PayoutBatchWorker(withTransactions(prisma), null, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        expect(result.processed).toBe(0);
        expect(result.flagged).toBe(1);
        expect(initiateTransfer).not.toHaveBeenCalled();
        // §r41: the pre-dispatch parking is a CONDITIONAL PENDING-only claim —
        // never the old unconditional update.
        expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
            // r271e: pre-dispatch parking claims PENDING/APPROVED (both are
            // provably undispatched states).
            where: { id: 92, status: { in: ['PENDING', 'APPROVED'] } },
            data: { status: 'NEEDS_MANUAL_REVIEW' },
        });
    });

    // ── DUST-SETTLEMENT GUARD (owner policy on #369, defense in depth) ─────
    // A legacy row whose USDC amount quantizes to 0.00 GHS at the current
    // rate is a payout that cannot exist: NEVER dispatched to the provider.
    // Parked pre-claim for manual resolution. New withdrawals are refused
    // at request time (wallet/direct-fiat guards); this catches rows that
    // predate those guards or slip past them.
    test('a legacy dust withdrawal is parked, never dispatched as 0.00 GHS', async () => {
        const initiateTransfer = jest.fn().mockResolvedValue({ _provider: 'mtn', provider: 'MTN_MOMO_DISBURSEMENT', status: 'ACCEPTED' });
        const prisma = {
            globalSettings: { findUnique: jest.fn().mockResolvedValue({ ...settings, liveRetailRate: 13 }) },
            systemFiatPool: { findUnique: jest.fn().mockResolvedValue({ balance: 1000 }) },
            fiatLiquidityReservation: { findUnique: jest.fn().mockResolvedValue(null) }, // legacy regime
            withdrawal: {
                findMany: jest.fn().mockResolvedValue([{
                    id: 94, userId: 7, amount: 0.0001, destination: '0240000000', network: 'MTN',
                    payoutMethod: 'MTN_MOMO', createdAt: new Date('2026-08-30T10:00:00.000Z'),
                }]),
                update: jest.fn().mockResolvedValue({}),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            transactionHistory: {
                findMany: jest.fn().mockResolvedValue([
                    { id: 'tx-dust-1', txHash: 'dust-ref-1', status: 'PENDING', userId: 7, amountUsdc: 0.0001 },
                ]),
                findUnique: jest.fn(),
            },
            $queryRawUnsafe: jest.fn().mockResolvedValue([]),
            $executeRawUnsafe: jest.fn().mockResolvedValue(1),
        };
        // §WP-H D2: parking is ONE transaction — evidence write + status CAS
        // under the authority lock. The harness must model that transaction,
        // otherwise _claimForManualReview catches its own TypeError, returns
        // false, and the guard looks like it never fired.
        prisma.$transaction = jest.fn(async (cb) => cb(prisma));
        const worker = new PayoutBatchWorker(prisma, null, { initiateTransfer }, null);
        const result = await worker._processBatch({ ...settings, liveRetailRate: 13 }, { isManualTrigger: true });

        // 0.0001 USDC * 13 = 0.0013 GHS -> 0.00 at pesewa precision: dust.
        expect(result.processed).toBe(0);
        expect(result.flagged).toBe(1);
        expect(result.details.flaggedManualReview[0]).toMatchObject({ id: 94, reason: 'DUST_SETTLEMENT' });
        expect(initiateTransfer).not.toHaveBeenCalled();
        expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
            where: { id: 94, status: { in: ['PENDING', 'APPROVED'] } },
            data: { status: 'NEEDS_MANUAL_REVIEW' },
        });
    });
});

// ── P0: provider unknown-outcome classification ──────────────────────────────
describe('PayoutBatchWorker provider outcome classification', () => {
    const settings = {
        autoPayoutEnabled: true,
        autoPayoutMaxAmountUsdc: 200,
        autoPayoutThresholdUsdc: 500,
        autoPayoutIntervalMs: 120000,
    };

    const buildPrisma = ({ withdrawal, update, updateMany }) => ({
        globalSettings: { findUnique: jest.fn().mockResolvedValue({ ...settings, liveRetailRate: 13 }) },
        fiatLiquidityState: { findUnique: jest.fn().mockResolvedValue(null) },
        systemFiatPool: { findUnique: jest.fn().mockResolvedValue({ balance: 1000 }) },
        // §P.5-D per-row regime: no reservation row → this is a LEGACY
        // withdrawal; the legacy SystemFiatPool policy applies.
        fiatLiquidityReservation: { findUnique: jest.fn().mockResolvedValue(null) },
        withdrawal: {
                // A real Prisma read honours `select`; the claim transaction re-reads the
                // immutable identity it needs to re-resolve the canonical row, so the fake
                // returns a faithful row rather than an id+status stub.
                findUnique: jest.fn(async (args) => ({
                    id: args && args.where ? args.where.id : 91,
                    status: 'PENDING',
                    userId: 7,
                    amount: 50,
                    destination: '0240000000',
                    network: 'TELECEL',
                    settlementCurrency: 'USDC',
                    createdAt: new Date('2026-08-30T10:00:00.000Z'),
                })),
            findMany: jest.fn().mockResolvedValue([withdrawal]),
            update,
            updateMany,
        },
        transactionHistory: {
            findMany: jest.fn().mockResolvedValue([{ id: 'tx-1', txHash: 'ref-1', status: 'PENDING', amountUsdc: 50 }]),
            findUnique: jest.fn(),
        },
        $queryRawUnsafe: jest.fn().mockResolvedValue([]), // r18: no bridge link, no bridge-linked exclusions
        $executeRawUnsafe: jest.fn().mockResolvedValue(1), // r18: bridge claim wins (one affected row)
    });

    const baseWithdrawal = {
        id: 101, userId: 7, amount: 50, destination: '0240000000', network: 'MTN',
        payoutMethod: 'MTN_MOMO', createdAt: new Date('2026-08-30T10:00:00.000Z'),
    };

    test('UNKNOWN_OUTCOME stays PROCESSING for reconciliation — never flagged for manual review', async () => {
        const dispatchErr = new Error('socket hang up');
        dispatchErr.providerOutcome = 'UNKNOWN_OUTCOME';
        const initiateTransfer = jest.fn().mockRejectedValue(dispatchErr);
        const update = jest.fn();
        const updateMany = jest.fn().mockResolvedValue({ count: 1 });
        const prisma = buildPrisma({ withdrawal: baseWithdrawal, update, updateMany });
        const adminEmit = jest.fn();
        const io = { emit: jest.fn(), to: jest.fn(() => ({ emit: adminEmit })) };

        const worker = new PayoutBatchWorker(withTransactions(prisma), io, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        // claim happened before dispatch (r271e: PENDING/APPROVED claim)
        expect(updateMany).toHaveBeenCalledWith({
            where: { id: 101, status: { in: ['PENDING', 'APPROVED'] } }, data: { status: 'PROCESSING' },
        });
        // NOT moved out of the reconciliation pipeline
        expect(update).not.toHaveBeenCalled();
        expect(result.flagged).toBe(0);
        expect(result.details.unknownOutcome).toEqual([{
            id: 101, amount: 50, reason: 'DISBURSEMENT_OUTCOME_UNKNOWN',
            providerOutcome: 'UNKNOWN_OUTCOME', error: 'socket hang up',
        }]);
        // observability alert for ambiguous dispatches, to the admin room only
        expect(io.to).toHaveBeenCalledWith('admin_ops_room');
        expect(io.emit).not.toHaveBeenCalledWith('admin_alert', expect.anything());
        expect(adminEmit).toHaveBeenCalledWith('admin_alert', expect.objectContaining({
            type: 'PAYOUTS_PENDING_PROVIDER_RECONCILIATION', count: 1,
        }));
    });

    test('UNCLASSIFIED adapter errors are conservatively treated as unknown outcome', async () => {
        const initiateTransfer = jest.fn().mockRejectedValue(new Error('provider exploded'));
        const update = jest.fn();
        const updateMany = jest.fn().mockResolvedValue({ count: 1 });
        const prisma = buildPrisma({ withdrawal: baseWithdrawal, update, updateMany });

        const worker = new PayoutBatchWorker(withTransactions(prisma), { emit: jest.fn(), to: jest.fn(() => ({ emit: jest.fn() })) }, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        expect(update).not.toHaveBeenCalled();
        expect(result.details.unknownOutcome[0]).toMatchObject({
            id: 101, providerOutcome: 'UNKNOWN_OUTCOME',
        });
    });

    test('DEFINITIVE_REJECTION still flags manual review (explicit provider refusal)', async () => {
        const dispatchErr = new Error('MTN transfer rejected: INVALID_MSISDN');
        dispatchErr.providerOutcome = 'DEFINITIVE_REJECTION';
        const initiateTransfer = jest.fn().mockRejectedValue(dispatchErr);
        const update = jest.fn().mockResolvedValue({});
        const updateMany = jest.fn().mockResolvedValue({ count: 1 });
        const prisma = buildPrisma({ withdrawal: baseWithdrawal, update, updateMany });

        const worker = new PayoutBatchWorker(withTransactions(prisma), { emit: jest.fn(), to: jest.fn(() => ({ emit: jest.fn() })) }, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        // §r41: post-dispatch exception parking is a CONDITIONAL
        // PROCESSING-only claim (the dispatch claim was already won).
        expect(updateMany).toHaveBeenCalledWith({
            where: { id: 101, status: { in: ['PROCESSING'] } },
            data: { status: 'NEEDS_MANUAL_REVIEW' },
        });
        expect(result.flagged).toBe(1);
        expect(result.details.unknownOutcome).toEqual([]);
    });

    test('NOT_DISPATCHED (provably no provider I/O) flags manual review', async () => {
        const dispatchErr = new Error('[MtnDisbursementService] recipientPhone is required.');
        dispatchErr.providerOutcome = 'NOT_DISPATCHED';
        const initiateTransfer = jest.fn().mockRejectedValue(dispatchErr);
        const update = jest.fn().mockResolvedValue({});
        const updateMany = jest.fn().mockResolvedValue({ count: 1 });
        const prisma = buildPrisma({ withdrawal: baseWithdrawal, update, updateMany });

        const worker = new PayoutBatchWorker(withTransactions(prisma), { emit: jest.fn(), to: jest.fn(() => ({ emit: jest.fn() })) }, { initiateTransfer }, null);
        const result = await worker._processBatch(settings, { isManualTrigger: true });

        expect(updateMany).toHaveBeenCalledWith({
            where: { id: 101, status: { in: ['PROCESSING'] } },
            data: { status: 'NEEDS_MANUAL_REVIEW' },
        });
        expect(result.flagged).toBe(1);
    });
});


describe('PayoutBatchWorker admin alerts', () => {
    const alert = { type: 'PAYOUTS_NEED_MANUAL_REVIEW', count: 1, items: [], timestamp: 't' };

    test('go only to the admin room, never to every connected socket', () => {
        const roomEmit = jest.fn();
        const io = { emit: jest.fn(), to: jest.fn(() => ({ emit: roomEmit })) };
        new PayoutBatchWorker({}, io, { initiateTransfer: jest.fn() }, null)._alertAdmins(alert);
        expect(io.to).toHaveBeenCalledWith('admin_ops_room');
        expect(roomEmit).toHaveBeenCalledWith('admin_alert', alert);
        expect(io.emit).not.toHaveBeenCalled();
    });

    test('never fail the run: no socket server, one without rooms, or one that throws', () => {
        const make = (io) => new PayoutBatchWorker({}, io, { initiateTransfer: jest.fn() }, null);
        expect(() => make(null)._alertAdmins(alert)).not.toThrow();
        const roomless = { emit: jest.fn() };
        expect(() => make(roomless)._alertAdmins(alert)).not.toThrow();
        expect(roomless.emit).not.toHaveBeenCalled();
        expect(() => make({ to: () => { throw new Error('socket down'); } })._alertAdmins(alert)).not.toThrow();
    });
});
