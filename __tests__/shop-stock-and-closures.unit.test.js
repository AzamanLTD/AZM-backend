'use strict';

// Shop S1, database-free: what customers are told about stock, the holiday
// closure rule at checkout, cedi option pricing and cedi promotions.

const {
    stockState,
    publicStockFields,
    restockByProduct,
    restockFor,
    PUBLIC_LOW_STOCK_MAX,
} = require('../services/productStockDisplay');
const { exceptionClosesAt, findClosureRefusal } = require('../services/storeClosureService');
const { priceConfiguredGhsLine } = require('../services/storefrontCheckoutLines');
const { computeDiscount, PromotionError } = require('../services/promotionService');

describe('stock the customer sees', () => {
    test('untracked says nothing, counted says in stock / low / sold out', () => {
        expect(stockState({ stockQty: null })).toBe('UNTRACKED');
        expect(stockState({ stockQty: PUBLIC_LOW_STOCK_MAX + 1 })).toBe('IN_STOCK');
        expect(stockState({ stockQty: PUBLIC_LOW_STOCK_MAX })).toBe('LOW');
        expect(stockState({ stockQty: 1 })).toBe('LOW');
        expect(stockState({ stockQty: 0 })).toBe('SOLD_OUT');
        expect(stockState({ stockQty: null, isAvailable: false })).toBe('SOLD_OUT');
    });

    test('the exact count goes out only when low', () => {
        expect(publicStockFields({ id: 'a', stockQty: 40 }, new Map()).stockLeft).toBeNull();
        expect(publicStockFields({ id: 'a', stockQty: 2 }, new Map())).toMatchObject({ stockState: 'LOW', stockLeft: 2, soldOut: false, restockExpected: null });
    });

    test('back soon only from a real purchase order; unknown when the lookup failed', () => {
        const p = { id: 'p', stockQty: 0 };
        expect(publicStockFields(p, new Map([['p', { eta: '2026-12-20' }]]))).toMatchObject({ soldOut: true, restockExpected: true, restockEta: '2026-12-20' });
        expect(publicStockFields(p, new Map())).toMatchObject({ restockExpected: false, restockEta: null });
        expect(publicStockFields(p, null)).toMatchObject({ restockExpected: null, restockEta: null });
    });

    test('restock lookup asks only about sold-out products, ignores received lines and past dates', async () => {
        const findMany = jest.fn(async () => ([
            { productId: 'p1', quantity: 5, receivedQty: 0, purchaseOrder: { expectedDate: new Date('2026-12-10T00:00:00Z') } },
            { productId: 'p1', quantity: 5, receivedQty: 0, purchaseOrder: { expectedDate: new Date('2026-12-01T00:00:00Z') } },
            { productId: 'p2', quantity: 5, receivedQty: 5, purchaseOrder: { expectedDate: null } },
        ]));
        const out = await restockByProduct({ purchaseOrderItem: { findMany } },
            [{ id: 'p1', stockQty: 0 }, { id: 'p2', stockQty: 0 }, { id: 'p3', stockQty: 9 }],
            new Date('2026-12-08T10:00:00Z'));
        expect(findMany.mock.calls[0][0].where.productId.in.sort()).toEqual(['p1', 'p2']);
        expect(findMany.mock.calls[0][0].where.purchaseOrder).toEqual({ status: 'SUBMITTED' });
        expect(out.get('p1')).toEqual({ eta: '2026-12-10' });
        expect(out.has('p2')).toBe(false);
    });

    test('a failed lookup never takes the shelf down', async () => {
        const prisma = { purchaseOrderItem: { findMany: async () => { throw new Error('down'); } } };
        await expect(restockFor(prisma, [{ id: 'x', stockQty: 0 }], { warn() {} })).resolves.toBeNull();
    });
});

describe('holiday closures at checkout', () => {
    test('one exception', () => {
        expect(exceptionClosesAt(null, '10:00').closed).toBe(false);
        expect(exceptionClosesAt({ isClosed: true }, '10:00').closed).toBe(true);
        expect(exceptionClosesAt({ openTime: '12:00', closeTime: '16:00' }, '10:00')).toEqual({ closed: true, reopensAt: '12:00' });
        expect(exceptionClosesAt({ openTime: '12:00', closeTime: '16:00' }, '13:00').closed).toBe(false);
        expect(exceptionClosesAt({ openTime: '12:00', closeTime: '16:00' }, '16:00').closed).toBe(true);
    });

    const db = (locations) => ({ businessLocation: { findMany: async () => locations } });
    test('refused only when every branch is closed', async () => {
        expect(await findClosureRefusal(db([]), { businessProfileId: 'b' })).toBeNull();
        expect(await findClosureRefusal(db([{ hoursExceptions: [{ isClosed: true }] }, { hoursExceptions: [] }]), { businessProfileId: 'b' })).toBeNull();
        const r = await findClosureRefusal(db([{ hoursExceptions: [{ isClosed: true }] }]), { businessProfileId: 'b' });
        expect(r).toMatchObject({ status: 409, code: 'STORE_CLOSED' });
    });
});

describe('a line priced in cedis', () => {
    const phone = {
        name: 'Phone',
        variants: [{ name: 'Colour', options: [
            { name: 'Black', priceDelta: 0 },
            { name: 'Gold', priceDelta: 0, priceDeltaGhs: '50.00' },
            { name: 'Blue', priceDelta: 2 },
        ] }],
    };
    test('base plus the option cedi change, exact', () => {
        const line = priceConfiguredGhsLine(phone, { Colour: 'Gold' }, 2, '1800.00');
        expect(line.unitPriceGhs.toFixed(2)).toBe('1850.00');
        expect(line.lineTotalGhs.toFixed(2)).toBe('3700.00');
        expect(line.unitPrice).toBeNull();
        expect(priceConfiguredGhsLine(phone, { Colour: 'Black' }, 1, '1800.00').unitPriceGhs.toFixed(2)).toBe('1800.00');
    });
    test('an option priced only in USDC is refused, never converted', () => {
        expect(priceConfiguredGhsLine(phone, { Colour: 'Blue' }, 1, '1800.00').code).toBe('GHS_OPTION_PRICE_UNAVAILABLE');
        expect(priceConfiguredGhsLine(phone, { Colour: 'Black' }, 1, null).code).toBe('GHS_PRICE_UNAVAILABLE');
    });
});

describe('promotions on a cedi cart', () => {
    const items = [{ productId: 'a', unitPrice: '75.50', quantity: 1 }];
    test('percent rounds to the pesewa', () => {
        const r = computeDiscount({ discountType: 'PERCENT', discountValue: '10', applicableProductIds: [] }, items, { currency: 'GHS' });
        expect(r.discount.toFixed(2)).toBe('7.55');
        expect(r.total.toFixed(2)).toBe('67.95');
    });
    test('flat and minimum-spend promotions are USDC amounts: refused', () => {
        expect(() => computeDiscount({ discountType: 'FLAT', discountValue: '5', applicableProductIds: [] }, items, { currency: 'GHS' }))
            .toThrow(PromotionError);
        expect(() => computeDiscount({ discountType: 'PERCENT', discountValue: '5', minSpendUsdc: '10', applicableProductIds: [] }, items, { currency: 'GHS' }))
            .toThrow(/cedi/);
    });
});
