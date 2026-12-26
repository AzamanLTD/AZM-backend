// =============================================================================
// GET /api/admin/users/:id/detail answers the user record.
//
// Its selects named fields the models do not have (Trade.buyerId, amountUsdc,
// feeUsdc, adTitle; Withdrawal.amountUsdc, feeUsdc, method, destinationLabel;
// DisputeResolution.buyerId, vendorId, resolution; Ad.userId, title,
// pricePerUsdc), so the admin user record always answered 500. The stub here
// refuses what Prisma refuses (fields checked against the generated schema).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/adminRoutes');

const layer = router.stack.find((l) => l.route && l.route.path === '/users/:id/detail' && l.route.methods.get);
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

test('the record loads, with the user\'s trades, payouts, disputes and ads', async () => {
    const prisma = schemaCheckedPrisma({
        user: { findUnique: async () => ({ id: 5, username: 'kojo' }) },
        trade: { findMany: async () => [{ id: 70, status: 'COMPLETED', createdAt: new Date() }] },
        withdrawal: { findMany: async () => [{ id: 3, status: 'PENDING', createdAt: new Date() }] },
        disputeResolution: { findMany: async () => [{ id: 'd1', status: 'EXECUTED', reason: 'paid', tradeId: 70, createdAt: new Date() }] },
        ad: { findMany: async () => [] },
    });
    // The person's part of both audit logs is one raw read (services/auditSearch).
    prisma.$queryRaw = async () => [{ id: 'a1', log: 'ACTS', action: 'BAN_USER', actorName: 'ama', details: { reason: 'Insults' }, createdAt: new Date() }];
    let status = 200; let body;
    await handler({ params: { id: '5' }, app: { get: (k) => (k === 'prisma' ? prisma : null) } },
        { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
    expect(status).toBe(200);
    expect(body.data.recentTrades).toHaveLength(1);
    expect(body.data.recentActions).toEqual([expect.objectContaining({ action: 'BAN_USER', adminName: 'ama', changes: { reason: 'Insults' } })]);
    expect(body.data.recentDisputes[0].tradeId).toBe(70);
    const trades = prisma.calls.find((c) => c.model === 'trade').args.where;
    expect(trades).toEqual({ OR: [{ userId: 5 }, { vendorId: 5 }] });
    expect(prisma.calls.find((c) => c.model === 'disputeResolution').args.where).toEqual({ trade: { OR: [{ userId: 5 }, { vendorId: 5 }] } });
    expect(prisma.calls.find((c) => c.model === 'ad').args.where).toEqual({ vendorId: 5, status: 'ACTIVE' });
});
