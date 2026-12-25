// =============================================================================
// The till's settlement internals, driven directly:
//   • _priceItems      — catalog scoping and cedi pricing from the merchant's
//                        confirmed price (never the product's USDC price)
//   • _computeTax      — the business tax authority
//   • _consumeInventory— tracked stock and recipe ingredients
// and the two request-level rules that decide whether a sale may start at all:
// the settlement gate (contract + installed schema) and the things a cedi cash
// sale cannot carry (a tip, a variant or add-on, sub-pesewa cash).
//
// These run against a stubbed transaction, so they prove what the service ASKS
// for and what it does with the answer. That the database accepts the rows is
// proved on real PostgreSQL in pos-ghs-cash-sale.pg.test.js.
// =============================================================================
const { Prisma } = require('@prisma/client');
const {
    PosOrderService,
    POS_SETTLEMENT_CONTRACT,
    POS_SETTLEMENT_METHODS,
    POS_SETTLEMENT_REFUSAL_CODE,
} = require('../services/businessOS/posOrderService');

const decimal = (v) => new Prisma.Decimal(v);

/** A confirmed, current, eligible cedi price row, as the resolver expects it. */
const ghsPrice = (businessProductId, amount) => ({
    id: `price-${businessProductId}`,
    businessProductId,
    currency: 'GHS',
    amountExact: decimal(amount),
    scope: 'DEFAULT',
    locationId: null,
    status: 'ACTIVE',
    confirmedByType: 'BUSINESS',
    confirmedAt: new Date('2026-11-01T00:00:00Z'),
    effectiveFrom: new Date('2026-11-01T00:00:00Z'),
    effectiveTo: null,
});

/** The installed-schema answer: both cedi line columns, both USDC ones nullable. */
const schemaInstalled = () => jest.fn().mockResolvedValue([{ n: 4 }]);

function baseTx(overrides = {}) {
    return {
        businessProduct: {
            findFirst: jest.fn().mockResolvedValue({ id: 'prod-1', name: 'Meal', stockQty: null }),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('prod-1', '20.00')]) },
        businessTaxPreset: { findMany: jest.fn().mockResolvedValue([]) },
        recipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
        inventoryItem: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
        businessLedgerEntry: { create: jest.fn() },
        businessOrderItem: { createMany: jest.fn() },
        ...overrides,
    };
}

describe('PosOrderService — the settlement contract', () => {
    test('the contract is open for cedis, in code, and cannot be changed at runtime', () => {
        expect(POS_SETTLEMENT_CONTRACT).toEqual({ enabled: true, orderCurrency: 'GHS' });
        expect(Object.isFrozen(POS_SETTLEMENT_CONTRACT)).toBe(true);
        expect(POS_SETTLEMENT_METHODS).toEqual(['CASH']);
        expect(Object.isFrozen(POS_SETTLEMENT_METHODS)).toBe(true);
    });

    test('getSettlement offers cedis and cash once the cedi line columns exist', async () => {
        const prisma = { $queryRawUnsafe: schemaInstalled(), globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) }, };
        await expect(new PosOrderService(prisma).getSettlement())
            .resolves.toEqual({ available: true, currency: 'GHS', methods: ['CASH'] });
    });

    test('without the cedi line columns the till is unavailable and a sale is refused before any write', async () => {
        // A fresh copy of the module: the positive schema answer is remembered
        // per process, and this test needs a process that has not seen one.
        let isolated;
        jest.isolateModules(() => { isolated = require('../services/businessOS/posOrderService'); });
        const tx = baseTx();
        const prisma = {
            // Columns added but the USDC line columns still NOT NULL: 2, not 4.
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 2 }]),
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            $transaction: jest.fn(async (fn) => fn(tx)),
        };
        const service = new isolated.PosOrderService(prisma);

        await expect(service.getSettlement()).resolves.toEqual({ available: false, currency: null, methods: [] });
        await expect(service.createOrder({
            businessProfileId: 'biz-1', actorId: 7,
            items: [{ productId: 'prod-1', quantity: 2 }],
            paymentMethod: 'CASH', cashGiven: '100.00', idempotencyKey: 'no-schema-1',
        })).rejects.toMatchObject({ code: POS_SETTLEMENT_REFUSAL_CODE, statusCode: 422 });

        // Nothing economic was touched, and no transaction was even opened.
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.businessProduct.findFirst).not.toHaveBeenCalled();
        expect(tx.businessProduct.updateMany).not.toHaveBeenCalled();
        expect(tx.businessOrder.create).not.toHaveBeenCalled();
        expect(tx.businessOrderItem.createMany).not.toHaveBeenCalled();
        expect(tx.businessLedgerEntry.create).not.toHaveBeenCalled();
    });

    describe("the owner's switch (GlobalSettings.posCashTillEnabled)", () => {
        const sale = { businessProfileId: 'biz-1', actorId: 7, items: [{ productId: 'prod-1', quantity: 1 }], paymentMethod: 'CASH', cashGiven: '50.00' };
        const tillWith = (findUnique) => {
            const tx = baseTx();
            return {
                tx,
                prisma: {
                    $queryRawUnsafe: schemaInstalled(),
                    globalSettings: { findUnique },
                    businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
                    $transaction: jest.fn(async (fn) => fn(tx)),
                },
            };
        };

        test.each([
            ['the switch is off (the default)', jest.fn().mockResolvedValue({ posCashTillEnabled: false })],
            ['there is no settings row', jest.fn().mockResolvedValue(null)],
            ['the column is not installed yet', jest.fn().mockRejectedValue(new Error('The column `GlobalSettings.posCashTillEnabled` does not exist'))],
        ])('the till is closed when %s, and a sale is refused before any write', async (_, findUnique) => {
            const { prisma, tx } = tillWith(findUnique);
            const service = new PosOrderService(prisma);
            await expect(service.getSettlement()).resolves.toEqual({ available: false, currency: null, methods: [] });
            await expect(service.createOrder(sale)).rejects.toMatchObject({ code: POS_SETTLEMENT_REFUSAL_CODE });
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(tx.businessOrder.create).not.toHaveBeenCalled();
            expect(tx.businessLedgerEntry.create).not.toHaveBeenCalled();
        });

        test('it is read on every sale, so the till closes while the service runs', async () => {
            const findUnique = jest.fn()
                .mockResolvedValueOnce({ posCashTillEnabled: true })
                .mockResolvedValueOnce({ posCashTillEnabled: false });
            const service = new PosOrderService(tillWith(findUnique).prisma);
            await expect(service.getSettlement()).resolves.toMatchObject({ available: true });
            await expect(service.getSettlement()).resolves.toMatchObject({ available: false });
            expect(findUnique).toHaveBeenCalledWith({ where: { id: 1 }, select: { posCashTillEnabled: true } });
        });
    });

    test('a client that cannot be asked about the schema is treated as not installed', async () => {
        let isolated;
        jest.isolateModules(() => { isolated = require('../services/businessOS/posOrderService'); });
        await expect(new isolated.PosOrderService({}).getSettlement())
            .resolves.toEqual({ available: false, currency: null, methods: [] });
    });
});

describe('PosOrderService — what a cedi cash sale cannot carry', () => {
    const openTill = (tx) => ({
        $queryRawUnsafe: schemaInstalled(),

        globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
        businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(async (fn) => fn(tx)),
    });
    const sale = (extra = {}) => ({
        businessProfileId: 'biz-1', actorId: 7,
        items: [{ productId: 'prod-1', quantity: 1 }],
        paymentMethod: 'CASH', cashGiven: '50.00', idempotencyKey: 'carry-1',
        ...extra,
    });

    test('a tip is refused, not folded into the sale total', async () => {
        const tx = baseTx();
        const prisma = openTill(tx);
        await expect(new PosOrderService(prisma).createOrder(sale({ tipAmount: '2.00' })))
            .rejects.toMatchObject({ code: 'POS_TIP_UNSUPPORTED', statusCode: 422 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test.each([
        // A choice named by its group is priced (eat-kitchen-tickets.pg.test.js);
        // these say no group, so nobody can price them.
        ['variants without a group', { variants: ['Large'] }],
        ['a variant', { variant: 'Large' }],
        ['a selection without a group', { selection: 'Large' }],
        ['modifiers', { modifiers: ['Extra Sauce'] }],
        ['options', { options: [{ name: 'Extra Sauce' }] }],
    ])('a line that selects %s is refused and names the product', async (_label, option) => {
        const tx = baseTx();
        const prisma = openTill(tx);
        await expect(new PosOrderService(prisma).createOrder(sale({ items: [{ productId: 'prod-1', quantity: 1, ...option }] })))
            .rejects.toMatchObject({
                code: 'GHS_OPTION_PRICE_UNAVAILABLE',
                statusCode: 422,
                details: { currency: 'GHS', productIds: ['prod-1'] },
            });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    // `variants` is how a line names its size now, as in the basket. One the product
    // does not have is still refused, before anything is written.
    test('a size the product does not have is refused', async () => {
        const tx = baseTx();
        await expect(new PosOrderService(openTill(tx)).createOrder(sale({ items: [{ productId: 'prod-1', quantity: 1, variants: { Size: 'Large' } }] })))
            .rejects.toMatchObject({ code: 'INVALID_PRODUCT_OPTIONS', statusCode: 400, details: { productId: 'prod-1' } });
        expect(tx.businessOrder.create).not.toHaveBeenCalled();
    });

    test('an empty option field is not a selection', async () => {
        const tx = baseTx({
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'order-1' }) },
        });
        const prisma = openTill(tx);
        const result = await new PosOrderService(prisma).createOrder(sale({
            items: [{ productId: 'prod-1', quantity: 1, variants: {}, modifiers: [], selection: null }],
        }));
        expect(result.computedGrand).toBe('20.00');
    });

    test('cash with more than two decimals is refused: there is no sub-pesewa coin', async () => {
        const tx = baseTx();
        const prisma = openTill(tx);
        await expect(new PosOrderService(prisma).createOrder(sale({ cashGiven: '50.005' })))
            .rejects.toMatchObject({ code: 'POS_VALIDATION_ERROR', statusCode: 400 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});

describe('PosOrderService — a cedi sale, as written', () => {
    test('order, lines and ledger row are written in cedis inside one transaction, with exact strings out', async () => {
        const tx = baseTx({
            businessProduct: {
                findFirst: jest.fn()
                    .mockResolvedValueOnce({ id: 'prod-1', name: 'Kelewele', stockQty: 10 })
                    .mockResolvedValueOnce({ id: 'prod-2', name: 'Waakye', stockQty: null }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('prod-1', '0.10'), ghsPrice('prod-2', '12.35')]) },
            businessTaxPreset: { findMany: jest.fn().mockResolvedValue([{ id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 15, currency: null }]) },
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'order-1' }) },
        });
        const prisma = {
            $queryRawUnsafe: schemaInstalled(),

            globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
            businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            $transaction: jest.fn(async (fn) => fn(tx)),
        };

        const result = await new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 7,
            // 3 x 0.10 is the classic float trap: 0.30000000000000004.
            items: [{ productId: 'prod-1', quantity: 3 }, { productId: 'prod-2', qty: 1 }],
            paymentMethod: 'CASH', cashGiven: 20, idempotencyKey: 'sale-1', source: 'POS',
        });

        // 0.30 + 12.35 = 12.65; 15% = 1.8975 -> 1.90 (HALF_UP); total 14.55; change 5.45.
        expect(result).toEqual({
            order: { id: 'order-1' },
            duplicate: false,
            currency: 'GHS',
            computedSubtotal: '12.65',
            computedTax: '1.90',
            computedGrand: '14.55',
            change: '5.45',
            taxLines: [{ name: 'VAT', type: 'PERCENTAGE', value: '15', currency: null, applied: true, amount: '1.90' }],
            lines: [
                { productId: 'prod-1', name: 'Kelewele', quantity: 3, unitPrice: '0.10', lineTotal: '0.30' },
                { productId: 'prod-2', name: 'Waakye', quantity: 1, unitPrice: '12.35', lineTotal: '12.35' },
            ],
        });
        expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });

        // The order: cedis in the cedi column, no USDC amount at all, and no
        // customer: a walk-in sale belongs to no one, not to the cashier (7).
        const order = tx.businessOrder.create.mock.calls[0][0].data;
        expect(order.customerId).toBeNull();
        expect(order).toMatchObject({
            businessProfileId: 'biz-1', status: 'COMPLETED',
            title: 'POS Sale (CASH)', currency: 'GHS', amountUsdc: null,
            paymentMethod: 'CASH', idempotencyKey: 'sale-1',
        });
        expect(order.amountGhs.toFixed(2)).toBe('14.55');
        expect(order.cashReceived.toFixed(2)).toBe('20.00');
        expect(order.cashChange.toFixed(2)).toBe('5.45');

        // The lines: cedi columns filled, USDC columns explicitly empty.
        const lines = tx.businessOrderItem.createMany.mock.calls[0][0].data;
        expect(lines.map((l) => ({ ...l, unitPriceGhs: l.unitPriceGhs.toFixed(2), lineTotalGhs: l.lineTotalGhs.toFixed(2) }))).toEqual([
            { orderId: 'order-1', productId: 'prod-1', name: 'Kelewele', quantity: 3, unitPrice: null, lineTotal: null, unitPriceGhs: '0.10', lineTotalGhs: '0.30' },
            { orderId: 'order-1', productId: 'prod-2', name: 'Waakye', quantity: 1, unitPrice: null, lineTotal: null, unitPriceGhs: '12.35', lineTotalGhs: '12.35' },
        ]);

        // The ledger row: native cedi income, no USDC amount, the whole total.
        const entry = tx.businessLedgerEntry.create.mock.calls[0][0].data;
        expect(entry).toMatchObject({
            businessProfileId: 'biz-1', type: 'INCOME', category: 'SALES',
            currency: 'GHS', amount: null, sourceType: 'POS_SALE', sourceId: 'order-1',
        });
        expect(entry.amountGhs.toFixed(2)).toBe('14.55');
        expect(entry.metadata).toMatchObject({
            paymentMethod: 'CASH', currency: 'GHS', source: 'POS',
            subtotal: '12.65', tax: '1.90', cashReceived: '20.00', cashChange: '5.45', items: 2,
        });
        // The line as charged, to the pesewa; nothing was left unapplied.
        expect(entry.metadata.taxLines).toEqual([{ name: 'VAT', type: 'PERCENTAGE', value: '15', currency: null, computedAmount: '1.90000000' }]);
        expect(entry.metadata.taxLinesNotApplied).toBeUndefined();
        expect(entry.metadata.posIdempotencyFingerprint).toMatch(/^[0-9a-f]{64}$/);

        // Tracked stock went down for the tracked product only.
        expect(tx.businessProduct.updateMany).toHaveBeenCalledTimes(1);
        expect(tx.businessProduct.updateMany).toHaveBeenCalledWith({
            where: { id: 'prod-1', businessProfileId: 'biz-1', isActive: true, isAvailable: true, stockQty: { gte: 3 } },
            data: { stockQty: { decrement: 3 } },
        });
    });

    test('cash one pesewa short is refused with the exact shortfall; exact cash gives zero change', async () => {
        const build = () => {
            const tx = baseTx({
                businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'order-1' }) },
            });
            return {
                tx,
                prisma: {
                    $queryRawUnsafe: schemaInstalled(),

                    globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
                    businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
                    $transaction: jest.fn(async (fn) => fn(tx)),
                },
            };
        };
        const intent = (cashGiven) => ({
            businessProfileId: 'biz-1', actorId: 7, items: [{ productId: 'prod-1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven, idempotencyKey: `cash-${cashGiven}`,
        });

        const short = build();
        await expect(new PosOrderService(short.prisma).createOrder(intent('19.99'))).rejects.toMatchObject({
            code: 'POS_INSUFFICIENT_CASH',
            statusCode: 400,
            message: 'Insufficient cash received.',
            details: { currency: 'GHS', required: '20.00', received: '19.99', shortBy: '0.01' },
        });
        expect(short.tx.businessProduct.updateMany).not.toHaveBeenCalled();
        expect(short.tx.businessOrder.create).not.toHaveBeenCalled();
        expect(short.tx.businessLedgerEntry.create).not.toHaveBeenCalled();

        const exact = build();
        const result = await new PosOrderService(exact.prisma).createOrder(intent('20.00'));
        expect(result.change).toBe('0.00');
        // Zero change is recorded as zero, not left empty.
        expect(exact.tx.businessOrder.create.mock.calls[0][0].data.cashChange.toFixed(2)).toBe('0.00');
    });
});

describe('PosOrderService settlement internals', () => {
    test('_priceItems prices from the confirmed cedi price and never selects the USDC price', async () => {
        const tx = baseTx();
        const priced = await new PosOrderService({})._priceItems(tx, 'biz-1', [{ productId: 'prod-1', quantity: 3 }], undefined);

        expect(priced.currency).toBe('GHS');
        expect(priced.subtotal instanceof Prisma.Decimal).toBe(true);
        expect(priced.subtotal.toFixed(2)).toBe('60.00');
        expect(priced.items[0].unitPriceGhs.toFixed(2)).toBe('20.00');
        expect(priced.items[0].lineTotalGhs.toFixed(2)).toBe('60.00');
        expect(tx.businessProduct.findFirst).toHaveBeenCalledWith({
            where: { id: 'prod-1', businessProfileId: 'biz-1', isActive: true, isAvailable: true, locationId: null },
            // The size and options of a line are priced and counted, so they are read too.
            select: expect.objectContaining({ id: true, name: true, stockQty: true, variants: true, modifierGroups: true, sizeStock: true }),
        });
        expect(tx.businessProduct.findFirst.mock.calls[0][0].select).not.toHaveProperty('priceUsdc');
        // The cedi price is asked of the resolver's eligibility rule, once, for
        // the whole cart.
        expect(tx.businessPrice.findMany).toHaveBeenCalledTimes(1);
        expect(tx.businessPrice.findMany.mock.calls[0][0].where).toMatchObject({
            businessProductId: { in: ['prod-1'] },
            currency: 'GHS', scope: 'DEFAULT', locationId: null, status: 'ACTIVE', effectiveTo: null,
            confirmedByType: { in: ['BUSINESS', 'ADMIN'] },
        });
    });

    test('_priceItems keeps cedi arithmetic exact: 3 x 0.10 is 0.30', async () => {
        const tx = baseTx({ businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('prod-1', '0.10')]) } });
        const exact = await new PosOrderService({})._priceItems(tx, 'biz-1', [{ productId: 'prod-1', quantity: 3 }], undefined);
        expect(String(exact.subtotal)).toBe('0.3');
        expect(exact.subtotal.toFixed(2)).toBe('0.30');
    });

    test('_priceItems refuses the whole cart when one line has no cedi price, and names it', async () => {
        const tx = baseTx({
            businessProduct: {
                findFirst: jest.fn()
                    .mockResolvedValueOnce({ id: 'prod-1', name: 'Meal', stockQty: null })
                    .mockResolvedValueOnce({ id: 'prod-2', name: 'Unpriced Drink', stockQty: null }),
                updateMany: jest.fn(),
            },
            // Only prod-1 has an eligible cedi price.
            businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('prod-1', '20.00')]) },
        });
        await expect(new PosOrderService({})._priceItems(tx, 'biz-1', [
            { productId: 'prod-1', quantity: 1 }, { productId: 'prod-2', quantity: 2 },
        ], undefined)).rejects.toMatchObject({
            code: 'GHS_PRICE_UNAVAILABLE',
            statusCode: 422,
            details: { currency: 'GHS', products: [{ productId: 'prod-2', name: 'Unpriced Drink' }] },
        });
    });

    test('_priceItems does not treat an unconfirmed, migrated or future-dated price as a price', async () => {
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const rows = [
            { ...ghsPrice('prod-1', '20.00'), confirmedAt: null },
            { ...ghsPrice('prod-1', '20.00'), confirmedByType: 'MIGRATION' },
            { ...ghsPrice('prod-1', '20.00'), effectiveFrom: tomorrow },
        ];
        for (const row of rows) {
            const tx = baseTx({ businessPrice: { findMany: jest.fn().mockResolvedValue([row]) } });
            // eslint-disable-next-line no-await-in-loop
            await expect(new PosOrderService({})._priceItems(tx, 'biz-1', [{ productId: 'prod-1', quantity: 1 }], undefined))
                .rejects.toMatchObject({ code: 'GHS_PRICE_UNAVAILABLE' });
        }
    });

    test('_priceItems refuses a client with no price model rather than inventing a price', async () => {
        const tx = baseTx({ businessPrice: undefined });
        await expect(new PosOrderService({})._priceItems(tx, 'biz-1', [{ productId: 'prod-1', quantity: 1 }], undefined))
            .rejects.toMatchObject({ code: 'GHS_PRICE_UNAVAILABLE' });
    });

    const presets = (...rows) => baseTx({ businessTaxPreset: { findMany: jest.fn().mockResolvedValue(rows) } });

    test('_computeTax applies EVERY default preset, asked for in a stable order', async () => {
        // VAT and a levy, both default. Only the oldest one used to be applied.
        const tx = presets(
            { id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 15, currency: null },
            { id: 't2', name: 'NHIL', type: 'PERCENTAGE', value: 2.5, currency: null },
        );
        const result = await new PosOrderService({})._computeTax(tx, 'biz-1', decimal('40'));
        // 15% of 40 = 6.00; 2.5% of 40 = 1.00.
        expect(result.taxTotal.toFixed(2)).toBe('7.00');
        expect(result.lines.map((l) => [l.name, l.applied, l.computedAmount.toFixed(2)])).toEqual([['VAT', true, '6.00'], ['NHIL', true, '1.00']]);
        expect(tx.businessTaxPreset.findMany).toHaveBeenCalledWith({
            where: { businessProfileId: 'biz-1', isDefault: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true, name: true, type: true, value: true, currency: true },
        });
    });

    test('_computeTax rounds each cedi line to the pesewa, so the lines add up to the tax charged', async () => {
        const tx = presets(
            { id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 15, currency: null },
            { id: 't2', name: 'NHIL', type: 'PERCENTAGE', value: 2.5, currency: null },
        );
        // 15% of 12.65 = 1.8975 -> 1.90; 2.5% of 12.65 = 0.31625 -> 0.32.
        const result = await new PosOrderService({})._computeTax(tx, 'biz-1', decimal('12.65'));
        expect(result.lines.map((l) => l.computedAmount.toFixed(2))).toEqual(['1.90', '0.32']);
        expect(result.taxTotal.toFixed(2)).toBe('2.22');
    });

    test('_computeTax applies a FLAT preset stated in cedis, and rejects an unsupported type', async () => {
        const flat = presets({ id: 't1', name: 'Service', type: 'FLAT', value: 5, currency: 'GHS' });
        const flatResult = await new PosOrderService({})._computeTax(flat, 'biz-1', decimal('40'));
        expect(flatResult.taxTotal.toFixed(2)).toBe('5.00');
        expect(flatResult.lines[0]).toMatchObject({ name: 'Service', applied: true, currency: 'GHS' });

        const weird = presets({ id: 't1', name: 'Unknown', type: 'WEIRD', value: 10, currency: null });
        await expect(new PosOrderService({})._computeTax(weird, 'biz-1', decimal('40')))
            .rejects.toThrow("Unsupported tax line type for 'Unknown'");
    });

    test('_computeTax still charges a FLAT preset with no currency, in cedis, and marks the currency as assumed', async () => {
        // Every flat preset written before the currency column (and every one
        // the portal writes today) has none: it is charged as it always was.
        const tx = presets(
            { id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 10, currency: null },
            { id: 't2', name: 'Levy', type: 'FLAT', value: 5, currency: null },
        );
        const result = await new PosOrderService({})._computeTax(tx, 'biz-1', decimal('40'));
        expect(result.taxTotal.toFixed(2)).toBe('9.00');
        expect(result.lines.map((l) => [l.name, l.applied, l.computedAmount.toFixed(2), l.currencyAssumed])).toEqual([
            ['VAT', true, '4.00', undefined],
            ['Levy', true, '5.00', true],
        ]);
    });

    test('_computeTax never applies a FLAT preset stated in another currency to a cedi sale, and says so', async () => {
        const tx = presets(
            { id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 10, currency: null },
            { id: 't3', name: 'Dollar fee', type: 'FLAT', value: 1, currency: 'USDC' },
        );
        const result = await new PosOrderService({})._computeTax(tx, 'biz-1', decimal('40'));
        // Only the 10%: 1 USDC is not 1 cedi.
        expect(result.taxTotal.toFixed(2)).toBe('4.00');
        expect(result.lines.map((l) => [l.name, l.applied, l.reason])).toEqual([
            ['VAT', true, undefined],
            ['Dollar fee', false, 'FLAT_TAX_OTHER_CURRENCY'],
        ]);
    });

    test('_computeTax falls back to no tax when no preset is configured', async () => {
        const tx = baseTx();
        const result = await new PosOrderService({})._computeTax(tx, 'biz-1', decimal('40'));
        expect(String(result.taxTotal)).toBe('0');
        expect(result.lines).toEqual([]);
    });

    test('_consumeInventory decrements tracked stock with a guarded update', async () => {
        const tx = baseTx();
        await new PosOrderService({})._consumeInventory(tx, 'biz-1', [
            { productId: 'prod-1', quantity: 2, name: 'Meal', trackedStockQty: 10 },
        ]);
        expect(tx.businessProduct.updateMany).toHaveBeenCalledWith({
            where: { id: 'prod-1', businessProfileId: 'biz-1', isActive: true, isAvailable: true, stockQty: { gte: 2 } },
            data: { stockQty: { decrement: 2 } },
        });
    });

    test('_consumeInventory refuses a sale whose tracked stock cannot cover it, with a typed answer', async () => {
        const tx = baseTx({ businessProduct: { findFirst: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 0 }) } });
        const attempt = new PosOrderService({})._consumeInventory(tx, 'biz-1', [
            { productId: 'prod-1', quantity: 99, name: 'Meal', trackedStockQty: 1 },
        ]);
        await expect(attempt).rejects.toThrow('Insufficient stock for product: Meal');
        // The cashier is told which item, not "could not be processed".
        await expect(attempt).rejects.toMatchObject({
            code: 'POS_INSUFFICIENT_STOCK', statusCode: 409, details: { productId: 'prod-1', name: 'Meal' },
        });
        // The order must not be created after a failed deduction.
        expect(tx.businessOrder.create).not.toHaveBeenCalled();
    });

    test('_consumeInventory aggregates duplicate lines before deducting ingredients', async () => {
        const tx = baseTx({
            businessProduct: { findFirst: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            recipeIngredient: {
                findMany: jest.fn().mockResolvedValue([
                    { productId: 'prod-1', inventoryItemId: 'inv-1', quantityRequired: 0.1 },
                ]),
            },
            inventoryItem: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        });
        await new PosOrderService({})._consumeInventory(tx, 'biz-1', [
            { productId: 'prod-1', quantity: 2, name: 'Meal', trackedStockQty: null },
            { productId: 'prod-1', quantity: 3, name: 'Meal', trackedStockQty: null },
        ]);
        // 0.1 * 5 = 0.5 exactly — duplicate lines are summed, not double-counted
        // and not float-multiplied.
        expect(tx.inventoryItem.updateMany).toHaveBeenCalledWith({
            where: { id: 'inv-1', businessProfileId: 'biz-1', isActive: true, currentStock: { gte: 0.5 } },
            data: { currentStock: { decrement: 0.5 } },
        });
    });
});

describe('PosOrderService — whose sale it is, and the key that makes it happen once', () => {
    const openTill = (tx, overrides = {}) => ({
        $queryRawUnsafe: schemaInstalled(),
        globalSettings: { findUnique: jest.fn().mockResolvedValue({ posCashTillEnabled: true }) },
        businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(async (fn) => fn(tx)),
        ...overrides,
    });
    const sellingTx = () => baseTx({
        businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'order-1' }) },
        user: { findUnique: jest.fn().mockResolvedValue({ id: 42 }) },
    });
    const sale = (extra = {}) => ({
        businessProfileId: 'biz-1', actorId: 7,
        items: [{ productId: 'prod-1', quantity: 1 }],
        paymentMethod: 'CASH', cashGiven: '50.00', idempotencyKey: 'walk-in-1',
        ...extra,
    });

    test('a walk-in sale is recorded against no one, and no user is looked up', async () => {
        const tx = sellingTx();
        await new PosOrderService(openTill(tx)).createOrder(sale());
        expect(tx.businessOrder.create.mock.calls[0][0].data.customerId).toBeNull();
        expect(tx.user.findUnique).not.toHaveBeenCalled();
    });

    test.each([42, '42'])('a sale that names a customer (%p) is refused before anything is opened or written', async (customerId) => {
        const tx = sellingTx();
        const prisma = openTill(tx);
        await expect(new PosOrderService(prisma).createOrder(sale({ customerId })))
            .rejects.toMatchObject({ code: 'POS_VALIDATION_ERROR', statusCode: 400, message: expect.stringContaining('customer') });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.user.findUnique).not.toHaveBeenCalled();
        expect(tx.businessOrder.create).not.toHaveBeenCalled();
    });

    test('a new sale without an idempotency key is refused before any write', async () => {
        for (const idempotencyKey of [undefined, null]) {
            const tx = sellingTx();
            const prisma = openTill(tx);
            // eslint-disable-next-line no-await-in-loop
            await expect(new PosOrderService(prisma).createOrder(sale({ idempotencyKey })))
                .rejects.toMatchObject({ code: 'POS_VALIDATION_ERROR', statusCode: 400, message: expect.stringContaining('idempotencyKey is required') });
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(tx.businessOrder.create).not.toHaveBeenCalled();
        }
    });

    test.each([
        ['an empty string', ''],
        ['a number', 12345],
        ['an object', { key: 'x' }],
        ['a padded string', ' key-1 '],
        ['a string with a space', 'key 1'],
        ['a control character', 'key\n1'],
        ['129 characters', 'k'.repeat(129)],
    ])('a key that is %s is refused before any query', async (_label, idempotencyKey) => {
        const tx = sellingTx();
        const prisma = openTill(tx);
        await expect(new PosOrderService(prisma).createOrder(sale({ idempotencyKey })))
            .rejects.toMatchObject({ code: 'POS_VALIDATION_ERROR', statusCode: 400 });
        expect(prisma.businessOrder.findFirst).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('a 128-character key is accepted', async () => {
        const tx = sellingTx();
        const result = await new PosOrderService(openTill(tx)).createOrder(sale({ idempotencyKey: 'k'.repeat(128) }));
        expect(result.duplicate).toBe(false);
    });

    test('the key is looked up within the business only, so another business using it cannot refuse this sale', async () => {
        const tx = sellingTx();
        // A database where the key belongs to biz-2 only: a lookup scoped to
        // biz-1 finds nothing, an unscoped one would find biz-2's order.
        const theirs = { id: 'their-order', businessProfileId: 'biz-2', currency: 'GHS', amountGhs: decimal('5.00'), amountUsdc: null };
        const findFirst = jest.fn(async ({ where }) => (where.businessProfileId === 'biz-2' || where.businessProfileId === undefined ? theirs : null));
        tx.businessOrder.findFirst = findFirst;
        const prisma = openTill(tx, { businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst } });

        const result = await new PosOrderService(prisma).createOrder(sale({ idempotencyKey: 'shared-key' }));

        expect(result.duplicate).toBe(false);
        expect(tx.businessOrder.create).toHaveBeenCalledTimes(1);
        for (const [args] of findFirst.mock.calls) {
            expect(args.where).toEqual({ businessProfileId: 'biz-1', idempotencyKey: 'shared-key', orderRef: { startsWith: 'POS-' } });
        }
    });

    test('the key is looked up among till sales only: a storefront order with the same key is not this sale', async () => {
        const tx = sellingTx();
        // The business's storefront order carries the same key. A lookup that
        // honoured only business and key would replay it as a till sale.
        const storefrontOrder = { id: 'shop-order', businessProfileId: 'biz-1', orderRef: 'ORD-1', currency: 'GHS', amountGhs: decimal('99.00'), amountUsdc: null, customerId: 40 };
        const findFirst = jest.fn(async ({ where }) => (where.orderRef?.startsWith === 'POS-' ? null : storefrontOrder));
        tx.businessOrder.findFirst = findFirst;
        const prisma = openTill(tx, { businessOrder: { findUnique: jest.fn().mockResolvedValue(null), findFirst } });

        const result = await new PosOrderService(prisma).createOrder(sale({ idempotencyKey: 'same-as-the-shop' }));

        expect(result.duplicate).toBe(false);
        expect(result.order.id).toBe('order-1');
        expect(tx.businessOrder.create).toHaveBeenCalledTimes(1);
        // And the till sale it writes carries the prefix that marks it.
        expect(tx.businessOrder.create.mock.calls[0][0].data.orderRef).toMatch(/^POS-/);
    });

    test('the response lists every tax line: one in another currency is not applied and says why, one with none is charged as assumed', async () => {
        const tx = sellingTx();
        tx.businessTaxPreset = { findMany: jest.fn().mockResolvedValue([
            { id: 't1', name: 'VAT', type: 'PERCENTAGE', value: 15, currency: null },
            { id: 't2', name: 'Levy', type: 'FLAT', value: 2, currency: null },
            { id: 't3', name: 'Bag', type: 'FLAT', value: '0.50', currency: 'GHS' },
            { id: 't4', name: 'Dollar fee', type: 'FLAT', value: 1, currency: 'USDC' },
        ]) };
        const result = await new PosOrderService(openTill(tx)).createOrder(sale());
        // 20.00 + 15% (3.00) + the levy (2.00, as it always was) + 0.50 = 25.50.
        // The dollar fee is not charged on cedis.
        expect(result.computedTax).toBe('5.50');
        expect(result.computedGrand).toBe('25.50');
        expect(result.taxLines).toEqual([
            { name: 'VAT', type: 'PERCENTAGE', value: '15', currency: null, applied: true, amount: '3.00' },
            { name: 'Levy', type: 'FLAT', value: '2', currency: null, currencyAssumed: true, applied: true, amount: '2.00' },
            { name: 'Bag', type: 'FLAT', value: '0.5', currency: 'GHS', applied: true, amount: '0.50' },
            {
                name: 'Dollar fee', type: 'FLAT', value: '1', currency: 'USDC', applied: false, amount: null,
                reason: 'FLAT_TAX_OTHER_CURRENCY', message: expect.stringContaining('in USDC'),
            },
        ]);
        // The ledger row records both, so a replay can say so too.
        const { metadata } = tx.businessLedgerEntry.create.mock.calls[0][0].data;
        expect(metadata.taxLines.find((l) => l.name === 'Levy')).toEqual({ name: 'Levy', type: 'FLAT', value: '2', currency: null, currencyAssumed: true, computedAmount: '2.00000000' });
        expect(metadata.taxLinesNotApplied).toEqual([
            { name: 'Dollar fee', type: 'FLAT', value: '1', currency: 'USDC', reason: 'FLAT_TAX_OTHER_CURRENCY' },
        ]);
    });
});
