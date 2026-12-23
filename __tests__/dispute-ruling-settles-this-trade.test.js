// =============================================================================
// A dispute ruling settles exactly this trade's disputed amount, exactly.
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
//
// The amounts were JS floats (amount * percent / 100), and the float error
// was booked to revenue:fees. Now they are Prisma.Decimal at 8 places: the
// buyer's share of a SPLIT is rounded down and the vendor gets the rest, so
// any 0.00000001 remainder goes to the vendor and the two credits sum
// exactly to the frozen amount. The trade is claimed (DISPUTED → COMPLETED)
// by a conditional write first in the transaction, so a second ruling, run
// twice or at the same moment, pays nothing.
// dispute-ruling-exact.pg.test.js proves the same on PostgreSQL.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/ledgerService', () => {
    const { Prisma } = require('@prisma/client');
    return {
        post: jest.fn(async () => ({})),
        exactResidual: (total, parts) => parts.reduce((r, p) => r.minus(new Prisma.Decimal(p)), new Prisma.Decimal(total)),
    };
});

const { Prisma } = require('@prisma/client');
const DisputeResolutionService = require('../services/disputeResolutionService');
const ledger = require('../services/ledgerService');

const D = (v) => new Prisma.Decimal(v);
const BUYER = 11;
const VENDOR = 12;

function world({ frozen = { 7: '30', 8: '45' }, bucket = '75' } = {}) {
    // Vendor 12 has two disputed trades, #7 (30 frozen) and #8 (45 frozen):
    // one bucket of 75.
    const balances = { [VENDOR]: { disputeEscrowBalance: D(bucket), availableBalance: D(0) }, [BUYER]: { disputeEscrowBalance: D(0), availableBalance: D(0) } };
    const trades = {
        7: { id: 7, status: 'DISPUTED', userId: BUYER, vendorId: VENDOR, amountCrypto: 100, crypto: 'USDT', type: 'SELL' },
        8: { id: 8, status: 'DISPUTED', userId: BUYER, vendorId: VENDOR, amountCrypto: 200, crypto: 'USDT', type: 'SELL' },
        9: { id: 9, status: 'DISPUTED', userId: BUYER, vendorId: VENDOR, amountCrypto: 50, crypto: 'USDT', type: 'SELL' },
    };
    const resolutions = [];
    const numberWrites = [];
    const asDecimal = (v, where) => {
        if (typeof v === 'number') numberWrites.push(where);
        return D(v);
    };
    const tx = {
        user: {
            updateMany: jest.fn(async ({ where, data }) => {
                const b = balances[where.id];
                const amount = asDecimal(data.disputeEscrowBalance.decrement, 'disputeEscrowBalance.decrement');
                if (b.disputeEscrowBalance.lessThan(asDecimal(where.disputeEscrowBalance.gte, 'disputeEscrowBalance.gte'))) return { count: 0 };
                b.disputeEscrowBalance = b.disputeEscrowBalance.minus(amount);
                return { count: 1 };
            }),
            update: jest.fn(async ({ where, data }) => {
                balances[where.id].availableBalance = balances[where.id].availableBalance.plus(asDecimal(data.availableBalance.increment, 'availableBalance.increment'));
                return {};
            }),
        },
        trade: {
            // The claim: matches only a DISPUTED trade, as the row's status
            // is re-read under the row lock on PostgreSQL.
            updateMany: jest.fn(async ({ where, data }) => {
                const t = trades[where.id];
                if (!t || t.status !== where.status) return { count: 0 };
                t.status = data.status;
                return { count: 1 };
            }),
            update: jest.fn(async () => ({})),
        },
        disputeResolution: {
            create: jest.fn(async ({ data }) => {
                if (resolutions.some((r) => r.tradeId === data.tradeId)) throw Object.assign(new Error('Unique constraint failed on tradeId'), { code: 'P2002' });
                resolutions.push(data);
                return { id: 'res', ...data };
            }),
        },
    };
    // Transactions run one at a time, as two writers of the same trade row do
    // on PostgreSQL; a throw rolls back the balances and the trade's status.
    let chain = Promise.resolve();
    const prisma = {
        balances,
        trades,
        resolutions,
        numberWrites,
        tx,
        // A ruling reads the trade before its transaction; `stale` makes that
        // read return the DISPUTED snapshot even after another ruling.
        stale: false,
        trade: { findUnique: jest.fn(async ({ where }) => (trades[where.id] ? { ...trades[where.id], ...(prisma.stale ? { status: 'DISPUTED' } : {}) } : null)) },
        disputeResolution: { findUnique: jest.fn(async ({ where }) => (prisma.stale ? null : resolutions.find((r) => r.tradeId === where.tradeId) || null)) },
        transactionHistory: {
            findUnique: jest.fn(async ({ where }) => {
                const id = Number(String(where.txHash).replace('OVERPAYMENT_FREEZE_', ''));
                return frozen[id] != null ? { amountUsdc: D(frozen[id]) } : null;
            }),
        },
        $transaction: jest.fn((fn) => {
            const run = chain.then(async () => {
                const snapshot = JSON.stringify({ balances, trades, n: resolutions.length });
                try {
                    return await fn(tx);
                } catch (err) {
                    const back = JSON.parse(snapshot);
                    for (const id of Object.keys(balances)) {
                        balances[id] = { disputeEscrowBalance: D(back.balances[id].disputeEscrowBalance), availableBalance: D(back.balances[id].availableBalance) };
                    }
                    for (const id of Object.keys(trades)) trades[id].status = back.trades[id].status;
                    resolutions.length = back.n;
                    throw err;
                }
            });
            chain = run.catch(() => {});
            return run;
        }),
    };
    return prisma;
}

const svc = (prisma) => new DisputeResolutionService(prisma, { sendNotification: jest.fn(async () => {}) });
const REASON = 'Buyer proved the overpayment with a bank statement.';
const postedLines = () => ledger.post.mock.calls.map((c) => c[1].lines);
const sumOf = (lines, side) => lines.filter((l) => l[side]).reduce((s, l) => s.plus(D(l[side])), D(0));

beforeEach(() => ledger.post.mockClear());

describe('resolving a trade dispute', () => {
    test('pays out only this trade\'s frozen amount, leaving the other dispute\'s money in place', async () => {
        const prisma = world();
        const res = await svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON });
        expect(res.totalEscrow.toFixed(8)).toBe('30.00000000');
        expect(res.buyerAmount.toFixed(8)).toBe('30.00000000');
        expect(prisma.balances[BUYER].availableBalance.toFixed(8)).toBe('30.00000000');
        // Trade #8's 45 is still frozen.
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('45.00000000');
        expect(ledger.post).toHaveBeenCalledWith(prisma.tx, expect.objectContaining({
            lines: expect.arrayContaining([{ account: `user:${VENDOR}:dispute`, debit: '30.00000000' }]),
        }));
    });

    test('a split divides this trade\'s amount, not the bucket', async () => {
        const prisma = world();
        const res = await svc(prisma).resolveDispute({ tradeId: 8, adminId: 1, ruling: 'SPLIT', buyerPercent: 40, reason: REASON });
        expect(res.totalEscrow.toFixed(8)).toBe('45.00000000');
        expect(res.buyerAmount.toFixed(8)).toBe('18.00000000');
        expect(res.vendorAmount.toFixed(8)).toBe('27.00000000');
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('30.00000000');
    });

    test('a trade with nothing frozen is refused and moves nothing, even when the bucket holds other money', async () => {
        const prisma = world();
        await expect(svc(prisma).resolveDispute({ tradeId: 9, adminId: 1, ruling: 'VENDOR_WINS', reason: REASON }))
            .rejects.toThrow('No escrow funds found for this trade');
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('75.00000000');
    });

    test('if the bucket no longer holds the amount, nothing is paid', async () => {
        const prisma = world({ frozen: { 7: '30' }, bucket: '10' });
        await expect(svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON }))
            .rejects.toThrow('no longer holds');
        expect(prisma.tx.user.update).not.toHaveBeenCalled();
        expect(prisma.trades[7].status).toBe('DISPUTED');
    });
});

describe('exact money', () => {
    test('a split of 10.00000001 credits exactly 10.00000001: the remainder goes to the vendor', async () => {
        const prisma = world({ frozen: { 7: '10.00000001' }, bucket: '10.00000001' });
        const res = await svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'SPLIT', buyerPercent: 50, reason: REASON });
        expect(res.buyerAmount.toFixed(8)).toBe('5.00000000');
        expect(res.vendorAmount.toFixed(8)).toBe('5.00000001');
        expect(res.buyerAmount.plus(res.vendorAmount).toFixed(8)).toBe('10.00000001');
        // Balances: the bucket is drained exactly, the two credits sum to it.
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('0.00000000');
        expect(prisma.balances[BUYER].availableBalance.toFixed(8)).toBe('5.00000000');
        expect(prisma.balances[VENDOR].availableBalance.toFixed(8)).toBe('5.00000001');
        // Ledger: the same amounts, balanced with no revenue:fees residual line.
        const [lines] = postedLines();
        expect(lines).toEqual([
            { account: `user:${VENDOR}:dispute`, debit: '10.00000001' },
            { account: `user:${BUYER}:liability`, credit: '5.00000000' },
            { account: `user:${VENDOR}:liability`, credit: '5.00000001' },
        ]);
        expect(sumOf(lines, 'debit').equals(sumOf(lines, 'credit'))).toBe(true);
        // No balance was written with a JS number.
        expect(prisma.numberWrites).toEqual([]);
    });

    test('an awkward percentage still sums exactly and the vendor gets the remainder', () => {
        const { rulingAmounts } = DisputeResolutionService;
        for (const [total, pct] of [['10.00000001', 33.33], ['0.00000001', 50], ['99.99999999', 66.666], ['45', 40]]) {
            const { buyerAmount, vendorAmount } = rulingAmounts(D(total), 'SPLIT', pct);
            expect(buyerAmount.plus(vendorAmount).equals(D(total))).toBe(true);
            expect(buyerAmount.decimalPlaces()).toBeLessThanOrEqual(8);
            expect(vendorAmount.decimalPlaces()).toBeLessThanOrEqual(8);
            // The buyer's share is the exact share rounded down.
            expect(buyerAmount.lessThanOrEqualTo(D(total).times(pct).div(100))).toBe(true);
            expect(D(total).times(pct).div(100).minus(buyerAmount).lessThan(D('0.00000001'))).toBe(true);
        }
    });
});

describe('a ruling is paid once', () => {
    test('run twice: the second is refused and nothing is paid twice', async () => {
        const prisma = world();
        await svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON });
        await expect(svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON })).rejects.toThrow();
        expect(prisma.balances[BUYER].availableBalance.toFixed(8)).toBe('30.00000000');
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('45.00000000');
        expect(ledger.post).toHaveBeenCalledTimes(1);
    });

    test('run twice past a stale read: the claim in the transaction refuses the second', async () => {
        const prisma = world();
        await svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON });
        prisma.stale = true;
        await expect(svc(prisma).resolveDispute({ tradeId: 7, adminId: 2, ruling: 'VENDOR_WINS', reason: REASON }))
            .rejects.toThrow('already been resolved');
        expect(prisma.balances[BUYER].availableBalance.toFixed(8)).toBe('30.00000000');
        expect(prisma.balances[VENDOR].availableBalance.toFixed(8)).toBe('0.00000000');
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('45.00000000');
        expect(ledger.post).toHaveBeenCalledTimes(1);
        expect(prisma.resolutions).toHaveLength(1);
    });

    test('two rulings at once: exactly one pays', async () => {
        const prisma = world();
        const results = await Promise.allSettled([
            svc(prisma).resolveDispute({ tradeId: 7, adminId: 1, ruling: 'BUYER_WINS', reason: REASON }),
            svc(prisma).resolveDispute({ tradeId: 7, adminId: 2, ruling: 'VENDOR_WINS', reason: REASON }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(results.find((r) => r.status === 'rejected').reason.message).toMatch('already been resolved');
        // 30 left the bucket once and reached exactly one side.
        expect(prisma.balances[VENDOR].disputeEscrowBalance.toFixed(8)).toBe('45.00000000');
        expect(prisma.balances[BUYER].availableBalance.plus(prisma.balances[VENDOR].availableBalance).toFixed(8)).toBe('30.00000000');
        expect(ledger.post).toHaveBeenCalledTimes(1);
        expect(prisma.resolutions).toHaveLength(1);
    });
});
