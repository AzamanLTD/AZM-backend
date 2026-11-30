// =============================================================================
// A dispute ruling is exact and paid once (real PostgreSQL).
//
// The unit suite (dispute-ruling-settles-this-trade.test.js) runs the ruling
// against a stub. This one proves on the database what was written:
//   1. a SPLIT of 10.00000001 at 50% credits the buyer 5.00000000 and the
//      vendor 5.00000001 (the remainder goes to the vendor); the vendor's
//      dispute bucket drops by exactly 10.00000001; the ledger posting has the
//      same amounts and balances with no revenue:fees line;
//   2. two rulings of the same trade at the same moment: one pays, the other
//      is refused (the trade is claimed DISPUTED → COMPLETED by a conditional
//      write that the second waits on and then matches nothing);
//   3. a ruling run again later is refused and pays nothing.
// =============================================================================
'use strict';

const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[dispute-ruling-exact] TEST_DATABASE_URL not set — skipping.');

describeDb('dispute ruling, exact and once (real PostgreSQL)', () => {
    let prisma;
    let DisputeResolutionService;
    const made = { users: [], trades: [] };
    const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const REASON = 'Buyer proved the overpayment with a bank statement.';

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        DisputeResolutionService = require('../services/disputeResolutionService');
    });

    afterAll(async () => {
        if (!prisma) return;
        const tradeIds = made.trades;
        const userIds = made.users;
        try {
            const keys = tradeIds.map((id) => `ledger:p2p:dispute-resolve:${id}`);
            const txs = await prisma.ledgerTransaction.findMany({ where: { idempotencyKey: { in: keys } }, select: { id: true } });
            await prisma.journalEntry.deleteMany({ where: { ledgerTransactionId: { in: txs.map((t) => t.id) } } });
            await prisma.ledgerTransaction.deleteMany({ where: { id: { in: txs.map((t) => t.id) } } });
            await prisma.disputeResolution.deleteMany({ where: { tradeId: { in: tradeIds } } });
            await prisma.transactionHistory.deleteMany({ where: { userId: { in: userIds } } });
            await prisma.trade.deleteMany({ where: { id: { in: tradeIds } } });
        } catch (_) { /* best effort; the battery truncates */ }
        await prisma.$disconnect();
    });

    async function disputedTrade(frozen) {
        const u = uniq();
        const buyer = await prisma.user.create({ data: { username: `drb_${u}`, email: `drb_${u}@test.local`, password: 'x' } });
        const vendor = await prisma.user.create({
            data: { username: `drv_${u}`, email: `drv_${u}@test.local`, password: 'x', role: 'VENDOR', disputeEscrowBalance: frozen },
        });
        const admin = await prisma.user.create({ data: { username: `dra_${u}`, email: `dra_${u}@test.local`, password: 'x', role: 'ADMIN' } });
        made.users.push(buyer.id, vendor.id, admin.id);
        const trade = await prisma.trade.create({
            data: {
                userId: buyer.id, vendorId: vendor.id, type: 'SELL', crypto: 'USDT',
                amountCrypto: '100', amountFiat: '1550', status: 'DISPUTED',
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            },
        });
        made.trades.push(trade.id);
        await prisma.transactionHistory.create({
            data: {
                userId: vendor.id, type: 'OVERPAYMENT_FREEZE', amountUsdc: frozen, feeUsdc: 0,
                status: 'COMPLETED', txHash: `OVERPAYMENT_FREEZE_${trade.id}`,
            },
        });
        return { buyer, vendor, admin, trade };
    }

    const service = () => new DisputeResolutionService(prisma, { sendNotification: async () => {} });
    const balances = async (id) => prisma.user.findUnique({ where: { id }, select: { availableBalance: true, disputeEscrowBalance: true } });
    const postings = async (tradeId) => {
        const tx = await prisma.ledgerTransaction.findMany({ where: { idempotencyKey: `ledger:p2p:dispute-resolve:${tradeId}` }, select: { id: true } });
        const entries = tx.length
            ? await prisma.journalEntry.findMany({ where: { ledgerTransactionId: { in: tx.map((t) => t.id) } }, orderBy: { lineNumber: 'asc' } })
            : [];
        return { count: tx.length, entries };
    };

    test('a split of 10.00000001 is exact in balances and ledger; the vendor gets the remainder', async () => {
        const { buyer, vendor, admin, trade } = await disputedTrade('10.00000001');
        await service().resolveDispute({ tradeId: trade.id, adminId: admin.id, ruling: 'SPLIT', buyerPercent: 50, reason: REASON });

        const b = await balances(buyer.id);
        const v = await balances(vendor.id);
        expect(b.availableBalance.toFixed(8)).toBe('5.00000000');
        expect(v.availableBalance.toFixed(8)).toBe('5.00000001');
        expect(v.disputeEscrowBalance.toFixed(8)).toBe('0.00000000');

        const res = await prisma.disputeResolution.findUnique({ where: { tradeId: trade.id } });
        expect(res.buyerAmount.toFixed(8)).toBe('5.00000000');
        expect(res.vendorAmount.toFixed(8)).toBe('5.00000001');
        expect(res.totalEscrow.toFixed(8)).toBe('10.00000001');

        const { count, entries } = await postings(trade.id);
        expect(count).toBe(1);
        const lines = entries.map((e) => ({ account: e.account, debit: e.debit.toFixed(8), credit: e.credit.toFixed(8) }));
        expect(lines).toEqual(expect.arrayContaining([
            { account: `user:${vendor.id}:dispute`, debit: '10.00000001', credit: '0.00000000' },
            { account: `user:${buyer.id}:liability`, debit: '0.00000000', credit: '5.00000000' },
            { account: `user:${vendor.id}:liability`, debit: '0.00000000', credit: '5.00000001' },
        ]));
        expect(lines.some((l) => l.account === 'revenue:fees')).toBe(false);
    });

    test('two rulings at once: one pays, the other is refused', async () => {
        const { buyer, vendor, admin, trade } = await disputedTrade('30');
        const results = await Promise.allSettled([
            service().resolveDispute({ tradeId: trade.id, adminId: admin.id, ruling: 'BUYER_WINS', reason: REASON }),
            service().resolveDispute({ tradeId: trade.id, adminId: admin.id, ruling: 'VENDOR_WINS', reason: REASON }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);

        const b = await balances(buyer.id);
        const v = await balances(vendor.id);
        expect(b.availableBalance.plus(v.availableBalance).toFixed(8)).toBe('30.00000000');
        expect(v.disputeEscrowBalance.toFixed(8)).toBe('0.00000000');
        expect(await prisma.disputeResolution.count({ where: { tradeId: trade.id } })).toBe(1);
        expect((await postings(trade.id)).count).toBe(1);
    });

    test('a ruling run again is refused and pays nothing', async () => {
        const { buyer, vendor, admin, trade } = await disputedTrade('12.5');
        await service().resolveDispute({ tradeId: trade.id, adminId: admin.id, ruling: 'BUYER_WINS', reason: REASON });
        await expect(service().resolveDispute({ tradeId: trade.id, adminId: admin.id, ruling: 'BUYER_WINS', reason: REASON })).rejects.toThrow();

        expect((await balances(buyer.id)).availableBalance.toFixed(8)).toBe('12.50000000');
        expect((await balances(vendor.id)).disputeEscrowBalance.toFixed(8)).toBe('0.00000000');
        expect((await postings(trade.id)).count).toBe(1);
    });
});
