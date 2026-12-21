// =============================================================================
// Business order reads.
//
//  - GET /api/business/orders/:orderId answered 404 for a missing order and
//    403 for a real one the caller may not see, so anyone could tell which
//    order ids exist. Both are now 404 "Order not found.".
//  - Order reads left out the order's lines (BusinessOrderItem), so a cart
//    order showed no items; they are now included.
//  - avgOrderValue divided USDC revenue by every completed order, cedi
//    orders included; it now divides by the completed USDC orders.
// The stub refuses what Prisma refuses (fields checked against the schema).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/webhookEmitter', () => ({ emitWebhookEvent: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({ resolveBusinessContext: jest.fn(async () => null), resolvePermissions: jest.fn(async () => []) }));

const { Prisma } = require('@prisma/client');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const controller = require('../controllers/businessOrderController');
const service = require('../services/businessOrderService');

const ORDER = { id: 'o-1', businessProfileId: 'bp-1', customerId: 40, status: 'PAID', items: [{ id: 'l1', name: 'Jollof', quantity: 2 }] };

const ask = async (userId, found) => {
    const prisma = schemaCheckedPrisma({
        businessOrder: { findUnique: async () => (found ? { ...ORDER } : null) },
        businessProfile: { findUnique: async () => null, findFirst: async () => null },
        businessEmployee: { findFirst: async () => null },
    });
    let status = 200; let body;
    await controller.getOrder({ app: { get: () => prisma }, user: { id: userId }, params: { orderId: 'o-1' } },
        { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
    return { status, body, prisma };
};

describe('GET /api/business/orders/:orderId', () => {
    test('a real order the caller may not see looks exactly like a missing one', async () => {
        const hidden = await ask(99, true);
        const missing = await ask(99, false);
        expect(hidden.status).toBe(404);
        expect(hidden.body).toEqual(missing.body);
        expect(JSON.stringify(hidden.body)).not.toContain('Jollof');
    });

    test('the customer reads their order with its lines', async () => {
        const out = await ask(40, true);
        expect(out.status).toBe(200);
        expect(out.body.order.items).toHaveLength(1);
        const read = out.prisma.calls.find((c) => c.model === 'businessOrder').args;
        expect(read.include.items.select).toEqual({ id: true, productId: true, name: true, unitPrice: true, quantity: true, notes: true, lineTotal: true });
    });
});

describe('order stats', () => {
    test('the USDC average divides USDC revenue by USDC orders only', async () => {
        const completed = [
            { currency: null, amountUsdc: new Prisma.Decimal('10'), amountGhs: null },
            { currency: 'USDC', amountUsdc: new Prisma.Decimal('30'), amountGhs: null },
            { currency: 'GHS', amountUsdc: null, amountGhs: new Prisma.Decimal('500.00') },
            { currency: 'GHS', amountUsdc: null, amountGhs: new Prisma.Decimal('100.00') },
        ];
        const prisma = schemaCheckedPrisma({
            businessOrder: {
                count: async ({ where }) => (where.status === 'COMPLETED' ? 4 : 0),
                aggregate: async () => ({ _sum: { amountUsdc: new Prisma.Decimal('40') } }),
                findMany: async (args) => (args.select ? completed : []),
            },
            businessInvoice: { count: async () => 0, aggregate: async () => ({ _sum: { billTotalUsdc: null } }) },
        }, { $queryRaw: async () => [] });
        const stats = await service.getBusinessStats(prisma, { businessProfileId: 'bp-1' });
        expect(stats.avgOrderValue).toBe(20);
        expect(stats.avgOrderValueByCurrency).toEqual({ GHS: '300.00', USDC: '20.00000000' });
    });
});
