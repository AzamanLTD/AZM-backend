// =============================================================================
// GET /api/business-os/invoices/stats reports cedi revenue beside USDC.
//
// totalRevenueUsdc sums billTotalUsdc of paid invoices. A cedi invoice
// (currency 'GHS') keeps its money in billTotalGhs with the USDC columns at
// zero, so cedi revenue was never reported. Now totalRevenueGhs sums the paid
// cedi invoices' billTotalGhs (exact, 2 decimals). No business is a 404, not
// zeros. The stub refuses fields and values the schema lacks.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-invoice-stats';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');

const layer = router.stack.find((l) => l.route && l.route.path === '/invoices/stats' && l.route.methods.get);
const handler = layer.route.stack[layer.route.stack.length - 1].handle;
const call = async (prisma) => {
    let status = 200; let json;
    await handler({ query: {}, user: { id: 1 }, app: { get: () => prisma } }, { status(c) { status = c; return this; }, json(b) { json = b; return this; } });
    return { status, json };
};

const business = { businessProfile: { findFirst: async () => ({ id: 'biz', userId: 1 }) } };

test('paid cedi invoices are totalled in cedis, beside the USDC total', async () => {
    const prisma = schemaCheckedPrisma({
        ...business,
        businessInvoice: {
            count: async ({ where }) => ({ DRAFT: 1, SENT: 2, PAID: 3, VOIDED: 0 }[where.status]),
            aggregate: async ({ where }) => {
                if (where.status === 'SENT') return where.dueDate
                    ? { _count: { _all: 1 }, _sum: { billTotalGhs: new Prisma.Decimal('30') } }
                    : { _count: { _all: 2 }, _sum: { billTotalGhs: new Prisma.Decimal('70.5') } };
                return where.currency === 'GHS'
                    ? { _sum: { billTotalGhs: new Prisma.Decimal('1150.5') } }
                    : { _sum: { billTotalUsdc: new Prisma.Decimal('42.25') } };
            },
        },
    });
    const out = await call(prisma);
    expect(out.status).toBe(200);
    expect(out.json.stats).toEqual({ draft: 1, sent: 2, paid: 3, voided: 0, waiting: { count: 2, ghs: '70.50', late: 1, lateGhs: '30.00' }, totalRevenueUsdc: '42.25', totalRevenueGhs: '1150.50' });
    const ghs = prisma.calls.find((c) => c.method === 'aggregate' && c.args.where.currency === 'GHS' && c.args.where.status === 'PAID');
    expect(ghs.args).toEqual({ where: { businessProfileId: 'biz', status: 'PAID', currency: 'GHS' }, _sum: { billTotalGhs: true } });
});

test('no paid cedi invoice is 0.00', async () => {
    const prisma = schemaCheckedPrisma({ ...business, businessInvoice: { count: async () => 0, aggregate: async () => ({ _count: { _all: 0 }, _sum: { billTotalUsdc: null, billTotalGhs: null } }) } });
    const out = await call(prisma);
    expect(out.json.stats.totalRevenueGhs).toBe('0.00');
    expect(out.json.stats.waiting).toEqual({ count: 0, ghs: '0.00', late: 0, lateGhs: '0.00' });
});

test('no business is a 404, not zeros', async () => {
    const out = await call(schemaCheckedPrisma({ businessProfile: { findFirst: async () => null }, businessEmployee: { findFirst: async () => null } }));
    expect(out.status).toBe(404);
});
