// =============================================================================
// Admin AI ops read real data.
//
// GET /api/(admin/)ai/cfo-insights read Trade.amountUsd, prisma.fee, escrow
// dispute status OPEN and prisma.susuPool, none of which exist; each .catch
// turned the failure into 0, so the summary always said $0 volume and fees,
// no disputes, no pools. GET .../discount-candidates read User.isBanned,
// full_name and tradesAsSeller and swallowed the failure into []. POST
// .../approve-discount selected full_name (always 500) and otherwise reported
// a discount approved without writing anything; it is removed.
//
// "Collected fees" then summed every AdminProfitLog row. That table is an
// audit trail, not a revenue ledger (services/profitRevenueService.js): it
// holds each cash-out's full principal, profit liquidations (counted twice),
// the referrer's share of exit fees and refunds as positive rows. The figure
// is now the revenue the admin Revenue page reports (readRevenue).
// Discount candidates were ranked among 200 users taken in no order; the
// database now ranks every user by the same measure.
// ai-ops-real-figures.pg.test.js runs both queries on PostgreSQL.
// The stub refuses what Prisma refuses (models, fields, enum values).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockReadRevenue = jest.fn();
jest.mock('../services/profitRevenueService', () => ({ readRevenue: (...args) => mockReadRevenue(...args) }));

const { Prisma } = require('@prisma/client');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/aiRoutes');

const handlerOf = (method, path) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    return layer && layer.route.stack[layer.route.stack.length - 1].handle;
};
const call = async (method, path, prisma) => {
    let status = 200; let json;
    await handlerOf(method, path)({ body: {}, user: { id: 1, role: 'ADMIN' }, app: { get: () => prisma } },
        { status(c) { status = c; return this; }, json(b) { json = b; return this; } });
    return { status, json };
};

beforeEach(() => {
    mockReadRevenue.mockReset();
    mockReadRevenue.mockResolvedValue({ totalUsdc: 31.25 });
});

const cfoPrisma = (overrides = {}) => schemaCheckedPrisma({
    user: { count: async () => 40 },
    trade: { aggregate: async () => ({ _sum: { amountCrypto: new Prisma.Decimal('1250.5') } }) },
    // The audit trail holds a 1,000 USDC cash-out principal: not revenue.
    adminProfitLog: { aggregate: async () => ({ _sum: { amountUsdc: new Prisma.Decimal('1031.25') } }) },
    businessInvoice: { count: async () => 12 },
    escrowDispute: { count: async () => 2 },
    susuGroup: { count: async () => 4 },
    ...overrides,
});

test('cfo-insights reports completed volume, revenue, open disputes and active groups', async () => {
    const prisma = cfoPrisma();
    const out = await call('get', '/cfo-insights', prisma);
    expect(out.status).toBe(200);
    expect(out.json.summary).toContain('$1250.5 in total trade volume');
    expect(out.json.summary).toContain('$31.25 in collected fees');
    expect(out.json.summary).toContain('2 open disputes, and 4 active susu pools');
});

test('cfo-insights fees are the revenue the Revenue page reports, not a sum of AdminProfitLog', async () => {
    const prisma = cfoPrisma();
    const out = await call('get', '/cfo-insights', prisma);
    expect(out.json.summary).not.toContain('1031.25');
    expect(prisma.calls.some((c) => c.model === 'adminProfitLog')).toBe(false);
    expect(mockReadRevenue).toHaveBeenCalledTimes(1);
    const [db, range] = mockReadRevenue.mock.calls[0];
    expect(db).toBe(prisma);
    expect(range.from.getTime()).toBe(0);
    expect(range.to.getTime()).toBeGreaterThan(Date.now() - 60 * 1000);
});

test('cfo-insights fails honestly when a read fails', async () => {
    const prisma = schemaCheckedPrisma({ escrowDispute: { count: async () => { throw new Error('db down'); } } });
    const out = await call('get', '/cfo-insights', prisma);
    expect(out.status).toBe(500);
    mockReadRevenue.mockRejectedValueOnce(new Error('db down'));
    expect((await call('get', '/cfo-insights', cfoPrisma())).status).toBe(500);
});

describe('discount-candidates', () => {
    // The ranking query is the database's; the stub answers it as the
    // database would, and records the SQL and its parameters.
    function db({ ranked, users }) {
        const stub = schemaCheckedPrisma({
            user: {
                findMany: async (args) => {
                    // The old code took 200 users in no order: the busiest
                    // user (999) is not among them.
                    if (args.take === 200) return Array.from({ length: 200 }, (_, i) => ({ id: i + 1, email: `u${i}@x`, username: `u${i}`, _count: { tradesAsBuyer: 5, tradesAsVendor: 0 } }));
                    return users.filter((u) => args.where.id.in.includes(u.id));
                },
            },
        });
        const queries = [];
        return {
            user: stub.user,
            calls: stub.calls,
            queries,
            $queryRaw: async (strings, ...values) => { queries.push({ sql: strings.join('?'), values }); return ranked; },
        };
    }

    test('lists the most active users first, ranked over every user by trades as buyer plus vendor', async () => {
        const prisma = db({
            ranked: [{ userId: 999, tradeCount: 40 }, { userId: 1, tradeCount: 7 }],
            users: [{ id: 999, email: 'busy@x', username: 'busy' }, { id: 1, email: 'a@x', username: 'ama' }],
        });
        const out = await call('get', '/discount-candidates', prisma);
        expect(out.status).toBe(200);
        expect(out.json).toEqual([
            expect.objectContaining({ userId: 999, userName: 'busy', tradeCount: 40 }),
            expect.objectContaining({ userId: 1, userName: 'ama', tradeCount: 7 }),
        ]);
        const [{ sql, values }] = prisma.queries;
        expect(sql).toMatch(/UNION ALL/);
        expect(sql).toMatch(/"banStatus" = 'ACTIVE' AND u\."isDeleted" = false/);
        expect(sql).toMatch(/ORDER BY "tradeCount" DESC/);
        expect(values).toEqual([5, 10]);
    });

    test('no candidates: no user read', async () => {
        const prisma = db({ ranked: [], users: [] });
        const out = await call('get', '/discount-candidates', prisma);
        expect(out.json).toEqual([]);
        expect(prisma.calls.some((c) => c.model === 'user')).toBe(false);
    });
});

test('approve-discount is not served: it applied nothing', () => {
    expect(handlerOf('post', '/approve-discount')).toBeUndefined();
});
