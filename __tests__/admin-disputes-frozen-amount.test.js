// =============================================================================
// Each disputed trade carries the exact amount a ruling would move.
//
// The admin portal's P2P dispute ruling confirmation must state the amount
// that moves: the trade's frozen dispute amount, which
// disputeResolutionService.resolveDispute settles from the freeze record
// (TransactionHistory OVERPAYMENT_FREEZE_<tradeId>, rounded down to 8
// places). GET /api/admin/disputes did not send it. Each row now carries
// frozenAmountUsdc as an exact 8-place string, or null when the trade has no
// freeze (a ruling then refuses).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');
const { getAllDisputes } = require('../controllers/adminController');

function call(trades, freezes) {
    const prisma = {
        trade: {
            findMany: jest.fn(async ({ take }) => trades.slice(0, take)),
            count: jest.fn(async () => trades.length),
        },
        transactionHistory: {
            findMany: jest.fn(async ({ where }) => freezes.filter((f) => where.txHash.in.includes(f.txHash))),
        },
    };
    let body;
    const res = { status() { return this; }, json(b) { body = b; return this; } };
    return getAllDisputes({ app: { get: () => prisma }, query: {} }, res).then(() => ({ body, prisma }));
}

describe('GET /api/admin/disputes', () => {
    const trades = [
        { id: 11, status: 'DISPUTED', amountCrypto: '25.5' },
        { id: 12, status: 'DISPUTED', amountCrypto: '9' },
        { id: 13, status: 'DISPUTED', amountCrypto: '3' },
    ];
    const freezes = [
        { txHash: 'OVERPAYMENT_FREEZE_11', amountUsdc: new Prisma.Decimal('25.12345678') },
        { txHash: 'OVERPAYMENT_FREEZE_13', amountUsdc: new Prisma.Decimal('7.5') },
        { txHash: 'OVERPAYMENT_FREEZE_99', amountUsdc: new Prisma.Decimal('1000') }, // another trade's
    ];

    test('each row carries its frozen amount, exact, or null without a freeze', async () => {
        const { body } = await call(trades, freezes);
        expect(body.disputes.map((d) => [d.id, d.frozenAmountUsdc])).toEqual([
            [11, '25.12345678'],
            [12, null],
            [13, '7.50000000'],
        ]);
    });

    test('reads exactly the freeze records of the trades on the page', async () => {
        const { prisma } = await call(trades, freezes);
        expect(prisma.transactionHistory.findMany.mock.calls[0][0].where.txHash.in)
            .toEqual(['OVERPAYMENT_FREEZE_11', 'OVERPAYMENT_FREEZE_12', 'OVERPAYMENT_FREEZE_13']);
    });

    test('the amount is the one the ruling settles', async () => {
        const { body } = await call(trades, freezes);
        // resolveDispute: freeze.amountUsdc rounded down to 8 places.
        const settled = new Prisma.Decimal(freezes[0].amountUsdc).toDecimalPlaces(8, Prisma.Decimal.ROUND_DOWN).toFixed(8);
        expect(body.disputes[0].frozenAmountUsdc).toBe(settled);
    });

    test('no disputes, no freeze lookup', async () => {
        const { body, prisma } = await call([], freezes);
        expect(body.disputes).toEqual([]);
        expect(prisma.transactionHistory.findMany).not.toHaveBeenCalled();
    });
});
