// =============================================================================
// A dispute ruling settles exactly this trade's disputed amount.
//
// resolveDispute paid out the escrow holder's WHOLE disputeEscrowBalance. That
// bucket is shared by every dispute the user is part of (other trades'
// frozen overpayments, SmartEscrow disputes), so with two open disputes on
// the same vendor, one ruling paid out both, and a ruling on a trade with
// nothing frozen could pay out another dispute's money.
//
// Now the ruling settles the amount frozen for this trade
// (TransactionHistory OVERPAYMENT_FREEZE_<tradeId>, on the vendor, written by
// flagOverpayment), with a guarded decrement; a trade with nothing frozen is
// refused and nothing moves.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/ledgerService', () => {
    const { Prisma } = require('@prisma/client');
    return {
        post: jest.fn(async () => ({})),
        exactResidual: (total, parts) => parts.reduce((r, p) => r.minus(new Prisma.Decimal(p)), new Prisma.Decimal(total)),
    };
});

const DisputeResolutionService = require('../services/disputeResolutionService');
const ledger = require('../services/ledgerService');

const BUYER = 11;
const VENDOR = 12;

function world({ frozen = { 7: 30, 8: 45 }, bucket = 75 } = {}) {
    // Vendor 12 has two disputed trades, #7 (30 frozen) and #8 (45 frozen):
    // one bucket of 75.
    const balances = { [VENDOR]: { disputeEscrowBalance: bucket, availableBalance: 0 }, [BUYER]: { disputeEscrowBalance: 0, availableBalance: 0 } };
    const trades = {
        7: { id: 7, status: 'DISPUTED', userId: BUYER, vendorId: VENDOR, amountCrypto: 100, crypto: 'USDT', type: 'SELL' },
        8: { id: 8, status: 'DISPUTED', userId: BUYER, vendorId: VENDOR, amountCrypto: 200, crypto: 'USDT', type: 'SELL' },
        9: { id: 9, status: 'DISPUTED', userId: BUYER, vendorId: VENDOR, amountCrypto: 50, crypto: 'USDT', type: 'SELL' },
    };
    const tx = {
        user: {
            updateMany: jest.fn(async ({ where, data }) => {
                const b = balances[where.id];
                const amount = Number(data.disputeEscrowBalance.decrement);
                if (b.disputeEscrowBalance < Number(where.disputeEscrowBalance.gte)) return { count: 0 };
                b.disputeEscrowBalance -= amount;
                return { count: 1 };
            }),
            update: jest.fn(async ({ where, data }) => {
                balances[where.id].availableBalance += Number(data.availableBalance.increment);
                return {};
            }),
        },
        trade: { update: jest.fn(async () => ({})) },
        disputeResolution: { create: jest.fn(async ({ data }) => ({ id: 'res', ...data })) },
    };
    const prisma = {
        balances,
        tx,
        trade: { findUnique: jest.fn(async ({ where }) => trades[where.id] || null) },
        disputeResolution: { findUnique: jest.fn(async () => null) },
        user: { findUnique: jest.fn(async ({ where }) => ({ ...balances[where.id] })) },
        transactionHistory: {
            findUnique: jest.fn(async ({ where }) => {
                const id = Number(String(where.txHash).replace('OVERPAYMENT_FREEZE_', ''));
                return frozen[id] != null ? { amountUsdc: frozen[id] } : null;
            }),
        },
        $transaction: jest.fn(async (fn) => fn(tx)),
    };
    return prisma;
}

const svc = (prisma) => new DisputeResolutionService(prisma, { sendNotification: jest.fn(async () => {}) });
const REASON = 'Buyer proved the overpayment with a bank statement.';

describe('resolving a trade dispute', () => {
    test('pays out only this trade\'s frozen amount, leaving the other dispute\'s money in place', async () => {
        const prisma = world();
        const res = await svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON });
        expect(res.totalEscrow).toBe(30);
        expect(res.buyerAmount).toBe(30);
        expect(prisma.balances[BUYER].availableBalance).toBe(30);
        // Trade #8's 45 is still frozen.
        expect(prisma.balances[VENDOR].disputeEscrowBalance).toBe(45);
        expect(ledger.post).toHaveBeenCalledWith(prisma.tx, expect.objectContaining({
            lines: expect.arrayContaining([{ account: `user:${VENDOR}:dispute`, debit: '30.00000000' }]),
        }));
    });

    test('a split divides this trade\'s amount, not the bucket', async () => {
        const prisma = world();
        const res = await svc(prisma).resolveDispute({ tradeId: 8, adminId: 1, ruling: 'SPLIT', buyerPercent: 40, reason: REASON });
        expect(res.totalEscrow).toBe(45);
        expect(res.buyerAmount).toBeCloseTo(18, 8);
        expect(res.vendorAmount).toBeCloseTo(27, 8);
        expect(prisma.balances[VENDOR].disputeEscrowBalance).toBe(30);
    });

    test('a trade with nothing frozen is refused and moves nothing, even when the bucket holds other money', async () => {
        const prisma = world();
        await expect(svc(prisma).resolveDispute({ tradeId: 9, adminId: 1, ruling: 'VENDOR_WINS', reason: REASON }))
            .rejects.toThrow('No escrow funds found for this trade');
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.balances[VENDOR].disputeEscrowBalance).toBe(75);
    });

    test('if the bucket no longer holds the amount, nothing is paid', async () => {
        const prisma = world({ frozen: { 7: 30 }, bucket: 10 });
        await expect(svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON }))
            .rejects.toThrow('no longer holds');
        expect(prisma.tx.user.update).not.toHaveBeenCalled();
    });
});
