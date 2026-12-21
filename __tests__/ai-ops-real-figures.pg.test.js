// =============================================================================
// Admin AI ops figures on real PostgreSQL (the unit suite stubs both queries).
//   1. cfo-insights "collected fees" is revenue as the Revenue page reads it:
//      a cash-out's principal and a profit liquidation in AdminProfitLog are
//      not counted.
//   2. discount-candidates is ranked by the database over every user, by
//      trades as buyer plus trades as vendor; a banned user is not listed.
// =============================================================================
'use strict';

const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[ai-ops-real-figures.pg] TEST_DATABASE_URL not set — skipping.');

describeDb('admin AI ops figures (real PostgreSQL)', () => {
    let prisma;
    let router;
    const made = { users: [] };
    const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const handlerOf = (path) => {
        const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.get);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const call = async (path) => {
        let status = 200; let json;
        await handlerOf(path)({ body: {}, user: { id: 1, role: 'ADMIN' }, app: { get: () => prisma } },
            { status(c) { status = c; return this; }, json(b) { json = b; return this; } });
        return { status, json };
    };

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        router = require('../routes/aiRoutes');
    });

    afterAll(async () => {
        if (!prisma) return;
        try {
            await prisma.trade.deleteMany({ where: { OR: [{ userId: { in: made.users } }, { vendorId: { in: made.users } }] } });
            await prisma.user.deleteMany({ where: { id: { in: made.users } } });
            await prisma.$executeRawUnsafe('TRUNCATE TABLE "AdminProfitLog" RESTART IDENTITY CASCADE');
        } catch (_) { /* best effort */ }
        await prisma.$disconnect();
    });

    test('collected fees leave out cash-out principal and profit liquidations', async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "AdminProfitLog" RESTART IDENTITY CASCADE');
        await prisma.adminProfitLog.createMany({
            data: [
                { amountUsdc: '4', source: 'EXIT_FEE', relatedTxId: 'full_fee_WD-1' },
                { amountUsdc: '1000', source: 'ARBITRAGE_SPREAD', relatedTxId: 'arbitrage_capture_WD-1' },
                { amountUsdc: '7', source: 'ARBITRAGE_SPREAD', relatedTxId: 'liquidation_admin_1_1764000000000' },
            ],
        });
        const out = await call('/cfo-insights');
        expect(out.status).toBe(200);
        expect(out.json.summary).toContain('$4 in collected fees');
    });

    async function user(over = {}) {
        const u = uniq();
        const row = await prisma.user.create({ data: { username: `aio_${u}`, email: `aio_${u}@test.local`, password: 'x', ...over } });
        made.users.push(row.id);
        return row;
    }
    const trades = (buyerId, vendorId, n) => prisma.trade.createMany({
        data: Array.from({ length: n }, () => ({
            userId: buyerId, vendorId, type: 'SELL', crypto: 'USDT', amountCrypto: '10', amountFiat: '155',
            status: 'COMPLETED', expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        })),
    });

    test('discount candidates are ranked by trades as buyer plus vendor; banned users are left out', async () => {
        const vendor = await user({ role: 'VENDOR' });
        const busy = await user();
        const banned = await user({ banStatus: 'BANNED_INDEF' });
        await trades(busy.id, vendor.id, 40);
        await trades(vendor.id, busy.id, 5);   // busy is the vendor here: 45 in all
        await trades(banned.id, vendor.id, 60);

        const out = await call('/discount-candidates');
        expect(out.status).toBe(200);
        const ids = out.json.map((c) => c.userId);
        expect(ids).toContain(busy.id);
        expect(ids).not.toContain(banned.id);
        expect(out.json.find((c) => c.userId === busy.id).tradeCount).toBe(45);
        // The vendor (105 trades) ranks above the busy buyer (45).
        expect(ids.indexOf(vendor.id)).toBeLessThan(ids.indexOf(busy.id));
        const counts = out.json.map((c) => c.tradeCount);
        expect(counts).toEqual([...counts].sort((a, b) => b - a));
        expect(counts.every((n) => n >= 5)).toBe(true);
    });
});
