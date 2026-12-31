'use strict';

// Business promotions: whitelisted writes, the public read, exact discount
// maths, eligibility, and the storefront checkout path.

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 7, role: 'USER' }; next(); },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
}));

const { Prisma } = require('@prisma/client');
const svc = require('../services/promotionService');
const { checkoutFingerprint } = require('../utils/storefrontOrderIdentity');

const NOW = new Date('2026-12-07T12:00:00Z');
const promo = (over = {}) => ({
    id: 'promo-1',
    businessProfileId: 'biz-1',
    code: 'SAVE10',
    name: 'Ten off',
    discountType: 'PERCENT',
    discountValue: new Prisma.Decimal('10'),
    buyQuantity: null,
    getQuantity: null,
    scope: 'ORDER',
    minSpendUsdc: null,
    applicableProductIds: [],
    startDate: new Date('2026-12-01T00:00:00Z'),
    endDate: new Date('2026-12-31T00:00:00Z'),
    usageLimit: null,
    perCustomerLimit: null,
    usageCount: 0,
    isActive: true,
    notes: 'internal: staff only',
    ...over,
});

describe('promotionWriteData', () => {
    const base = {
        name: 'Ten off', code: ' save10 ', discountType: 'percent', discountValue: '10',
        scope: 'order', startDate: '2026-12-01', endDate: '2026-12-31',
    };

    test('only whitelisted fields are written; code is normalised; decimals stay exact', () => {
        const data = svc.promotionWriteData({ ...base, businessProfileId: 'other-biz', usageCount: 999, id: 'x', createdAt: 'y' });
        expect(data).not.toHaveProperty('businessProfileId');
        expect(data).not.toHaveProperty('usageCount');
        expect(data).not.toHaveProperty('id');
        expect(data).not.toHaveProperty('createdAt');
        expect(data).toMatchObject({ code: 'SAVE10', discountType: 'PERCENT', discountValue: '10', scope: 'ORDER' });
    });

    test('refuses bad values', () => {
        const bad = (over) => () => svc.promotionWriteData({ ...base, ...over });
        expect(bad({ discountValue: '150' })).toThrow(/at most 100/);
        expect(bad({ discountValue: '1e3' })).toThrow(/decimal/);
        expect(bad({ discountType: 'BOGUS' })).toThrow(/discountType/);
        expect(bad({ endDate: '2026-11-01' })).toThrow(/after startDate/);
        expect(bad({ discountType: 'BUY_X_GET_Y' })).toThrow(/buyQuantity/);
        expect(bad({ scope: 'PRODUCT' })).toThrow(/at least one product/);
        expect(bad({ scope: 'MIN_SPEND' })).toThrow(/minSpendUsdc/);
        expect(bad({ usageLimit: 0 })).toThrow(/usageLimit/);
        expect(bad({ code: 'a b' })).toThrow(/code/);
        // discountValue is Decimal(10, 4): wider values are refused, not overflowed or rounded.
        expect(bad({ discountType: 'FLAT', discountValue: '1000000' })).toThrow(/6 digits/);
        expect(bad({ discountType: 'FLAT', discountValue: '1.12345' })).toThrow(/4 after/);
    });

    test('partial updates check the merged promotion', () => {
        const existing = promo({ discountType: 'FLAT', discountValue: new Prisma.Decimal('5') });
        expect(svc.promotionWriteData({ discountValue: '3' }, { partial: true, existing })).toEqual({ discountValue: '3' });
        expect(() => svc.promotionWriteData({ discountType: 'PERCENT', discountValue: '101' }, { partial: true, existing })).toThrow(/at most 100/);
    });
});

describe('public read', () => {
    test('lists running promotions with uses left, without counts, limits or notes', async () => {
        const prisma = {
            businessPromotion: {
                findMany: jest.fn(async () => [
                    promo(),
                    promo({ id: 'used-up', usageLimit: 5, usageCount: 5 }),
                    promo({ id: 'auto', code: null, discountType: 'FLAT', discountValue: new Prisma.Decimal('2.5'), usageLimit: 100, usageCount: 3 }),
                ]),
            },
        };
        const out = await svc.listActivePromotions(prisma, { businessProfileId: 'biz-1', now: NOW });
        expect(prisma.businessPromotion.findMany.mock.calls[0][0].where).toEqual({
            businessProfileId: 'biz-1', isActive: true, startDate: { lte: NOW }, endDate: { gt: NOW },
        });
        expect(out.map((p) => p.id)).toEqual(['promo-1', 'auto']);
        for (const p of out) {
            expect(p).not.toHaveProperty('usageCount');
            expect(p).not.toHaveProperty('usageLimit');
            expect(p).not.toHaveProperty('notes');
            expect(p).not.toHaveProperty('businessProfileId');
        }
        expect(out[1]).toMatchObject({ automatic: true, code: null, discountValue: '2.5' });
    });
});

describe('computeDiscount (exact decimals)', () => {
    const items = [
        { productId: 'a', unitPrice: 0.1, quantity: 3 },  // 0.3
        { productId: 'b', unitPrice: 0.2, quantity: 1 },  // 0.2
    ];

    test('percent of the whole order', () => {
        const r = svc.computeDiscount(promo({ discountValue: new Prisma.Decimal('33.333') }), items);
        expect(r.subtotal.toString()).toBe('0.5');
        expect(r.discount.toString()).toBe('0.166665'); // 0.5 * 33.333%, half-up at 6dp
        expect(r.total.toString()).toBe('0.333335');
    });

    test('flat is capped at the eligible lines and never makes the order free', () => {
        const r = svc.computeDiscount(promo({ discountType: 'FLAT', discountValue: new Prisma.Decimal('0.25'), applicableProductIds: ['a'] }), items);
        expect(r.discount.toString()).toBe('0.25');
        expect(r.total.toString()).toBe('0.25');
        expect(() => svc.computeDiscount(promo({ discountType: 'FLAT', discountValue: new Prisma.Decimal('9') }), items))
            .toThrow(expect.objectContaining({ code: 'PROMOTION_TOTAL_TOO_LOW' }));
    });

    test('buy 2 get 1 frees the cheapest eligible units', () => {
        const cart = [
            { productId: 'a', unitPrice: '4.00', quantity: 2 },
            { productId: 'b', unitPrice: '1.50', quantity: 4 },
        ];
        const r = svc.computeDiscount(promo({ discountType: 'BUY_X_GET_Y', buyQuantity: 2, getQuantity: 1 }), cart);
        // 6 units -> 2 free; the two cheapest are 1.50 each.
        expect(r.discount.toString()).toBe('3');
        expect(r.total.toString()).toBe('11');
    });

    test('scope and minimum spend', () => {
        expect(() => svc.computeDiscount(promo({ applicableProductIds: ['zzz'] }), items))
            .toThrow(expect.objectContaining({ code: 'PROMOTION_NOT_APPLICABLE' }));
        expect(() => svc.computeDiscount(promo({ minSpendUsdc: new Prisma.Decimal('1') }), items))
            .toThrow(expect.objectContaining({ code: 'PROMOTION_MIN_SPEND_NOT_MET' }));
    });
});

describe('checkEligibility', () => {
    const db = (counts = {}) => ({
        businessOrder: { count: jest.fn(async ({ where }) => (where.promotionId ? counts.used || 0 : counts.earlier || 0)) },
    });
    const refuse = (p, d = db()) => svc.checkEligibility(d, p, { customerId: 7, now: NOW });

    test('dates, limits, per customer and first order', async () => {
        await expect(refuse(promo({ startDate: new Date('2026-12-10') }))).rejects.toMatchObject({ code: 'PROMOTION_NOT_STARTED' });
        await expect(refuse(promo({ endDate: new Date('2026-12-07T11:00:00Z') }))).rejects.toMatchObject({ code: 'PROMOTION_EXPIRED' });
        await expect(refuse(promo({ usageLimit: 3, usageCount: 3 }))).rejects.toMatchObject({ code: 'PROMOTION_LIMIT_REACHED' });
        await expect(refuse(promo({ perCustomerLimit: 1 }), db({ used: 1 }))).rejects.toMatchObject({ code: 'PROMOTION_CUSTOMER_LIMIT_REACHED' });
        await expect(refuse(promo({ scope: 'FIRST_TIME' }), db({ earlier: 2 }))).rejects.toMatchObject({ code: 'PROMOTION_FIRST_ORDER_ONLY' });
        await expect(refuse(promo({ perCustomerLimit: 2, scope: 'FIRST_TIME' }), db({ used: 1 }))).resolves.toBeUndefined();
    });
});

describe('selectPromotion', () => {
    const items = [{ productId: 'a', unitPrice: '10', quantity: 1 }];

    test('an unknown code is refused', async () => {
        const prisma = { businessPromotion: { findFirst: jest.fn(async () => null) } };
        await expect(svc.selectPromotion(prisma, { businessProfileId: 'biz-1', customerId: 7, code: 'nope', items, now: NOW }))
            .rejects.toMatchObject({ code: 'PROMOTION_NOT_FOUND', status: 404 });
        expect(prisma.businessPromotion.findFirst.mock.calls[0][0].where).toEqual({ businessProfileId: 'biz-1', code: 'NOPE', isActive: true });
    });

    test('with no code, the best automatic promotion that fits is chosen', async () => {
        const prisma = {
            businessPromotion: {
                findMany: jest.fn(async () => [
                    promo({ id: 'small', code: null, discountType: 'FLAT', discountValue: new Prisma.Decimal('1') }),
                    promo({ id: 'big', code: null, discountValue: new Prisma.Decimal('20') }),
                    promo({ id: 'unfit', code: null, minSpendUsdc: new Prisma.Decimal('100'), discountValue: new Prisma.Decimal('50') }),
                ]),
            },
            businessOrder: { count: jest.fn(async () => 0) },
        };
        const r = await svc.selectPromotion(prisma, { businessProfileId: 'biz-1', customerId: 7, items, now: NOW });
        expect(r.promotion.id).toBe('big');
        expect(r.discount.toString()).toBe('2');
        expect(prisma.businessPromotion.findMany.mock.calls[0][0].where).toMatchObject({ code: null, isActive: true });
    });
});

describe('applyPromotionToOrder', () => {
    function txFor({ promotion, counted = 1, repriced = 1 }) {
        const tx = {
            $queryRaw: jest.fn(async () => [{ id: promotion.id }]),
            $executeRaw: jest.fn(async () => counted),
            businessPromotion: { findUnique: jest.fn(async () => promotion) },
            businessOrder: { count: jest.fn(async () => 0), updateMany: jest.fn(async () => ({ count: repriced })) },
            smartEscrow: { updateMany: jest.fn(async () => ({ count: 1 })) },
            ticket: { updateMany: jest.fn(async () => ({ count: 1 })) },
            businessProduct: { updateMany: jest.fn(async () => ({ count: 1 })) },
            globalSettings: { findUnique: jest.fn(async () => ({ smartEscrowFeePct: new Prisma.Decimal('0.01') })) },
        };
        return { tx, prisma: { $transaction: async (fn) => fn(tx) } };
    }
    const order = { id: 'ord-1', businessProfileId: 'biz-1', currency: null, escrowId: 'esc-1', ticketId: 'tic-1' };
    const items = [{ productId: 'a', unitPrice: 12.5, quantity: 2 }];

    test('counts the use atomically and reprices the order and its draft escrow', async () => {
        const { tx, prisma } = txFor({ promotion: promo() });
        const r = await svc.applyPromotionToOrder(prisma, { order, promotionId: 'promo-1', customerId: 7, items, paymentMode: 'ESCROW', now: NOW });
        expect(r).toEqual({ currency: 'USDC', promotionId: 'promo-1', promotionCode: 'SAVE10', discountAmount: '2.5', amountUsdc: '22.5', amountGhs: null, escrowFeeUsdc: '0.225' });
        // The product's revenue gives the discount back.
        expect(tx.businessProduct.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'a' } });
        expect(tx.businessProduct.updateMany.mock.calls[0][0].data.totalRevenue.decrement.toString()).toBe('2.5');
        // The usage update is conditional on the limit.
        expect(tx.$executeRaw.mock.calls[0][0].join('?')).toMatch(/"usageLimit" IS NULL OR "usageCount" < "usageLimit"/);
        // The row was locked first.
        expect(tx.$queryRaw.mock.calls[0][0].join('?')).toMatch(/FOR UPDATE/);
        const orderUpdate = tx.businessOrder.updateMany.mock.calls[0][0];
        expect(orderUpdate.where).toEqual({ id: 'ord-1', status: 'AWAITING_PAYMENT', promotionId: null });
        expect(orderUpdate.data.amountUsdc.toString()).toBe('22.5');
        expect(orderUpdate.data.discountAmount.toString()).toBe('2.5');
        expect(tx.smartEscrow.updateMany.mock.calls[0][0].where).toEqual({ id: 'esc-1', status: 'DRAFT' });
    });

    test('a promotion used up in the meantime is refused', async () => {
        const { prisma } = txFor({ promotion: promo({ usageLimit: 1 }), counted: 0 });
        await expect(svc.applyPromotionToOrder(prisma, { order, promotionId: 'promo-1', customerId: 7, items, now: NOW }))
            .rejects.toMatchObject({ code: 'PROMOTION_LIMIT_REACHED' });
    });

    test('a cedi order is discounted in cedis, before its escrow exists, and leaves the USDC revenue alone', async () => {
        const { tx, prisma } = txFor({ promotion: promo() });
        const r = await svc.applyPromotionToOrder(prisma, { order: { ...order, currency: 'GHS', escrowId: null }, promotionId: 'promo-1', customerId: 7, items, paymentMode: 'ESCROW', now: NOW });
        expect(r).toMatchObject({ currency: 'GHS', amountGhs: '22.50', amountUsdc: null, escrowFeeUsdc: null });
        expect(tx.businessOrder.updateMany.mock.calls[0][0].data.amountGhs.toFixed(2)).toBe('22.50');
        expect(tx.smartEscrow.updateMany).not.toHaveBeenCalled();
        expect(tx.businessProduct.updateMany).not.toHaveBeenCalled();
    });

    test('a cedi order that already has an escrow is not repriced', async () => {
        const { prisma } = txFor({ promotion: promo() });
        await expect(svc.applyPromotionToOrder(prisma, { order: { ...order, currency: 'GHS' }, promotionId: 'promo-1', customerId: 7, items, now: NOW }))
            .rejects.toMatchObject({ code: 'PROMOTION_ORDER_NOT_OPEN' });
    });
});

describe('checkout fingerprint', () => {
    test('a promotion code is part of the identity only when sent', () => {
        const body = { items: [{ productId: 'a', quantity: 1 }] };
        expect(checkoutFingerprint({ ...body, promotionCode: '' })).toBe(checkoutFingerprint(body));
        expect(checkoutFingerprint({ ...body, promotionCode: 'save10' })).not.toBe(checkoutFingerprint(body));
        expect(checkoutFingerprint({ ...body, promotionCode: 'save10' })).toBe(checkoutFingerprint({ ...body, promotionCode: ' SAVE10 ' }));
    });
});

describe('storefront checkout route', () => {
    const express = require('express');
    const request = require('supertest');

    function appWith(prisma) {
        const app = express();
        app.use(express.json());
        app.set('prisma', prisma);
        app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
        app.use((req, res) => res.status(599).json({ reachedLegacyHandler: true }));
        return app;
    }

    test('an invalid code is refused before any order is written', async () => {
        const prisma = {
            businessProduct: {
                findMany: jest.fn(async () => [{ id: 'p1', isAvailable: true, priceUsdc: new Prisma.Decimal('5'), variants: null, modifierGroups: null, catalogSection: null }]),
            },
            businessPromotion: { findFirst: jest.fn(async () => null) },
            businessOrder: { findFirst: jest.fn(async () => null), create: jest.fn() },
        };
        const res = await request(appWith(prisma))
            .post('/api/storefront/biz-1/checkout')
            .send({ items: [{ productId: 'p1', quantity: 1 }], promotionCode: 'NOPE' });
        expect(res.status).toBe(404);
        expect(res.body).toMatchObject({ success: false, code: 'PROMOTION_NOT_FOUND' });
        expect(prisma.businessOrder.create).not.toHaveBeenCalled();
    });
});

describe('applyCheckoutPromotion', () => {
    // Checkout reads the clock internally. Keep the offer active so both
    // cases reach the competing usage claim instead of failing on expiry.
    beforeEach(() => { jest.useFakeTimers({ now: NOW }); });
    afterEach(() => { jest.useRealTimers(); });

    test('an explicit code that can no longer be used withdraws the unpaid order', async () => {
        const tx = {
            $queryRaw: jest.fn(async () => [{ id: 'promo-1' }]),
            $executeRaw: jest.fn(async () => 0), // used up meanwhile
            businessPromotion: { findUnique: jest.fn(async () => promo({ usageLimit: 1 })) },
            businessOrder: { count: jest.fn(async () => 0), updateMany: jest.fn(async () => ({ count: 1 })) },
            smartEscrow: { updateMany: jest.fn(async () => ({ count: 1 })) },
        };
        const prisma = { $transaction: async (fn) => fn(tx) };
        const order = { id: 'ord-1', businessProfileId: 'biz-1', currency: null, escrowId: null };
        const out = await svc.applyCheckoutPromotion(prisma, {
            order, choice: { promotion: { id: 'promo-1' } }, codeSent: true, customerId: 7,
            items: [{ productId: 'a', unitPrice: 10, quantity: 1 }],
        });
        expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
        expect(out.refusal).toMatchObject({ code: 'PROMOTION_LIMIT_REACHED' });
        expect(tx.businessOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'ord-1', status: 'AWAITING_PAYMENT', promotionId: null },
            data: expect.objectContaining({ status: 'CANCELLED', idempotencyKey: null, idempotencyRequestHash: null }),
        }));
    });

    test('an automatic promotion that no longer fits leaves the order at full price', async () => {
        const tx = {
            $queryRaw: jest.fn(async () => [{ id: 'promo-1' }]),
            $executeRaw: jest.fn(async () => 0),
            businessPromotion: { findUnique: jest.fn(async () => promo({ code: null, usageLimit: 1 })) },
            businessOrder: { count: jest.fn(async () => 0), updateMany: jest.fn() },
        };
        const prisma = { $transaction: async (fn) => fn(tx) };
        const order = { id: 'ord-1', businessProfileId: 'biz-1', currency: null, amountUsdc: 10 };
        const out = await svc.applyCheckoutPromotion(prisma, {
            order, choice: { promotion: { id: 'promo-1' } }, codeSent: false, customerId: 7,
            items: [{ productId: 'a', unitPrice: 10, quantity: 1 }],
        });
        expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
        expect(out.refusal).toBeUndefined();
        expect(out.order.amountUsdc).toBe(10);
        expect(tx.businessOrder.updateMany).not.toHaveBeenCalled();
    });
});

describe('orderPromotionLines (the discount input from a committed order)', () => {
    test('uses the committed unit price of each line, options included, and skips cedi lines', () => {
        const lines = svc.orderPromotionLines({
            items: [
                { productId: 'p1', unitPrice: '10.40000000', quantity: 3 },
                { productId: 'p2', unitPrice: null, unitPriceGhs: '25.00', quantity: 1 },
                { productId: null, unitPrice: '1', quantity: 1 },
            ],
        });
        expect(lines).toEqual([{ productId: 'p1', unitPrice: '10.40000000', quantity: 3 }]);
        expect(svc.computeDiscount({ discountType: 'PERCENT', discountValue: '10', scope: 'ORDER', applicableProductIds: [] }, lines).discount.toString()).toBe('3.12');
    });

    test('an order with no lines gives no lines', () => {
        expect(svc.orderPromotionLines({})).toEqual([]);
        expect(svc.orderPromotionLines(null)).toEqual([]);
    });
});
