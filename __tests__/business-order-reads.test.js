// =============================================================================
// Business order reads.
//
//  - GET /api/business/orders/:orderId answered 404 for a missing order and
//    403 for a real one the caller may not see, so anyone could tell which
//    order ids exist. Both are now 404 "Order not found.".
//  - Order reads left out the order's lines (BusinessOrderItem), so a cart
//    order showed no items; they are now included.
//  - avgOrderValue divided USDC revenue by every completed order, cedi
//    orders included; it now divides by the completed USDC orders, and is
//    null when there is no USDC order to average.
//  - A cedi order's lines carry their money in unitPriceGhs / lineTotalGhs,
//    which order reads left out: they are read now, beside the USDC pair.
//  - A walk-in till sale has no customer (customerId NULL): business lists
//    show it with customer null, and a customer's own history is queried by
//    their id only, so it never holds a walk-in sale.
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
        expect(read.include.items.select).toEqual({
            id: true, productId: true, name: true, unitPrice: true, quantity: true, notes: true, lineTotal: true,
            unitPriceGhs: true, lineTotalGhs: true,
        });
    });

    test('an old till sale recorded against the cashier is not theirs to read as its customer', async () => {
        const prisma = schemaCheckedPrisma({
            businessOrder: { findUnique: async () => ({ ...ORDER, orderRef: 'POS-MGK3X1-AB12C', customerId: 7 }) },
            businessProfile: { findUnique: async () => null, findFirst: async () => null },
            businessEmployee: { findFirst: async () => null },
        });
        let status = 200;
        await controller.getOrder({ app: { get: () => prisma }, user: { id: 7 }, params: { orderId: 'o-1' } },
            { status(c) { status = c; return this; }, json() { return this; } });
        expect(status).toBe(404);
    });

    test('a walk-in sale is no one\'s: not even the cashier who rang it up can read it as its customer', async () => {
        const prisma = schemaCheckedPrisma({
            businessOrder: { findUnique: async () => ({ ...ORDER, customerId: null, customer: null }) },
            businessProfile: { findUnique: async () => null, findFirst: async () => null },
            businessEmployee: { findFirst: async () => null },
        });
        let status = 200;
        await controller.getOrder({ app: { get: () => prisma }, user: { id: 7 }, params: { orderId: 'o-1' } },
            { status(c) { status = c; return this; }, json() { return this; } });
        expect(status).toBe(404);
    });
});

describe("the order's escrow, in its own currency", () => {
    // A cedi escrow keeps its money and Azaman's fee in amountGhs / feeGhs
    // with the USDC pair NULL; the order read left those out, so the portal
    // could not show the fee on a cedi sale.
    const read = async (escrow) => {
        const prisma = schemaCheckedPrisma({
            businessOrder: { findUnique: async () => ({ ...ORDER, escrow }) },
            businessProfile: { findUnique: async () => null, findFirst: async () => null },
            businessEmployee: { findFirst: async () => null },
        });
        let body;
        await controller.getOrder({ app: { get: () => prisma }, user: { id: 40 }, params: { orderId: 'o-1' } },
            { status() { return this; }, json(b) { body = b; return this; } });
        return { body: JSON.parse(JSON.stringify(body)), prisma };
    };

    test("the read asks for the escrow's currency and cedi amount and fee", async () => {
        const { prisma } = await read(null);
        const args = prisma.calls.find((c) => c.model === 'businessOrder').args;
        expect(args.include.escrow.select).toEqual(expect.objectContaining({
            currency: true, amountGhs: true, feeGhs: true, amountUsdc: true, feeUsdc: true,
        }));
    });

    test('a cedi escrow answers with its cedi amount and fee, and no USDC', async () => {
        const { body } = await read({
            id: 'e-1', status: 'FUNDED', currency: 'GHS',
            amountGhs: new Prisma.Decimal('130.00'), feeGhs: new Prisma.Decimal('3.25'),
            amountUsdc: null, feeUsdc: null,
        });
        expect(body.order.escrow).toEqual(expect.objectContaining({
            currency: 'GHS', amountGhs: '130', feeGhs: '3.25', amountUsdc: null, feeUsdc: null,
        }));
    });

    test('a USDC escrow answers null for the cedi fields, never 0', async () => {
        const { body } = await read({
            id: 'e-2', status: 'FUNDED', currency: null,
            amountGhs: null, feeGhs: null,
            amountUsdc: new Prisma.Decimal('10'), feeUsdc: new Prisma.Decimal('0.25'),
        });
        expect(body.order.escrow.amountGhs).toBeNull();
        expect(body.order.escrow.feeGhs).toBeNull();
        expect(body.order.escrow.currency).toBeNull();
    });
});

describe('walk-in sales in order lists', () => {
    const WALK_IN = {
        id: 'o-walk', businessProfileId: 'bp-1', customerId: null, customer: null, status: 'COMPLETED',
        currency: 'GHS', amountGhs: new Prisma.Decimal('24.70'), amountUsdc: null, createdAt: new Date(),
        items: [{ id: 'l1', name: 'Waakye', quantity: 2, unitPrice: null, lineTotal: null, unitPriceGhs: new Prisma.Decimal('12.35'), lineTotalGhs: new Prisma.Decimal('24.70') }],
    };

    test('the business list shows a walk-in sale with no customer, and no invented name', async () => {
        const prisma = schemaCheckedPrisma({ businessOrder: { findMany: async () => [WALK_IN], count: async () => 1 } });
        const out = await service.listOrdersForBusiness(prisma, { businessProfileId: 'bp-1' });
        expect(out.orders).toHaveLength(1);
        expect(out.orders[0].customer).toBeNull();
        expect(out.orders[0].customerId).toBeNull();
        expect(out.orders[0].items[0].lineTotalGhs.toFixed(2)).toBe('24.70');
    });

    test('a customer\'s history is asked for by their own id, never with a till sale in it', async () => {
        const prisma = schemaCheckedPrisma({ businessOrder: { findMany: async () => [] } });
        await service.listOrdersForCustomer(prisma, { customerId: 40 });
        const read = prisma.calls.find((c) => c.model === 'businessOrder' && c.method === 'findMany').args;
        // A walk-in sale carries no id; an old till sale carries the CASHIER's,
        // and is left out by its 'POS-' reference.
        expect(read.where).toEqual({ customerId: 40, orderRef: { not: { startsWith: 'POS-' } } });

        // A missing id is refused: it must never become "no filter" (every order).
        for (const customerId of [undefined, null, 0, '40']) {
            // eslint-disable-next-line no-await-in-loop
            await expect(service.listOrdersForCustomer(prisma, { customerId })).rejects.toThrow('customerId is required.');
        }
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

    test('with cedi orders only, there is no USDC average to state: null, not 0', async () => {
        const completed = [{ currency: 'GHS', amountUsdc: null, amountGhs: new Prisma.Decimal('24.70') }];
        const prisma = schemaCheckedPrisma({
            businessOrder: {
                count: async ({ where }) => (where.status === 'COMPLETED' ? 1 : 0),
                aggregate: async () => ({ _sum: { amountUsdc: null } }),
                findMany: async (args) => (args.select ? completed : []),
            },
            businessInvoice: { count: async () => 0, aggregate: async () => ({ _sum: { billTotalUsdc: null } }) },
        }, { $queryRaw: async () => [] });
        const stats = await service.getBusinessStats(prisma, { businessProfileId: 'bp-1' });
        expect(stats.avgOrderValue).toBeNull();
        expect(stats.avgOrderValueByCurrency).toEqual({ GHS: '24.70', USDC: null });
        expect(stats.headline).toEqual({ currency: 'GHS', amount: '24.70' });
    });
});
