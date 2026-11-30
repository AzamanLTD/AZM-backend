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
// The stub refuses what Prisma refuses (models, fields, enum values).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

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

test('cfo-insights reports completed volume, booked fees, open disputes and active groups', async () => {
    const prisma = schemaCheckedPrisma({
        user: { count: async () => 40 },
        trade: { aggregate: async () => ({ _sum: { amountCrypto: new Prisma.Decimal('1250.5') } }) },
        adminProfitLog: { aggregate: async () => ({ _sum: { amountUsdc: new Prisma.Decimal('31.25') } }) },
        businessInvoice: { count: async () => 12 },
        escrowDispute: { count: async () => 2 },
        susuGroup: { count: async () => 4 },
    });
    const out = await call('get', '/cfo-insights', prisma);
    expect(out.status).toBe(200);
    expect(out.json.summary).toContain('$1250.5 in total trade volume');
    expect(out.json.summary).toContain('$31.25 in collected fees');
    expect(out.json.summary).toContain('2 open disputes, and 4 active susu pools');
});

test('cfo-insights fails honestly when a read fails', async () => {
    const prisma = schemaCheckedPrisma({ escrowDispute: { count: async () => { throw new Error('db down'); } } });
    const out = await call('get', '/cfo-insights', prisma);
    expect(out.status).toBe(500);
});

test('discount-candidates lists active users with five or more trades', async () => {
    const prisma = schemaCheckedPrisma({
        user: {
            findMany: async () => [
                { id: 1, email: 'a@x', username: 'ama', _count: { tradesAsBuyer: 4, tradesAsVendor: 3 } },
                { id: 2, email: 'b@x', username: 'kofi', _count: { tradesAsBuyer: 1, tradesAsVendor: 0 } },
            ],
        },
    });
    const out = await call('get', '/discount-candidates', prisma);
    expect(out.status).toBe(200);
    expect(out.json).toEqual([expect.objectContaining({ userId: 1, userName: 'ama', tradeCount: 7 })]);
});

test('approve-discount is not served: it applied nothing', () => {
    expect(handlerOf('post', '/approve-discount')).toBeUndefined();
});
