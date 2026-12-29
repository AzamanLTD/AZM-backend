'use strict';

// =============================================================================
// What a basket costs, before it is ordered: POST /api/storefront/:id/basket.
//
// The same prices, options, stock and offers as the checkout, from the same
// functions, so the total here is the total of the order. The app sends that
// total with the checkout (expectedTotalGhs); when a price or an offer changed
// in between, the checkout refuses with TOTAL_CHANGED instead of charging
// something else (agreedTotalOf, totalChanged).
//
//   basket: {
//     lines: [{ productId, name, quantity, variants,
//               unitGhs      the price of one, options included
//               nowGhs       the price of one with its offer, or null
//               lineGhs      what the line costs now
//               offer        { id, name, endsAt } or null
//               problem      { code, message, available? } or null }],
//     subtotalGhs, discountGhs, totalGhs,
//     offers: [{ id, name, discountGhs, endsAt }],
//     code: null | { code, applied, refusal, message },
//     canOrder }
//
// A line with a problem has to be put right or taken out first: until then the
// amounts of the basket are null, not a sum that leaves it out in silence.
// A code that cannot be used never spoils the basket: it says why, and the
// amounts are those without it.
// =============================================================================

const { Prisma } = require('@prisma/client');
const prices = require('./businessPriceService');
const itemHold = require('./itemHold');
const promotions = require('./promotionService');
const { chosenSize } = require('./sizeStock');
const { priceConfiguredGhsLine, stockShortfalls } = require('./storefrontCheckoutLines');

const MAX_LINES = 50;
const MAX_QUANTITY = 1000;

class BasketError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'BasketError';
        this.status = status;
        this.code = code;
    }
}

const NOT_AVAILABLE = Object.freeze({ code: 'NOT_AVAILABLE', message: 'This is not sold any more.' });
const SOLD_OUT = Object.freeze({ code: 'SOLD_OUT', message: 'This is sold out.' });
const QUANTITY_INVALID = Object.freeze({ code: 'QUANTITY_INVALID', message: 'Choose how many, from 1 to 1000.' });

async function choose(prisma, { businessProfileId, customerId, items, code }) {
    const base = { businessProfileId, customerId, items, currency: 'GHS' };
    const wanted = code == null ? '' : String(code).trim().toUpperCase();
    if (wanted === '') {
        let quantityDeal;
        const choice = await promotions.selectPromotion(prisma, { ...base, onQuantityDeal: deal => { quantityDeal = deal; } });
        return { choice, code: null, quantityDeal };
    }
    try {
        const choice = await promotions.selectPromotion(prisma, { ...base, code: wanted });
        return { choice, code: { code: wanted, applied: true, refusal: null, message: null } };
    } catch (err) {
        if (!(err instanceof promotions.PromotionError)) throw err;
        return {
            choice: await promotions.selectPromotion(prisma, base),
            code: { code: wanted, applied: false, refusal: err.code, message: err.message },
        };
    }
}

async function priceBasket(prisma, { businessProfileId, customerId, items, promotionCode }) {
    if (!Array.isArray(items) || items.length === 0) throw new BasketError(400, 'BASKET_EMPTY', 'The basket is empty.');
    if (items.length > MAX_LINES) throw new BasketError(400, 'TOO_MANY_LINES', `Order at most ${MAX_LINES} different things at once.`);
    if (items.some((item) => typeof item?.productId !== 'string' || !item.productId)) {
        throw new BasketError(400, 'PRODUCT_REQUIRED', 'Every line needs a product.');
    }
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, isSuspended: true } });
    if (!business || business.isSuspended) throw new BasketError(404, 'BUSINESS_NOT_FOUND', 'This shop was not found.');

    const products = await prisma.businessProduct.findMany({
        where: { id: { in: [...new Set(items.map((item) => item.productId))] }, businessProfileId, isActive: true },
        select: { id: true, name: true, isAvailable: true, variants: true, modifierGroups: true, stockQty: true, sizeStock: true },
    });
    const byId = new Map(products.map((product) => [product.id, product]));
    const ghs = await prices.resolveEffectiveGhsPrices(prisma, products.map((product) => product.id));

    const lines = items.map((item) => {
        const product = byId.get(item.productId);
        const quantity = Number(item.quantity);
        const out = { productId: item.productId, name: product ? product.name : null, quantity, variants: item.variants ?? {}, priced: null, problem: null };
        if (!product) out.problem = NOT_AVAILABLE;
        else if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) out.problem = QUANTITY_INVALID;
        else {
            const priced = priceConfiguredGhsLine(product, item.variants, quantity, ghs.get(product.id)?.amountExact);
            if (priced.error) out.problem = { code: priced.code, message: priced.error };
            else out.priced = priced;
            if (product.isAvailable === false) out.problem = SOLD_OUT;
        }
        return out;
    });

    const asked = lines.filter((line) => line.priced && !line.problem).map((line) => ({ ...line, selection: line.priced.selection }));
    const takeable = await itemHold.takeableFor(prisma, itemHold.needsOf(products, asked), { buyer: customerId });
    for (const short of stockShortfalls(byId, asked, takeable)) {
        for (const line of lines) {
            if (line.productId !== short.productId || line.problem || !line.priced) continue;
            // A product counted by size is short in that size only.
            if (short.size !== undefined && chosenSize(byId.get(line.productId), line.priced.selection) !== short.size) continue;
            line.problem = {
                code: 'INSUFFICIENT_STOCK', available: short.available,
                message: short.available > 0 ? `Only ${short.available} left of ${short.name}.` : `${short.name} is sold out.`,
            };
        }
    }

    const good = lines.every((line) => !line.problem);
    const forOffers = lines.filter((line) => line.priced)
        .map((line) => ({ productId: line.productId, unitPrice: line.priced.unitPriceGhs, quantity: line.quantity }));
    const { choice, code, quantityDeal } = forOffers.length
        ? await choose(prisma, { businessProfileId, customerId, items: forOffers, code: promotionCode })
        : { choice: null, code: null };

    // The price of one piece now, line by line (only price offers have one).
    let at = 0;
    const shown = lines.map(({ priced, ...line }) => {
        const now = priced ? choice?.prices?.[at] ?? null : null;
        if (priced) at += 1;
        const offer = now ? promotions.priceOnOffer(choice.parts.map((part) => part.promotion), line.productId, priced.unitPriceGhs).promotion : null;
        return {
            ...line,
            variants: priced ? priced.selection : line.variants,
            unitGhs: priced ? priced.unitPriceGhs.toFixed(2) : null,
            nowGhs: now ? now.toFixed(2) : null,
            lineGhs: priced ? (now ?? priced.unitPriceGhs).times(line.quantity).toFixed(2) : null,
            offer: offer ? { id: offer.id, name: offer.name, endsAt: offer.endDate } : null,
        };
    });
    const subtotal = forOffers.reduce((sum, line) => sum.plus(line.unitPrice.times(line.quantity)), new Prisma.Decimal(0));
    const discount = choice ? choice.discount : new Prisma.Decimal(0);
    const parts = choice ? choice.parts || [choice] : [];
    return {
        lines: shown,
        ...(good && quantityDeal ? { quantityDeal } : {}),
        subtotalGhs: good ? subtotal.toFixed(2) : null,
        discountGhs: good ? discount.toFixed(2) : null,
        totalGhs: good ? subtotal.minus(discount).toFixed(2) : null,
        offers: good ? parts.map((part) => ({
            id: part.promotion.id, name: part.promotion.name, discountGhs: part.discount.toFixed(2), endsAt: part.promotion.endDate,
        })) : [],
        code,
        canOrder: good,
    };
}

/** The total the customer saw, sent with the checkout: null when none was sent, or a BasketError. */
function agreedTotalOf(value) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value).trim();
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) throw new BasketError(400, 'INVALID_TOTAL', 'expectedTotalGhs is an amount in cedis, like 150.00.');
    return new Prisma.Decimal(text);
}

const totalChanged = (total) => ({
    success: false,
    code: 'TOTAL_CHANGED',
    message: `The total is now GHS ${new Prisma.Decimal(String(total)).toFixed(2)}. Look at your basket again before you order.`,
    totalGhs: new Prisma.Decimal(String(total)).toFixed(2),
});

module.exports = { priceBasket, agreedTotalOf, totalChanged, BasketError };
