'use strict';

// =============================================================================
// Business promotions: what a business may write, what customers may read,
// and how a promotion is applied to a storefront cart checkout.
//
// The BusinessPromotion model (prisma/schema.prisma) supports:
//   discountType  PERCENT      discountValue is a percent, 0 < v <= 100
//                 FLAT         amountOffGhs is a cedi amount off (older rows:
//                              discountValue, a USDC amount off)
//                 BUY_X_GET_Y  buy buyQuantity, get getQuantity free (the
//                              cheapest eligible units are the free ones)
//   scope         ORDER        every line of the order is eligible
//                 PRODUCT      only lines in applicableProductIds
//                 FIRST_TIME   only a customer's first order with the business
//                 MIN_SPEND    only when the order subtotal reaches minSpendGhs
//                              (older rows: minSpendUsdc)
//   applicableProductIds  narrows the eligible lines under any scope (empty =
//                 all products; PRODUCT scope requires at least one)
//   minSpendGhs / minSpendUsdc  a minimum order subtotal under any scope
//   startDate/endDate, usageLimit (all customers), perCustomerLimit
//   code          null = automatic: applied without a code when it is the
//                 best automatic promotion for the cart
//
// Rules chosen here (the model says nothing about them):
//   • One promotion per order; promotions never stack. A sent code is the
//     only promotion considered; with no code, the automatic promotion giving
//     the largest discount is applied, if any.
//   • PRICE OFFERS (isPriceOffer) are the exception, on cedi carts: an
//     automatic percent off with no condition attached. A shop shows them as
//     "was 100, now 80" on the product, so that is what each piece costs: every
//     product takes its own best price offer, several products each theirs, and
//     the price of one piece is rounded to the pesewa before it is multiplied.
//     A product never takes two. They count together as the one promotion of the
//     order: another automatic promotion replaces them when it takes off more,
//     and a code that takes off less than they do is refused
//     (PROMOTION_BETTER_ALREADY) instead of making the order dearer.
//   • An amount is used only in its own currency; nothing is converted. A cedi
//     cart (currency 'GHS') reads amountOffGhs and minSpendGhs, a USDC cart
//     discountValue and minSpendUsdc. A promotion with only the other one is
//     not applied (PROMOTION_CURRENCY_UNSUPPORTED). A cedi discount is rounded
//     half-up to the pesewa.
//   • The discount is computed with exact decimals on the authoritative
//     configured line prices, rounded half-up to 6 places (USDC precision),
//     and never exceeds the eligible subtotal. A promotion that would make
//     the order free is refused (PROMOTION_TOTAL_TOO_LOW): a zero-amount
//     order has no payment to collect.
//   • A usage is one order. Cancelled orders still count, so a customer
//     cannot cancel and reuse a single-use code (usageCount is never given
//     back).
//   • The single-item POST /order route takes the price offers (its page shows
//     them), and no other promotion. Dine-in tabs and the till take none.
// =============================================================================

const { Prisma } = require('@prisma/client');

const D = (v) => new Prisma.Decimal(String(v));
const ZERO = D(0);
const USDC_DP = 6;

const DISCOUNT_TYPES = ['PERCENT', 'FLAT', 'BUY_X_GET_Y'];
const SCOPES = ['ORDER', 'PRODUCT', 'FIRST_TIME', 'MIN_SPEND', 'MIN_QUANTITY'];
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,49}$/;
const DECIMAL_RE = /^\d{1,12}(\.\d{1,8})?$/;
// discountValue is Decimal(10, 4): at most 6 whole digits and 4 decimals. A
// wider value would overflow the column (a 500) or be rounded silently.
const DISCOUNT_VALUE_RE = /^\d{1,6}(\.\d{1,4})?$/;
const GHS_RE = /^\d{1,10}(\.\d{1,2})?$/;
const MAX_APPLICABLE_PRODUCTS = 200;

class PromotionError extends Error {
    constructor(code, message, status = 422) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

const normalizeCode = (value) => String(value).trim().toUpperCase();

// ── Business writes: whitelist + validate ────────────────────────────────────

const positiveIntOrNull = (value, field) => {
    if (value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new PromotionError('INVALID_PROMOTION', `${field} must be a whole number of 1 or more.`, 400);
    return n;
};

const decimalOrNull = (value, field) => {
    if (value === null || value === '') return null;
    const text = String(value).trim();
    if (!DECIMAL_RE.test(text)) throw new PromotionError('INVALID_PROMOTION', `${field} must be a plain decimal amount.`, 400);
    return text;
};

const cedisOrNull = (value, field) => {
    if (value === null || value === '') return null;
    const text = String(value).trim();
    if (!GHS_RE.test(text) || D(text).lte(0)) throw new PromotionError('INVALID_PROMOTION', `${field} must be an amount in cedis above 0, like 20 or 20.50.`, 400);
    return text;
};

const dateValue = (value, field) => {
    const d = new Date(value);
    if (value === null || value === undefined || value === '' || Number.isNaN(d.getTime())) {
        throw new PromotionError('INVALID_PROMOTION', `${field} must be a valid date.`, 400);
    }
    return d;
};

// Builds the Prisma data for a create (partial = false) or update
// (partial = true) from the request body. Only the fields below can be
// written; usageCount and businessProfileId are never taken from a client.
// `existing` (on update) supplies the stored values for cross-field checks.
function promotionWriteData(body, { partial = false, existing = null } = {}) {
    const b = body && typeof body === 'object' ? body : {};
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined;
    const data = {};

    if (has('name') || !partial) {
        const name = typeof b.name === 'string' ? b.name.trim() : '';
        if (!name) throw new PromotionError('INVALID_PROMOTION', 'name is required.', 400);
        data.name = name.slice(0, 120);
    }
    if (has('code')) {
        if (b.code === null || String(b.code).trim() === '') data.code = null;
        else {
            const code = normalizeCode(b.code);
            if (!CODE_RE.test(code)) {
                throw new PromotionError('INVALID_PROMOTION', 'code must be 3 to 50 letters, digits, - or _.', 400);
            }
            data.code = code;
        }
    } else if (!partial) data.code = null;
    if (has('discountType') || !partial) {
        const t = String(b.discountType || '').trim().toUpperCase();
        if (!DISCOUNT_TYPES.includes(t)) throw new PromotionError('INVALID_PROMOTION', `discountType must be one of ${DISCOUNT_TYPES.join(', ')}.`, 400);
        data.discountType = t;
    }
    if (has('amountOffGhs')) data.amountOffGhs = cedisOrNull(b.amountOffGhs, 'amountOffGhs');
    // An amount in cedis needs no other figure: 0 takes nothing off a USDC order.
    if (data.amountOffGhs && !has('discountValue')) data.discountValue = '0';
    else if (has('discountValue') || !partial) {
        const v = decimalOrNull(b.discountValue, 'discountValue');
        if (v === null) throw new PromotionError('INVALID_PROMOTION', 'discountValue is required.', 400);
        if (!DISCOUNT_VALUE_RE.test(v)) {
            throw new PromotionError('INVALID_PROMOTION', 'discountValue may have at most 6 digits before the point and 4 after it.', 400);
        }
        data.discountValue = v;
    }
    if (has('buyQuantity')) data.buyQuantity = positiveIntOrNull(b.buyQuantity, 'buyQuantity');
    if (has('getQuantity')) data.getQuantity = positiveIntOrNull(b.getQuantity, 'getQuantity');
    if (has('scope') || !partial) {
        const s = String(b.scope || 'ORDER').trim().toUpperCase();
        if (!SCOPES.includes(s)) throw new PromotionError('INVALID_PROMOTION', `scope must be one of ${SCOPES.join(', ')}.`, 400);
        data.scope = s;
    }
    if (has('minSpendUsdc')) data.minSpendUsdc = decimalOrNull(b.minSpendUsdc, 'minSpendUsdc');
    if (has('minSpendGhs')) data.minSpendGhs = cedisOrNull(b.minSpendGhs, 'minSpendGhs');
    if (has('applicableProductIds') || !partial) {
        const ids = b.applicableProductIds == null ? [] : b.applicableProductIds;
        if (!Array.isArray(ids) || ids.length > MAX_APPLICABLE_PRODUCTS || ids.some((id) => typeof id !== 'string' || !id.trim())) {
            throw new PromotionError('INVALID_PROMOTION', `applicableProductIds must be a list of up to ${MAX_APPLICABLE_PRODUCTS} product ids.`, 400);
        }
        data.applicableProductIds = [...new Set(ids.map((id) => id.trim()))];
    }
    if (has('startDate') || !partial) data.startDate = dateValue(b.startDate, 'startDate');
    if (has('endDate') || !partial) data.endDate = dateValue(b.endDate, 'endDate');
    if (has('usageLimit')) data.usageLimit = positiveIntOrNull(b.usageLimit, 'usageLimit');
    if (has('perCustomerLimit')) data.perCustomerLimit = positiveIntOrNull(b.perCustomerLimit, 'perCustomerLimit');
    if (has('isActive')) {
        if (typeof b.isActive !== 'boolean') throw new PromotionError('INVALID_PROMOTION', 'isActive must be true or false.', 400);
        data.isActive = b.isActive;
    }
    if (has('notes')) data.notes = b.notes === null ? null : String(b.notes).slice(0, 500);

    // Cross-field rules on the promotion as it will be stored.
    const merged = { ...(existing || {}), ...data };
    // An amount off belongs to FLAT only.
    if (merged.discountType !== 'FLAT' && merged.amountOffGhs != null) {
        data.amountOffGhs = null;
        merged.amountOffGhs = null;
    }
    const value = D(merged.discountValue ?? 0);
    if (merged.discountType === 'PERCENT' && (value.lte(0) || value.gt(100))) {
        throw new PromotionError('INVALID_PROMOTION', 'A percent discount must be more than 0 and at most 100.', 400);
    }
    if (merged.discountType === 'FLAT' && value.lte(0) && merged.amountOffGhs == null) {
        throw new PromotionError('INVALID_PROMOTION', 'A flat discount must be more than 0.', 400);
    }
    if (merged.discountType === 'BUY_X_GET_Y' && (!merged.buyQuantity || !merged.getQuantity)) {
        throw new PromotionError('INVALID_PROMOTION', 'Buy X get Y needs buyQuantity and getQuantity.', 400);
    }
    // A package discount uses the existing buy quantity but applies a
    // percentage once to the whole cedi cart. It is never a shelf price.
    if (merged.scope === 'MIN_QUANTITY' && (
        merged.discountType !== 'PERCENT' || merged.code || !Number.isInteger(merged.buyQuantity)
        || merged.buyQuantity < 2 || merged.buyQuantity > 1000 || value.lt(1) || value.gt(99)
        || merged.getQuantity != null || merged.minSpendGhs != null || merged.minSpendUsdc != null
        || merged.applicableProductIds?.length || merged.perCustomerLimit != null || merged.usageLimit != null
    )) {
        throw new PromotionError('INVALID_PROMOTION', 'Choose 2 to 1000 items and 1 to 99 percent off the full cart, without a code or extra conditions.', 400);
    }
    if (merged.scope === 'PRODUCT' && !(merged.applicableProductIds || []).length) {
        throw new PromotionError('INVALID_PROMOTION', 'A product promotion needs at least one product in applicableProductIds.', 400);
    }
    if (merged.scope === 'MIN_SPEND' && merged.minSpendGhs == null && (merged.minSpendUsdc == null || D(merged.minSpendUsdc).lte(0))) {
        throw new PromotionError('INVALID_PROMOTION', 'A minimum-spend promotion needs minSpendGhs (or minSpendUsdc) above 0.', 400);
    }
    if (merged.startDate && merged.endDate && new Date(merged.endDate) <= new Date(merged.startDate)) {
        throw new PromotionError('INVALID_PROMOTION', 'endDate must be after startDate.', 400);
    }
    return data;
}

// Product ids must belong to the business; codes must be unique among the
// business's active promotions (case-insensitive: codes are stored upper case).
async function assertPromotionReferences(prisma, { businessProfileId, data, excludeId = null }) {
    const ids = data.applicableProductIds || [];
    if (ids.length) {
        const found = await prisma.businessProduct.count({ where: { id: { in: ids }, businessProfileId } });
        if (found !== ids.length) {
            throw new PromotionError('INVALID_PROMOTION', 'applicableProductIds contains a product that is not yours.', 400);
        }
    }
    if (data.code) {
        const clash = await prisma.businessPromotion.findFirst({
            where: { businessProfileId, code: data.code, isActive: true, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
            select: { id: true },
        });
        if (clash) throw new PromotionError('PROMOTION_CODE_TAKEN', 'Another active promotion already uses this code.', 409);
    }
}

// ── Public read ──────────────────────────────────────────────────────────────

const decimalText = (v) => (v === null || v === undefined ? null : D(v).toString());
const cedisText = (v) => (v === null || v === undefined ? null : D(v).toFixed(2));
// The 0 beside an amount in cedis is a stand-in, not a discount.
const discountValueText = (p) => (p.amountOffGhs != null && D(p.discountValue).isZero() ? null : decimalText(p.discountValue));

// What the business's own pages get: the whole row, and no stand-in figure.
const ownerPromotionView = (p) => p && ({ ...p, discountValue: discountValueText(p), amountOffGhs: cedisText(p.amountOffGhs), minSpendGhs: cedisText(p.minSpendGhs) });

// What a customer may see. Usage counts, total usage limits and the
// business's notes are not published.
function publicPromotionView(p) {
    return {
        id: p.id,
        name: p.name,
        code: p.code ?? null,
        automatic: p.code == null,
        discountType: p.discountType,
        discountValue: discountValueText(p),
        amountOffGhs: cedisText(p.amountOffGhs),
        buyQuantity: p.buyQuantity ?? null,
        getQuantity: p.getQuantity ?? null,
        scope: p.scope,
        minSpendUsdc: decimalText(p.minSpendUsdc),
        minSpendGhs: cedisText(p.minSpendGhs),
        applicableProductIds: p.applicableProductIds || [],
        perCustomerLimit: p.perCustomerLimit ?? null,
        startDate: p.startDate,
        endDate: p.endDate,
    };
}

const runningWhere = (businessProfileId, now) => ({
    businessProfileId,
    isActive: true,
    startDate: { lte: now },
    endDate: { gt: now },
});

const hasUsesLeft = (p) => p.usageLimit == null || Number(p.usageCount) < Number(p.usageLimit);

async function listActivePromotions(prisma, { businessProfileId, now = new Date() }) {
    const rows = await prisma.businessPromotion.findMany({
        where: runningWhere(businessProfileId, now),
        orderBy: [{ endDate: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.filter(hasUsesLeft).map(publicPromotionView);
}

// ── Discount maths (pure) ────────────────────────────────────────────────────

// lines: [{ productId, unitPrice (number|string|Decimal), quantity }]
const GHS_DP = 2;
const dpFor = (currency) => (currency === 'GHS' ? GHS_DP : USDC_DP);

function cartLines(items, currency) {
    return (items || []).map((item) => {
        const unit = D(item.unitPrice).toDecimalPlaces(dpFor(currency), Prisma.Decimal.ROUND_HALF_UP);
        return { productId: item.productId, unit, quantity: Number(item.quantity), total: unit.times(item.quantity) };
    });
}

const sumLines = (lines) => lines.reduce((s, l) => s.plus(l.total), ZERO);

// Its amounts are in this currency. One that needs no amount fits any.
function usableIn(promotion, currency) {
    const [amount, minSpend, otherMinSpend] = currency === 'GHS'
        ? [promotion.amountOffGhs, promotion.minSpendGhs, promotion.minSpendUsdc]
        : [promotion.amountOffGhs != null && D(promotion.discountValue).isZero() ? null : promotion.discountValue, promotion.minSpendUsdc, promotion.minSpendGhs];
    return !(promotion.discountType === 'FLAT' && amount == null) && !(minSpend == null && otherMinSpend != null);
}

// ── Price offers: what one piece costs now ───────────────────────────────────

// An automatic percent off with nothing to fulfil and no number of uses: the
// only kind a shop can promise on the product itself. 100 percent is not a price.
const isPriceOffer = (p) => p.code == null && p.discountType === 'PERCENT' && ['ORDER', 'PRODUCT'].includes(p.scope)
    && p.minSpendGhs == null && p.minSpendUsdc == null && p.usageLimit == null && p.perCustomerLimit == null
    && D(p.discountValue).gt(0) && D(p.discountValue).lt(100);

const covers = (promotion, productId) => {
    const only = promotion.applicableProductIds || [];
    return only.length === 0 || only.includes(productId);
};

// The best price offer on one piece in cedis: { promotion, was, now } or null.
// An offer too small to change the price, or that would make it nothing, is none.
function priceOnOffer(promotions, productId, unitGhs) {
    const was = D(unitGhs).toDecimalPlaces(GHS_DP, Prisma.Decimal.ROUND_HALF_UP);
    let best = null;
    for (const promotion of promotions) {
        if (!isPriceOffer(promotion) || !covers(promotion, productId)) continue;
        const now = was.times(D(100).minus(D(promotion.discountValue))).dividedBy(100).toDecimalPlaces(GHS_DP, Prisma.Decimal.ROUND_HALF_UP);
        if (now.lte(0) || now.gte(was)) continue;
        if (!best || now.lt(best.now) || (now.eq(best.now) && promotion.id < best.promotion.id)) best = { promotion, was, now };
    }
    return best;
}

// Every line of a cedi cart at its price offer, in the shape selectPromotion
// answers, or null when no line has one. `parts` is what each offer took off,
// the largest first; `prices` says, line by line, the price of one piece now.
function priceOffersOn(promotions, items) {
    const lines = cartLines(items, 'GHS');
    const prices = lines.map((line) => priceOnOffer(promotions, line.productId, line.unit));
    const taken = new Map();
    lines.forEach((line, i) => {
        if (!prices[i]) return;
        const { promotion, was, now } = prices[i];
        const part = taken.get(promotion.id) || { promotion, discount: ZERO };
        part.discount = part.discount.plus(was.minus(now).times(line.quantity));
        taken.set(promotion.id, part);
    });
    if (taken.size === 0) return null;
    const parts = [...taken.values()].sort((a, b) => b.discount.comparedTo(a.discount) || (a.promotion.id < b.promotion.id ? -1 : 1));
    const subtotal = sumLines(lines);
    const discount = parts.reduce((s, part) => s.plus(part.discount), ZERO);
    return { promotion: parts[0].promotion, parts, prices: prices.map((p) => p && p.now), subtotal, discount, total: subtotal.minus(discount) };
}

// Returns the discount (Decimal) or throws PromotionError. Does not look at
// dates, limits or the customer: see checkEligibility.
function computeDiscount(promotion, items, { currency = 'USDC' } = {}) {
    const cedi = currency === 'GHS';
    if (!usableIn(promotion, currency)) {
        throw new PromotionError('PROMOTION_CURRENCY_UNSUPPORTED', cedi ? 'This promotion cannot be used on a cedi order.' : 'This promotion is for orders in cedis.');
    }
    const lines = cartLines(items, currency);
    if (promotion.scope === 'MIN_QUANTITY' && (!cedi || !Number.isInteger(promotion.buyQuantity)
        || promotion.buyQuantity < 2 || lines.reduce((total, line) => total + line.quantity, 0) < promotion.buyQuantity)) {
        throw new PromotionError('MIN_QUANTITY', 'The cart needs more items for this discount.', 409);
    }
    const subtotal = sumLines(lines);
    const minSpend = cedi ? promotion.minSpendGhs : promotion.minSpendUsdc;
    if (minSpend != null && subtotal.lt(D(minSpend))) {
        throw new PromotionError('PROMOTION_MIN_SPEND_NOT_MET', cedi
            ? `This offer needs an order of at least GHS ${cedisText(minSpend)}.`
            : `This promotion needs an order of at least ${D(minSpend).toString()} USDC.`);
    }
    const only = promotion.applicableProductIds || [];
    const eligible = only.length ? lines.filter((l) => only.includes(l.productId)) : lines;
    if (eligible.length === 0) {
        throw new PromotionError('PROMOTION_NOT_APPLICABLE', 'This promotion does not apply to anything in your cart.');
    }
    const eligibleSubtotal = sumLines(eligible);
    const value = D(cedi && promotion.discountType === 'FLAT' ? promotion.amountOffGhs : promotion.discountValue);
    let discount;
    if (promotion.discountType === 'PERCENT') {
        discount = eligibleSubtotal.times(value).dividedBy(100);
    } else if (promotion.discountType === 'FLAT') {
        discount = Prisma.Decimal.min(value, eligibleSubtotal);
    } else if (promotion.discountType === 'BUY_X_GET_Y') {
        const x = Number(promotion.buyQuantity);
        const y = Number(promotion.getQuantity);
        if (!(x >= 1 && y >= 1)) throw new PromotionError('PROMOTION_NOT_APPLICABLE', 'This promotion is not set up correctly.');
        const units = eligible.flatMap((l) => Array.from({ length: l.quantity }, () => l.unit));
        const free = Math.floor(units.length / (x + y)) * y;
        if (free === 0) {
            throw new PromotionError('PROMOTION_NOT_APPLICABLE', `Add ${x + y} eligible items to get ${y} free.`);
        }
        units.sort((a, b) => a.comparedTo(b));
        discount = units.slice(0, free).reduce((s, u) => s.plus(u), ZERO);
    } else {
        throw new PromotionError('PROMOTION_NOT_APPLICABLE', 'This promotion is not set up correctly.');
    }
    discount = Prisma.Decimal.min(discount, eligibleSubtotal).toDecimalPlaces(dpFor(currency), Prisma.Decimal.ROUND_HALF_UP);
    if (discount.lte(0)) throw new PromotionError('PROMOTION_NOT_APPLICABLE', 'This promotion gives no discount on your cart.');
    if (discount.gte(subtotal)) {
        throw new PromotionError('PROMOTION_TOTAL_TOO_LOW', 'This promotion would make the order free, which cannot be paid.');
    }
    return { subtotal, discount, total: subtotal.minus(discount) };
}

// ── Eligibility (dates, limits, customer) ────────────────────────────────────

const PROMOTION_ORDER_STATUSES_EXCLUDED_FROM_FIRST_TIME = ['CANCELLED'];

async function checkEligibility(db, promotion, { customerId, now = new Date(), excludeOrderId = null }) {
    if (!promotion.isActive) throw new PromotionError('PROMOTION_NOT_FOUND', 'This promotion code is not valid.', 404);
    if (new Date(promotion.startDate) > now) throw new PromotionError('PROMOTION_NOT_STARTED', 'This promotion has not started yet.');
    if (new Date(promotion.endDate) <= now) throw new PromotionError('PROMOTION_EXPIRED', 'This promotion has ended.');
    if (!hasUsesLeft(promotion)) throw new PromotionError('PROMOTION_LIMIT_REACHED', 'This promotion has been fully used.', 409);
    const notThis = excludeOrderId ? { NOT: { id: excludeOrderId } } : {};
    if (promotion.perCustomerLimit != null) {
        const used = await db.businessOrder.count({ where: { promotionId: promotion.id, customerId, ...notThis } });
        if (used >= Number(promotion.perCustomerLimit)) {
            throw new PromotionError('PROMOTION_CUSTOMER_LIMIT_REACHED', 'You have already used this promotion.', 409);
        }
    }
    if (promotion.scope === 'FIRST_TIME') {
        const earlier = await db.businessOrder.count({
            where: {
                businessProfileId: promotion.businessProfileId,
                customerId,
                status: { notIn: PROMOTION_ORDER_STATUSES_EXCLUDED_FROM_FIRST_TIME },
                ...notThis,
            },
        });
        if (earlier > 0) throw new PromotionError('PROMOTION_FIRST_ORDER_ONLY', 'This promotion is for your first order only.');
    }
}

// ── Checkout: choose before the order is written ─────────────────────────────

// Returns { promotion, discount, subtotal, total } or null (no code sent and
// no automatic promotion fits). Throws PromotionError when a sent code cannot
// be used. items carry the authoritative configured unit prices.
// With price offers the answer also has their `parts` and `prices` (priceOffersOn).
async function selectPromotion(prisma, { businessProfileId, customerId, code, items, onQuantityDeal, now = new Date(), excludeOrderId = null, currency = 'USDC' }) {
    const automaticOnes = () => prisma.businessPromotion.findMany({
        where: { ...runningWhere(businessProfileId, now), code: null },
    });
    if (code != null && String(code).trim() !== '') {
        const wanted = normalizeCode(code);
        const promotion = await prisma.businessPromotion.findFirst({
            where: { businessProfileId, code: wanted, isActive: true },
            orderBy: { createdAt: 'desc' },
        });
        if (!promotion) throw new PromotionError('PROMOTION_NOT_FOUND', 'This promotion code is not valid.', 404);
        await checkEligibility(prisma, promotion, { customerId, now, excludeOrderId });
        const chosen = { promotion, ...computeDiscount(promotion, items, { currency }) };
        const offers = currency === 'GHS' ? priceOffersOn(await automaticOnes(), items) : null;
        if (offers && offers.discount.gte(chosen.discount)) {
            throw new PromotionError('PROMOTION_BETTER_ALREADY', 'The offers in your basket already take off more than this code.', 409);
        }
        return chosen;
    }
    const automatic = await automaticOnes();
    if (currency === 'GHS' && onQuantityDeal) {
        const units = items.reduce((sum, item) => sum + Number(item.quantity), 0);
        const deals = automatic.filter(p => p.scope === 'MIN_QUANTITY' && p.buyQuantity > units)
            .sort((a, b) => a.buyQuantity - b.buyQuantity || Number(b.discountValue) - Number(a.discountValue));
        if (deals.length) onQuantityDeal({ minQuantity: deals[0].buyQuantity, percent: Number(deals[0].discountValue) });
    }
    let best = currency === 'GHS' ? priceOffersOn(automatic, items) : null;
    for (const promotion of automatic) {
        if (best && currency === 'GHS' && isPriceOffer(promotion)) continue;
        try {
            await checkEligibility(prisma, promotion, { customerId, now, excludeOrderId });
            const result = computeDiscount(promotion, items, { currency });
            if (!best || result.discount.gt(best.discount)) best = { promotion, ...result };
        } catch (err) {
            if (!(err instanceof PromotionError)) throw err;
        }
    }
    return best;
}

// ── Checkout: apply after the order is written ───────────────────────────────

// True when a store-rewards voucher is applied to (reserved for or used on) the
// order. A database without the store rewards columns, or a client without the
// model, answers false: promotions work exactly as before there.
async function orderHasRewardVoucher(db, orderId) {
    if (!db?.storeRewardGrant?.count) return false;
    try {
        return (await db.storeRewardGrant.count({ where: { reservedOrderId: orderId } })) > 0;
    } catch (err) {
        if (err && (err.code === 'P2021' || err.code === 'P2022')) return false;
        throw err;
    }
}

// The price offers on these lines as they stand now, or null.
async function readPriceOffers(db, { businessProfileId, items, now = new Date(), only = null }) {
    const running = await db.businessPromotion.findMany({
        where: { ...runningWhere(businessProfileId, now), code: null, ...(only ? { id: { in: only } } : {}) },
    });
    return priceOffersOn(running, items);
}

const offersAppliedOf = (chosen) => chosen.parts.map(({ promotion, discount }) => ({
    promotionId: promotion.id, name: promotion.name, discountGhs: discount.toFixed(GHS_DP),
}));

// One order is one use of each promotion it took, if there is a use left.
async function countUses(tx, chosen) {
    for (const { promotion } of [...(chosen.parts || [chosen])].sort((a, b) => (a.promotion.id < b.promotion.id ? -1 : 1))) {
        const counted = await tx.$executeRaw`
            UPDATE "BusinessPromotion"
            SET "usageCount" = "usageCount" + 1, "updatedAt" = NOW()
            WHERE id = ${promotion.id}
              AND ("usageLimit" IS NULL OR "usageCount" < "usageLimit")
        `;
        if (counted !== 1) throw new PromotionError('PROMOTION_LIMIT_REACHED', 'This promotion has been fully used.', 409);
    }
}

// The order fields of a new cedi order that takes the price offers from the
// start (POST /order), or null. The uses are counted by the caller, in the
// transaction that writes the order: countUses(tx, chosen).
async function priceOffersForNewOrder(tx, { businessProfileId, items }) {
    const chosen = await readPriceOffers(tx, { businessProfileId, items });
    return chosen && {
        chosen,
        fields: { amountGhs: chosen.total, promotionId: chosen.promotion.id, discountAmount: chosen.discount, offersApplied: offersAppliedOf(chosen) },
    };
}

const escrowFeePct = async (tx) => {
    const settings = await tx.globalSettings.findUnique({ where: { id: 1 }, select: { smartEscrowFeePct: true } });
    const pct = settings?.smartEscrowFeePct != null ? Number(settings.smartEscrowFeePct) : NaN;
    if (Number.isFinite(pct)) return pct;
    const fallback = require('./escrowService').SMART_ESCROW_FEE_PCT_DEFAULT;
    return Number.isFinite(fallback) ? fallback : 0.01;
};

// One transaction: lock the promotion row, re-check it, count the use only if
// the usage limit still allows it (conditional UPDATE), and reprice the
// unpaid order (and its DRAFT escrow and ticket). Throws PromotionError when
// the promotion can no longer be used; the caller decides what that means
// for the order. Returns the applied { promotionId, promotionCode,
// discountAmount, amountUsdc } as Decimal-safe strings.
//
// priceOfferIds: the price offers chosen for a cedi order, instead of one
// promotionId. Those still running are worked out again on the same lines.
async function applyPromotionToOrder(prisma, { order, promotionId, priceOfferIds = null, customerId, items, paymentMode, now = new Date() }) {
    const currency = order.currency === 'GHS' ? 'GHS' : 'USDC';
    if (order.currency != null && !['USDC', 'GHS'].includes(order.currency)) {
        throw new PromotionError('PROMOTION_CURRENCY_UNSUPPORTED', 'Promotions apply to USDC and cedi orders only.');
    }
    // A cedi order's escrow is created after its promotion step; one that
    // already has an escrow is not repriced here.
    if (currency === 'GHS' && order.escrowId) {
        throw new PromotionError('PROMOTION_ORDER_NOT_OPEN', 'The order can no longer be discounted.', 409);
    }
    return prisma.$transaction(async (tx) => {
        // One discount per order: a store-rewards voucher already applied to this
        // order owns its price, and a promotion repricing it from the lines would
        // wipe the voucher's discount while the voucher stayed spent.
        // The cedi total is read BEFORE the voucher check and carried into the order claim
        // below: a voucher applied in between changes the total, so the claim misses and
        // the promotion is refused instead of overwriting the voucher's discount.
        let seenGhs = null;
        if (currency === 'GHS' && typeof tx.businessOrder?.findUnique === 'function') {
            const cur = await tx.businessOrder.findUnique({ where: { id: order.id }, select: { amountGhs: true } });
            seenGhs = cur?.amountGhs ?? null;
        }
        if (await orderHasRewardVoucher(tx, order.id)) {
            throw new PromotionError('PROMOTION_ORDER_NOT_OPEN', 'The order already has a voucher applied.', 409);
        }
        let chosen;
        if (priceOfferIds) {
            await tx.$queryRaw`
                SELECT id FROM "BusinessPromotion"
                WHERE id = ANY(${priceOfferIds}) AND "businessProfileId" = ${order.businessProfileId}
                ORDER BY id FOR UPDATE
            `;
            chosen = await readPriceOffers(tx, { businessProfileId: order.businessProfileId, items, now, only: priceOfferIds });
            if (!chosen) throw new PromotionError('PROMOTION_EXPIRED', 'This promotion has ended.');
        } else {
            const locked = await tx.$queryRaw`
                SELECT id FROM "BusinessPromotion"
                WHERE id = ${promotionId} AND "businessProfileId" = ${order.businessProfileId}
                FOR UPDATE
            `;
            if (!locked.length) throw new PromotionError('PROMOTION_NOT_FOUND', 'This promotion code is not valid.', 404);
            const one = await tx.businessPromotion.findUnique({ where: { id: promotionId } });
            await checkEligibility(tx, one, { customerId, now, excludeOrderId: order.id });
            chosen = { promotion: one, ...computeDiscount(one, items, { currency }) };
        }
        const { promotion, discount, total } = chosen;
        await countUses(tx, chosen);

        const repriced = await tx.businessOrder.updateMany({
            where: { id: order.id, status: 'AWAITING_PAYMENT', promotionId: null,
                ...(currency === 'GHS' ? { OR: [{ discountAmount: null }, { discountAmount: 0 }] } : {}), ...(seenGhs !== null ? { amountGhs: seenGhs } : {}) },
            data: {
                ...(currency === 'GHS' ? { amountGhs: total } : { amountUsdc: total }),
                promotionId: promotion.id,
                promotionCode: promotion.code ?? null,
                discountAmount: discount,
                ...(chosen.parts ? { offersApplied: offersAppliedOf(chosen) } : {}),
            },
        });
        if (repriced.count !== 1) {
            throw new PromotionError('PROMOTION_ORDER_NOT_OPEN', 'The order can no longer be discounted.', 409);
        }

        // The product's revenue (totalRevenue, USDC) was counted at the full
        // line price when the order was written; take each discounted line's
        // share of the discount back off, so it counts what was charged.
        if (currency === 'USDC') {
            await takeDiscountOffRevenue(tx, promotion, items, discount);
        }

        let escrowFee = null;
        if (currency === 'USDC' && String(paymentMode || 'DIRECT').toUpperCase() === 'ESCROW' && order.escrowId) {
            const fee = total.times(await escrowFeePct(tx)).toDecimalPlaces(USDC_DP, Prisma.Decimal.ROUND_HALF_UP);
            const escrowRepriced = await tx.smartEscrow.updateMany({
                where: { id: order.escrowId, status: 'DRAFT' },
                data: { amountUsdc: total, feeUsdc: fee },
            });
            if (escrowRepriced.count !== 1) {
                throw new PromotionError('PROMOTION_ORDER_NOT_OPEN', 'The order was paid before the discount was applied.', 409);
            }
            escrowFee = fee;
            if (order.ticketId) {
                await tx.ticket.updateMany({ where: { id: order.ticketId }, data: { targetAmount: total } });
            }
        }

        return {
            currency,
            promotionId: promotion.id,
            promotionCode: promotion.code ?? null,
            discountAmount: discount.toString(),
            amountUsdc: currency === 'USDC' ? total.toString() : null,
            amountGhs: currency === 'GHS' ? total.toFixed(2) : null,
            escrowFeeUsdc: escrowFee == null ? null : escrowFee.toString(),
        };
    });
}

// Storefront cart checkout glue, called by
// routes/storefrontCheckoutIntegrityRoutes.js once the order exists and its
// line prices are final. `choice` is what selectPromotion returned before the
// order was written. Mutates and returns the order for the response, or
// returns { refusal } when an explicitly sent code could no longer be used
// (the unpaid order is then withdrawn). An automatic promotion that no
// longer fits is dropped silently: the order stands at its full price.
async function applyCheckoutPromotion(prisma, { order, choice, codeSent, customerId, items, paymentMode, logger }) {
    if (!choice || !order?.id) return { order };
    try {
        const applied = await applyPromotionToOrder(prisma, {
            order, promotionId: choice.promotion.id, priceOfferIds: choice.parts ? choice.parts.map((part) => part.promotion.id) : null,
            customerId, items, paymentMode,
        });
        if (applied.currency === 'GHS') order.amountGhs = applied.amountGhs;
        else order.amountUsdc = applied.amountUsdc;
        order.promotionId = applied.promotionId;
        order.promotionCode = applied.promotionCode;
        order.discountAmount = applied.discountAmount;
        if (order.escrow && applied.escrowFeeUsdc != null) {
            order.escrow.amountUsdc = applied.amountUsdc;
            order.escrow.feeUsdc = applied.escrowFeeUsdc;
        }
        return { order };
    } catch (err) {
        if (!(err instanceof PromotionError)) throw err;
        if (!codeSent) {
            logger?.info?.({ orderId: order.id, promotionId: choice.promotion.id, code: err.code }, 'Automatic promotion no longer applies; order kept at full price');
            return { order };
        }
        await withdrawUnpaidOrder(prisma, order);
        return { refusal: err };
    }
}

// A checkout whose explicitly sent code could not be applied after the order
// was written: the unpaid order (and its unfunded escrow) is withdrawn so the
// customer is never charged a price they did not agree to. Its idempotency
// key is released: a retry with the same key is a new checkout (and meets the
// same refusal), never a replay of the withdrawn order as a success.
//
// withPromotion: the promotion this request put on the order itself, when what
// it came to is not what the customer agreed to pay.
async function withdrawUnpaidOrder(prisma, order, { withPromotion = null } = {}) {
    await prisma.$transaction(async (tx) => {
        // promotionId null: an order a concurrent replay has just discounted
        // is the customer's agreed price and stays.
        const withdrawn = await tx.businessOrder.updateMany({
            where: { id: order.id, status: 'AWAITING_PAYMENT', promotionId: withPromotion },
            data: { status: 'CANCELLED', cancelledAt: new Date(), idempotencyKey: null, idempotencyRequestHash: null },
        });
        if (withdrawn.count === 1 && order.escrowId) {
            await tx.smartEscrow.updateMany({ where: { id: order.escrowId, status: 'DRAFT' }, data: { status: 'EXPIRED' } });
        }
    });
}

// The lines a committed order was charged for, as discount input: each
// line's own unit price (the server's price for the product and its chosen
// options, set when the order was written) and quantity. Lines with no USDC
// unit price (a cedi line) are left out; such an order is refused a promotion
// anyway (see applyPromotionToOrder).
function orderPromotionLines(order) {
    const cedi = order?.currency === 'GHS';
    return (order?.items || [])
        .filter((line) => line && line.productId && (cedi ? line.unitPriceGhs != null : line.unitPrice != null))
        .map((line) => ({
            productId: line.productId,
            unitPrice: cedi ? line.unitPriceGhs : line.unitPrice,
            quantity: Number(line.quantity),
        }));
}

// The discount spread over the lines it applies to, in proportion to each
// line's total; the last line takes the rounding remainder so the shares add
// up to the discount exactly. Each product's totalRevenue goes down by its
// share (never below what was added: the share is at most the line total).
async function takeDiscountOffRevenue(tx, promotion, items, discount) {
    const lines = cartLines(items, 'USDC');
    const only = promotion.applicableProductIds || [];
    const eligible = only.length ? lines.filter((l) => only.includes(l.productId)) : lines;
    const base = sumLines(eligible);
    if (eligible.length === 0 || base.lte(0) || D(discount).lte(0)) return;
    let left = D(discount);
    for (let i = 0; i < eligible.length; i += 1) {
        const line = eligible[i];
        const share = i === eligible.length - 1
            ? left
            : D(discount).times(line.total).dividedBy(base).toDecimalPlaces(USDC_DP, Prisma.Decimal.ROUND_DOWN);
        left = left.minus(share);
        if (share.lte(0)) continue;
        await tx.businessProduct.updateMany({
            where: { id: line.productId },
            data: { totalRevenue: { decrement: share } },
        });
    }
}

// A replayed checkout (same idempotency key, same request) whose order is
// still unpaid and carries no promotion: the first attempt wrote the order but
// its discount step did not finish (a database error answered 503 "retry
// safely"). Finish it now, priced from the order's own committed lines, so a
// retry never leaves the customer at full price for a code that was accepted.
// Returns { order } or { refusal } exactly like applyCheckoutPromotion.
async function completeReplayedPromotion(prisma, { order, code, customerId, paymentMode, logger }) {
    if (!order?.id || order.status !== 'AWAITING_PAYMENT' || order.promotionId) return { order };
    const codeSent = code != null && String(code).trim() !== '';
    const items = orderPromotionLines(order);
    let choice;
    try {
        choice = await selectPromotion(prisma, {
            businessProfileId: order.businessProfileId, customerId, code, items, excludeOrderId: order.id,
            currency: order.currency === 'GHS' ? 'GHS' : 'USDC',
        });
    } catch (err) {
        if (!(err instanceof PromotionError)) throw err;
        if (!codeSent) return { order };
        await withdrawUnpaidOrder(prisma, order);
        return { refusal: err };
    }
    return applyCheckoutPromotion(prisma, { order, choice, codeSent, customerId, items, paymentMode, logger });
}

module.exports = {
    orderPromotionLines,
    DISCOUNT_TYPES,
    SCOPES,
    PromotionError,
    promotionWriteData,
    assertPromotionReferences,
    publicPromotionView,
    ownerPromotionView,
    listActivePromotions,
    runningWhere,
    hasUsesLeft,
    usableIn,
    covers,
    isPriceOffer,
    priceOnOffer,
    priceOffersForNewOrder,
    countUses,
    computeDiscount,
    checkEligibility,
    selectPromotion,
    applyPromotionToOrder,
    applyCheckoutPromotion,
    completeReplayedPromotion,
    withdrawUnpaidOrder,
};
