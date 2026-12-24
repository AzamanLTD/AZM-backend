const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const { PosOrderService } = require('../services/businessOS/posOrderService');

// Mirrors buildIdempotencyFingerprint in posOrderService — r39/P0: money
// fields join the fingerprint as their EXACT 8dp decimal string forms, so a
// key can never be replayed against a value that differs beyond float64
// precision. The cedi contract did not change it: the request carries no
// currency, and a sale committed before the contract must still replay under
// the fingerprint it was stored with.
function fingerprint(intent) {
    const canonical = {
        businessProfileId: String(intent.businessProfileId),
        actorId: Number(intent.actorId),
        items: [...intent.items]
            .map(({ productId, quantity }) => ({ productId: String(productId), quantity: Number(quantity) }))
            .sort((a, b) => a.productId.localeCompare(b.productId) || a.quantity - b.quantity),
        paymentMethod: String(intent.paymentMethod || 'CASH').toUpperCase(),
        cash: new Prisma.Decimal(intent.cashGiven || 0).toFixed(8),
        requestedAzm: new Prisma.Decimal(intent.azmAmount || 0).toFixed(8),
        source: intent.source ?? null,
        locationId: intent.locationId ?? null,
        tableId: intent.tableId ?? null,
        customerId: intent.customerId ?? null,
        tipAmount: new Prisma.Decimal(intent.tipAmount || 0).toFixed(8), // r32/I: tips join the fingerprint
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const decimal = (v) => new Prisma.Decimal(v);

const ghsPrice = (businessProductId, amount) => ({
    id: `price-${businessProductId}`, businessProductId, currency: 'GHS', amountExact: decimal(amount),
    scope: 'DEFAULT', locationId: null, status: 'ACTIVE', confirmedByType: 'BUSINESS',
    confirmedAt: new Date('2026-11-01T00:00:00Z'), effectiveFrom: new Date('2026-11-01T00:00:00Z'), effectiveTo: null,
});

const baseTx = () => ({
    businessOrder: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'order-new' }),
    },
    businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'ledger-1' }) },
    businessTaxPreset: { findMany: jest.fn().mockResolvedValue([]) },
    businessProduct: { findFirst: jest.fn().mockResolvedValue({ id: 'prod-1', name: 'Meal', stockQty: null }), updateMany: jest.fn() },
    businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('prod-1', '20.00')]) },
    businessOrderItem: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    recipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
    inventoryItem: { updateMany: jest.fn() },
    user: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ id: 7, azmBalance: 10 }) },
    azmSpendLog: { create: jest.fn() },
    businessLocation: { findFirst: jest.fn() },
    businessTable: { findFirst: jest.fn() },
});

describe('PosOrderService idempotency intent binding', () => {
    test('rejects reuse of a POS key for a different request intent', async () => {
        const existing = { id: 'order-1', businessProfileId: 'biz-1', currency: 'GHS', amountGhs: decimal('20.50'), amountUsdc: null, cashChange: decimal('4.50') };
        const prisma = {
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(existing) },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue({ metadata: { posIdempotencyFingerprint: 'stored-fingerprint' } }) },
            businessProduct: { findFirst: jest.fn() },
            $transaction: jest.fn(),
        };

        await expect(new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 2 }],
            paymentMethod: 'CASH', cashGiven: 50, idempotencyKey: 'same-key',
        })).rejects.toThrow('Idempotency key already used for a different POS request.');
        expect(prisma.$transaction).not.toHaveBeenCalled();
        // The key is looked up within this business only, among its till
        // sales. It was looked up across every business, so another business's
        // sale under the same key refused this one for good; and a storefront
        // order carrying the same key is not a till sale to replay.
        expect(prisma.businessOrder.findFirst).toHaveBeenCalledWith({
            where: { businessProfileId: 'biz-1', idempotencyKey: 'same-key', orderRef: { startsWith: 'POS-' } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        // The fingerprint is read from the sale's own ledger row, never from a
        // reversal of it (which shares the source but carries no fingerprint).
        expect(prisma.businessLedgerEntry.findFirst).toHaveBeenCalledWith({
            where: { sourceType: 'POS_SALE', sourceId: 'order-1', reversalOfId: null },
            select: { metadata: true },
        });
    });

    test('a committed cedi sale replays its own cedi figures, even after the catalog changes', async () => {
        const intent = {
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 2 }],
            paymentMethod: 'CASH', cashGiven: 50, idempotencyKey: 'same-key',
        };
        const existing = {
            id: 'order-1', businessProfileId: 'biz-1', currency: 'GHS',
            amountGhs: decimal('41.00'), amountUsdc: null, cashReceived: decimal('50'), cashChange: decimal('9'),
        };
        const prisma = {
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(existing) },
            businessLedgerEntry: {
                findFirst: jest.fn().mockResolvedValue({
                    metadata: {
                        posIdempotencyFingerprint: fingerprint(intent), currency: 'GHS', subtotal: '40.00', tax: '1.00',
                        taxLines: [
                            { name: 'NHIL', type: 'PERCENTAGE', value: '2.5', currency: null, computedAmount: '0.50000000' },
                            { name: 'Levy', type: 'FLAT', value: '0.5', currency: null, currencyAssumed: true, computedAmount: '0.50000000' },
                        ],
                        taxLinesNotApplied: [{ name: 'Dollar fee', type: 'FLAT', value: '1', currency: 'USDC', reason: 'FLAT_TAX_OTHER_CURRENCY' }],
                    },
                }),
            },
            businessOrderItem: {
                findMany: jest.fn().mockResolvedValue([
                    { id: 'line-1', productId: 'prod-1', name: 'Meal', quantity: 2, unitPrice: null, lineTotal: null, unitPriceGhs: decimal('20.00'), lineTotalGhs: decimal('40.00') },
                ]),
            },
            businessProduct: { findFirst: jest.fn() },
            businessPrice: { findMany: jest.fn() },
            $transaction: jest.fn(),
        };

        const result = await new PosOrderService(prisma).createOrder(intent);

        // The replay used to report `amountUsdc || 0`, which is 0 for a cedi
        // sale. It now answers in the order's own currency, as exact strings.
        expect(result).toEqual({
            order: existing,
            duplicate: true,
            currency: 'GHS',
            computedSubtotal: '40.00',
            computedTax: '1.00',
            computedGrand: '41.00',
            change: '9.00',
            // The tax lines the sale was recorded with, the one not applied included.
            taxLines: [
                { name: 'NHIL', type: 'PERCENTAGE', value: '2.5', currency: null, applied: true, amount: '0.50' },
                { name: 'Levy', type: 'FLAT', value: '0.5', currency: null, currencyAssumed: true, applied: true, amount: '0.50' },
                {
                    name: 'Dollar fee', type: 'FLAT', value: '1', currency: 'USDC', applied: false, amount: null,
                    reason: 'FLAT_TAX_OTHER_CURRENCY', message: expect.stringContaining('in USDC'),
                },
            ],
            lines: [{ productId: 'prod-1', name: 'Meal', quantity: 2, unitPrice: '20.00', lineTotal: '40.00' }],
        });
        // Nothing was repriced and nothing was written.
        expect(prisma.businessProduct.findFirst).not.toHaveBeenCalled();
        expect(prisma.businessPrice.findMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('a sale committed in USDC before the cedi contract still replays, labelled USDC', async () => {
        const intent = {
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 2 }],
            paymentMethod: 'CASH', cashGiven: 50, idempotencyKey: 'legacy-key',
        };
        // No currency column value: a legacy row, USDC by history.
        const existing = { id: 'order-0', businessProfileId: 'biz-1', amountUsdc: 41, cashChange: 9 };
        const prisma = {
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(existing) },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue({ metadata: { posIdempotencyFingerprint: fingerprint(intent) } }) },
            businessProduct: { findFirst: jest.fn() },
            $transaction: jest.fn(),
        };

        const result = await new PosOrderService(prisma).createOrder(intent);

        expect(result.duplicate).toBe(true);
        // Never relabelled as cedis: the currency says what the numbers are.
        expect(result.currency).toBe('USDC');
        expect(result.computedGrand).toBe('41.00000000');
        expect(result.change).toBe('9.00000000');
        expect(result.computedSubtotal).toBeNull();
        expect(result.computedTax).toBeNull();
        // It recorded no tax lines, and none are invented for it.
        expect(result.taxLines).toBeNull();
        expect(prisma.businessProduct.findFirst).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('a committed order replays even for a payment method that can no longer start a sale', async () => {
        const intent = {
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'AZM', azmAmount: 20, idempotencyKey: 'old-azm-key',
        };
        const existing = { id: 'order-azm', businessProfileId: 'biz-1', amountUsdc: 20, cashChange: null };
        const prisma = {
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(existing) },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue({ metadata: { posIdempotencyFingerprint: fingerprint(intent) } }) },
            $transaction: jest.fn(),
        };
        const result = await new PosOrderService(prisma).createOrder(intent);
        expect(result.duplicate).toBe(true);
        expect(result.order.id).toBe('order-azm');
        expect(result.change).toBe('0.00000000');
    });

    test('a NEW intent settles once, and its fingerprint is stored with the ledger row', async () => {
        const tx = baseTx();
        const prisma = {
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),

            globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue(null) },
            $transaction: jest.fn(async (fn) => fn(tx)),
        };
        const intent = {
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, idempotencyKey: 'new-key',
        };

        const result = await new PosOrderService(prisma).createOrder(intent);

        expect(result.duplicate).toBe(false);
        expect(result.computedGrand).toBe('20.00');
        expect(result.change).toBe('5.00');
        // The key was looked up before the transaction and again inside it, so
        // a contender that commits in between is replayed, not duplicated.
        expect(prisma.businessOrder.findFirst).toHaveBeenCalledTimes(1);
        expect(tx.businessOrder.findFirst).toHaveBeenCalledTimes(1);
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.businessOrder.create.mock.calls[0][0].data.idempotencyKey).toBe('new-key');
        expect(tx.businessLedgerEntry.create.mock.calls[0][0].data.metadata.posIdempotencyFingerprint).toBe(fingerprint(intent));
    });

    test('a contender that commits first is replayed from inside the transaction, with nothing written twice', async () => {
        const committed = { id: 'order-won', businessProfileId: 'biz-1', currency: 'GHS', amountGhs: decimal('20.00'), amountUsdc: null, cashChange: decimal('5.00') };
        const tx = baseTx();
        // Not there on the fast path; there by the time the transaction looks.
        tx.businessOrder.findFirst = jest.fn().mockResolvedValue(committed);
        const prisma = {
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),

            globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue({ metadata: { subtotal: '20.00', tax: '0.00' } }) },
            businessOrderItem: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn(async (fn) => fn(tx)),
        };

        const result = await new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, idempotencyKey: 'raced-key',
        });

        expect(result.duplicate).toBe(true);
        expect(result.order.id).toBe('order-won');
        expect(result.computedGrand).toBe('20.00');
        expect(tx.businessOrder.create).not.toHaveBeenCalled();
        expect(tx.businessOrderItem.createMany).not.toHaveBeenCalled();
        expect(tx.businessLedgerEntry.create).not.toHaveBeenCalled();
        expect(tx.businessProduct.updateMany).not.toHaveBeenCalled();
    });

    test('a unique-key collision at commit converges on the winner instead of failing', async () => {
        const committed = { id: 'order-won', businessProfileId: 'biz-1', currency: 'GHS', amountGhs: decimal('20.00'), amountUsdc: null, cashChange: decimal('5.00') };
        const collision = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        const prisma = {
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),

            globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
            businessOrder: {
                findUnique: jest.fn().mockResolvedValue(null),
                findFirst: jest.fn()
                    .mockResolvedValueOnce(null)        // fast path: nothing yet
                    .mockResolvedValue(committed),      // after the collision: the winner
            },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue(null) },
            businessOrderItem: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn().mockRejectedValue(collision),
        };

        const result = await new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, idempotencyKey: 'collided-key',
        });
        expect(result.duplicate).toBe(true);
        expect(result.order.id).toBe('order-won');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    test('a serialization conflict is retried; any other database failure is not swallowed', async () => {
        const tx = baseTx();
        const conflict = Object.assign(new Error('could not serialize access'), { code: 'P2034' });
        const retried = {
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),

            globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            $transaction: jest.fn()
                .mockRejectedValueOnce(conflict)
                .mockImplementation(async (fn) => fn(tx)),
        };
        const ok = await new PosOrderService(retried).createOrder({
            businessProfileId: 'biz-1', actorId: 7, items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, idempotencyKey: 'retried-key',
        });
        expect(ok.duplicate).toBe(false);
        expect(retried.$transaction).toHaveBeenCalledTimes(2);

        const outage = Object.assign(new Error('connection reset'), { code: 'P1001' });
        const broken = {
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),

            globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            $transaction: jest.fn().mockRejectedValue(outage),
        };
        await expect(new PosOrderService(broken).createOrder({
            businessProfileId: 'biz-1', actorId: 7, items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: 25, idempotencyKey: 'outage-key',
        })).rejects.toBe(outage);
        expect(broken.$transaction).toHaveBeenCalledTimes(1);
    });

    test('the fingerprint still binds a committed order: a different tip is refused', async () => {
        const intent = {
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 2 }],
            paymentMethod: 'CASH', cashGiven: 50, idempotencyKey: 'same-key', tipAmount: 2,
        };
        const existing = { id: 'order-1', businessProfileId: 'biz-1', amountUsdc: 41, cashChange: 7 };
        const prisma = {
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(existing) },
            businessLedgerEntry: { findFirst: jest.fn().mockResolvedValue({ metadata: { posIdempotencyFingerprint: fingerprint(intent) } }) },
            $transaction: jest.fn(),
        };

        // Same key, different tip: the stored fingerprint no longer matches.
        await expect(new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 2 }],
            paymentMethod: 'CASH', cashGiven: 50, idempotencyKey: 'same-key', tipAmount: 3,
        })).rejects.toThrow('Idempotency key already used for a different POS request.');
    });
});
