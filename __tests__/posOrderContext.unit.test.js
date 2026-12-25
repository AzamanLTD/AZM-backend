// =============================================================================
// Location, table and product boundaries are enforced INSIDE the settlement
// transaction. The boundary methods are driven directly here, so each rule is
// asserted on its own; the last tests drive a whole sale to show who a sale
// belongs to: a walk-in sale to no one, and a sale that names a customer is
// refused (there is no way yet for the customer to agree to it).
// =============================================================================
const { Prisma } = require('@prisma/client');
const { PosOrderService } = require('../services/businessOS/posOrderService');

describe('PosOrderService location/table/product boundaries', () => {
    function tx(overrides = {}) {
        return {
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
            businessLocation: { findFirst: jest.fn().mockResolvedValue({ id: 'loc-1' }) },
            businessTable: { findFirst: jest.fn().mockResolvedValue({ id: 'table-1' }) },
            businessProduct: {
                findFirst: jest.fn().mockResolvedValue({ id: 'prod-1', name: 'Meal', stockQty: null }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            // The merchant's confirmed, current cedi price for the product.
            businessPrice: {
                findMany: jest.fn().mockResolvedValue([{
                    id: 'price-1', businessProductId: 'prod-1', currency: 'GHS', amountExact: new Prisma.Decimal('20.00'),
                    scope: 'DEFAULT', locationId: null, status: 'ACTIVE', confirmedByType: 'BUSINESS',
                    confirmedAt: new Date('2026-11-01T00:00:00Z'), effectiveFrom: new Date('2026-11-01T00:00:00Z'), effectiveTo: null,
                }]),
            },
            businessTaxPreset: { findMany: jest.fn().mockResolvedValue([]) },
            businessOrderItem: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
            businessLedgerEntry: { create: jest.fn().mockResolvedValue({ id: 'ledger-1' }) },
            user: { findUnique: jest.fn().mockResolvedValue({ id: 42 }) },
            recipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
            inventoryItem: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            ...overrides,
        };
    }

    // A till that may sell: the cedi line columns are installed.
    const openTill = (transaction) => ({
        $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),

        globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
        businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(async (fn) => fn(transaction)),
    });

    test('rejects tableId without locationId', async () => {
        const transaction = tx();
        await expect(new PosOrderService({})._validateOrderContext(transaction, 'biz-1', undefined, 'table-1'))
            .rejects.toThrow('tableId requires locationId.');
        expect(transaction.businessLocation.findFirst).not.toHaveBeenCalled();
        expect(transaction.businessOrder.create).not.toHaveBeenCalled();
    });

    test('requires the requested location to belong to the current business and be active', async () => {
        const transaction = tx({ businessLocation: { findFirst: jest.fn().mockResolvedValue(null) } });
        await expect(new PosOrderService({})._validateOrderContext(transaction, 'biz-1', 'loc-2', undefined))
            .rejects.toThrow('Invalid or inactive business location.');
        expect(transaction.businessLocation.findFirst).toHaveBeenCalledWith({
            where: { id: 'loc-2', businessProfileId: 'biz-1', isActive: true },
            select: { id: true },
        });
        expect(transaction.businessTable.findFirst).not.toHaveBeenCalled();
    });

    test('requires the table to belong to the exact requested location', async () => {
        const transaction = tx({ businessTable: { findFirst: jest.fn().mockResolvedValue(null) } });
        await expect(new PosOrderService({})._validateOrderContext(transaction, 'biz-1', 'loc-1', 'table-2'))
            .rejects.toThrow('Invalid or inactive business table for location.');
        expect(transaction.businessTable.findFirst).toHaveBeenCalledWith({
            where: { id: 'table-2', locationId: 'loc-1', isActive: true },
            select: { id: true },
        });
        expect(transaction.businessOrder.create).not.toHaveBeenCalled();
    });

    test('only accepts globally available or exact-branch products when a location is supplied', async () => {
        const transaction = tx();
        await new PosOrderService({})._priceItems(transaction, 'biz-1', [{ productId: 'prod-1', quantity: 1 }], 'loc-1');
        expect(transaction.businessProduct.findFirst).toHaveBeenCalledWith({
            where: {
                id: 'prod-1',
                businessProfileId: 'biz-1',
                isActive: true,
                isAvailable: true,
                OR: [{ locationId: null }, { locationId: 'loc-1' }],
            },
            // The size and options of a line are priced and counted, so they are read too.
            select: expect.objectContaining({ id: true, name: true, stockQty: true, variants: true, modifierGroups: true, sizeStock: true }),
        });
        // The USDC price is not selected: the till prices in cedis only.
        expect(transaction.businessProduct.findFirst.mock.calls[0][0].select).not.toHaveProperty('priceUsdc');
    });

    test('a product outside the business or the branch refuses the sale before any price is read', async () => {
        const transaction = tx({ businessProduct: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() } });
        await expect(new PosOrderService({})._priceItems(transaction, 'biz-1', [{ productId: 'foreign-1', quantity: 1 }], undefined))
            .rejects.toThrow('Invalid or unavailable global product: foreign-1');
        await expect(new PosOrderService({})._priceItems(transaction, 'biz-1', [{ productId: 'foreign-1', quantity: 1 }], 'loc-1'))
            .rejects.toThrow('Invalid, unavailable, or out-of-location product: foreign-1');
        expect(transaction.businessPrice.findMany).not.toHaveBeenCalled();
    });

    test('customerId shape is validated before any economic step runs', async () => {
        const transaction = tx();
        const prisma = openTill(transaction);

        // A malformed id is a request problem (400), decided before anything else.
        await expect(new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 1, items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, customerId: '4.5', idempotencyKey: 'ctx-5',
        })).rejects.toThrow('Invalid customerId.');
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(transaction.businessOrder.create).not.toHaveBeenCalled();
    });

    test('a named customer refuses the sale, existing or not, before anything is opened or written', async () => {
        // The customer existed and the sale went on their account: a cashier
        // could put a purchase into anyone's order history, or onto a review.
        for (const customerId of ['42', 999]) {
            const transaction = tx({
                businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'order-1' }) },
            });
            const prisma = openTill(transaction);
            // eslint-disable-next-line no-await-in-loop
            await expect(new PosOrderService(prisma).createOrder({
                businessProfileId: 'biz-1', actorId: 1, items: [{ productId: 'prod-1', quantity: 1 }],
                paymentMethod: 'CASH', cashGiven: 25, customerId, idempotencyKey: `ctx-named-${customerId}`,
            })).rejects.toMatchObject({ code: 'POS_VALIDATION_ERROR', statusCode: 400 });
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(transaction.user.findUnique).not.toHaveBeenCalled();
            expect(transaction.businessOrder.create).not.toHaveBeenCalled();
            expect(transaction.businessLedgerEntry.create).not.toHaveBeenCalled();
        }
    });

    test('a walk-in sale is recorded against no one, not the cashier who rang it up', async () => {
        const walkIn = tx({
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'order-2' }) },
        });
        await new PosOrderService(openTill(walkIn)).createOrder({
            businessProfileId: 'biz-1', actorId: 1, items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, idempotencyKey: 'ctx-walk-in',
        });
        expect(walkIn.user.findUnique).not.toHaveBeenCalled();
        expect(walkIn.businessOrder.create.mock.calls[0][0].data.customerId).toBeNull();
    });
});
