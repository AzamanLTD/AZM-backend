'use strict';

// =============================================================================
// Business promotions: what a business may write, what customers may read,
// and how a promotion is applied to a storefront cart checkout.
//
// The BusinessPromotion model (prisma/schema.prisma) supports:
//   discountType  PERCENT      discountValue is a percent, 0 < v <= 100
//                 FLAT         discountValue is a USDC amount off
//                 BUY_X_GET_Y  buy buyQuantity, get getQuantity free (the
//                              cheapest eligible units are the free ones)
//   scope         ORDER        every line of the order is eligible
//                 PRODUCT      only lines in applicableProductIds
//                 FIRST_TIME   only a customer's first order with the business
//                 MIN_SPEND    only when the order subtotal reaches minSpendUsdc
//   applicableProductIds  narrows the eligible lines under any scope (empty =
//                 all products; PRODUCT scope requires at least one)
//   minSpendUsdc  a minimum order subtotal under any scope
//   startDate/endDate, usageLimit (all customers), perCustomerLimit
//   code          null = automatic: applied without a code when it is the
//                 best automatic promotion for the cart
//
// Rules chosen here (the model says nothing about them):
//   • One promotion per order; promotions never stack. A sent code is the
//     only promotion considered; with no code, the automatic promotion giving
//     the largest discount is applied, if any.
//   • The model's FLAT value and minSpendUsdc are USDC amounts. A cedi cart
//     (currency 'GHS') takes the promotions that need no amount of money:
//     PERCENT and BUY_X_GET_Y without a minimum spend. A FLAT or minimum-
//     spend promotion is not applied to a cedi cart
//     (PROMOTION_CURRENCY_UNSUPPORTED); nothing is converted. A cedi discount
//     is rounded half-up to the pesewa.
//   • The discount is computed with exact decimals on the authoritative
//     configured line prices, rounded half-up to 6 places (USDC precision),
//     and never exceeds the eligible subtotal. A promotion that would make
//     the order free is refused (PROMOTION_TOTAL_TOO_LOW): a zero-amount
//     order has no payment to collect.
//   • A usage is one order. Cancelled orders still count, so a customer
//     cannot cancel and reuse a single-use code (usageCount is never given
//     back).
//   • The single-item POST /order route and dine-in tabs do not take
//     promotions.
// =============================================================================

const { Prisma } = require('@prisma/client');

const D = (v) => new Prisma.Decimal(String(v));
const ZERO = D(0);
const USDC_DP = 6;

const DISCOUNT_TYPES = ['PERCENT', 'FLAT', 'BUY_X_GET_Y'];
const SCOPES = ['ORDER', 'PRODUCT', 'FIRST_TIME', 'MIN_SPEND'];
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,49}$/;
const DECIMAL_RE = /^\d{1,12}(\.\d{1,8})?$/;
// discountValue is Decimal(10, 4): at most 6 whole digits and 4 decimals. A
// wider value would overflow the column (a 500) or be rounded silently.
const DISCOUNT_VALUE_RE = /^\d{1,6}(\.\d{1,4})?$/;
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
    if (has('discountValue') || !partial) {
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
    const value = D(merged.discountValue ?? 0);
    if (merged.discountType === 'PERCENT' && (value.lte(0) || value.gt(100))) {
        throw new PromotionError('INVALID_PROMOTION', 'A percent discount must be more than 0 and at most 100.', 400);
    }
    if (merged.discountType === 'FLAT' && value.lte(0)) {
        throw new PromotionError('INVALID_PROMOTION', 'A flat discount must be more than 0.', 400);
    }
    if (merged.discountType === 'BUY_X_GET_Y' && (!merged.buyQuantity || !merged.getQuantity)) {
        throw new PromotionError('INVALID_PROMOTION', 'Buy X get Y needs buyQuantity and getQuantity.', 400);
    }
    if (merged.scope === 'PRODUCT' && !(merged.applicableProductIds || []).length) {
        throw new PromotionError('INVALID_PROMOTION', 'A product promotion needs at least one product in applicableProductIds.', 400);
    }
    if (merged.scope === 'MIN_SPEND' && (merged.minSpendUsdc == null || D(merged.minSpendUsdc).lte(0))) {
        throw new PromotionError('INVALID_PROMOTION', 'A minimum-spend promotion needs minSpendUsdc above 0.', 400);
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

// What a customer may see. Usage counts, total usage limits and the
// business's notes are not published.
function publicPromotionView(p) {
    return {
        id: p.id,
        name: p.name,
        code: p.code ?? null,
        automatic: p.code == null,
        discountType: p.discountType,
        discountValue: decimalText(p.discountValue),
        buyQuantity: p.buyQuantity ?? null,
        getQuantity: p.getQuantity ?? null,
        scope: p.scope,
        minSpendUsdc: decimalText(p.minSpendUsdc),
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

// Returns the discount (Decimal) or throws PromotionError. Does not look at
// dates, limits or the customer: see checkEligibility.
function computeDiscount(promotion, items, { currency = 'USDC' } = {}) {
    if (currency === 'GHS' && (promotion.discountType === 'FLAT' || promotion.minSpendUsdc != null)) {
        throw new PromotionError('PROMOTION_CURRENCY_UNSUPPORTED', 'This promotion cannot be used on a cedi order.');
    }
    const lines = cartLines(items, currency);
    const subtotal = sumLines(lines);
    if (promotion.minSpendUsdc != null && subtotal.lt(D(promotion.minSpendUsdc))) {
        throw new PromotionError('PROMOTION_MIN_SPEND_NOT_MET', `This promotion needs an order of at least ${D(promotion.minSpendUsdc).toString()} USDC.`);
    }
    const only = promotion.applicableProductIds || [];
    const eligible = only.length ? lines.filter((l) => only.includes(l.productId)) : lines;
    if (eligible.length === 0) {
        throw new PromotionError('PROMOTION_NOT_APPLICABLE', 'This promotion does not apply to anything in your cart.');
    }
    const eligibleSubtotal = sumLines(eligible);
    const value = D(promotion.discountValue);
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
async function selectPromotion(prisma, { businessProfileId, customerId, code, items, now = new Date(), excludeOrderId = null, currency = 'USDC' }) {
    if (code != null && String(code).trim() !== '') {
        const wanted = normalizeCode(code);
        const promotion = await prisma.businessPromotion.findFirst({
            where: { businessProfileId, code: wanted, isActive: true },
            orderBy: { createdAt: 'desc' },
        });
        if (!promotion) throw new PromotionError('PROMOTION_NOT_FOUND', 'This promotion code is not valid.', 404);
        await checkEligibility(prisma, promotion, { customerId, now, excludeOrderId });
        return { promotion, ...computeDiscount(promotion, items, { currency }) };
    }
    const automatic = await prisma.businessPromotion.findMany({
        where: { ...runningWhere(businessProfileId, now), code: null },
    });
    let best = null;
    for (const promotion of automatic) {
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
async function applyPromotionToOrder(prisma, { order, promotionId, customerId, items, paymentMode, now = new Date() }) {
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
        const locked = await tx.$queryRaw`
            SELECT id FROM "BusinessPromotion"
            WHERE id = ${promotionId} AND "businessProfileId" = ${order.businessProfileId}
            FOR UPDATE
        `;
        if (!locked.length) throw new PromotionError('PROMOTION_NOT_FOUND', 'This promotion code is not valid.', 404);
        const promotion = await tx.businessPromotion.findUnique({ where: { id: promotionId } });
        await checkEligibility(tx, promotion, { customerId, now, excludeOrderId: order.id });
        const { discount, total } = computeDiscount(promotion, items, { currency });

        const counted = await tx.$executeRaw`
            UPDATE "BusinessPromotion"
            SET "usageCount" = "usageCount" + 1, "updatedAt" = NOW()
            WHERE id = ${promotionId}
              AND ("usageLimit" IS NULL OR "usageCount" < "usageLimit")
        `;
        if (counted !== 1) throw new PromotionError('PROMOTION_LIMIT_REACHED', 'This promotion has been fully used.', 409);

        const repriced = await tx.businessOrder.updateMany({
            where: { id: order.id, status: 'AWAITING_PAYMENT', promotionId: null, ...(seenGhs !== null ? { amountGhs: seenGhs } : {}) },
            data: {
                ...(currency === 'GHS' ? { amountGhs: total } : { amountUsdc: total }),
                promotionId: promotion.id,
                promotionCode: promotion.code ?? null,
                discountAmount: discount,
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
            order, promotionId: choice.promotion.id, customerId, items, paymentMode,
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
async function withdrawUnpaidOrder(prisma, order) {
    await prisma.$transaction(async (tx) => {
        // promotionId null: an order a concurrent replay has just discounted
        // is the customer's agreed price and stays.
        const withdrawn = await tx.businessOrder.updateMany({
            where: { id: order.id, status: 'AWAITING_PAYMENT', promotionId: null },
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
    listActivePromotions,
    computeDiscount,
    checkEligibility,
    selectPromotion,
    applyPromotionToOrder,
    applyCheckoutPromotion,
    completeReplayedPromotion,
    withdrawUnpaidOrder,
};
