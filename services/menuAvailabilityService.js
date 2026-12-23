'use strict';

// =============================================================================
// Menu availability: sold-out dishes and section serving windows.
//
// Two rules decide whether a customer may order a dish right now:
//
//   1. Sold out. The kitchen's 86 toggle (restaurantOpsService.toggleItem86)
//      sets BusinessProduct.isAvailable = false. The public menu still shows
//      the dish, flagged `soldOut: true`; ordering it is refused with
//      ITEM_SOLD_OUT. A deleted or deactivated product (isActive = false)
//      stays hidden and is answered as "not available", as before.
//
//   2. Serving window. CatalogSection.availableFrom / availableTo are local
//      "HH:mm" strings in Africa/Accra time. A dish in a section outside its
//      window is refused with ITEM_OUTSIDE_SERVING_HOURS. A dish in no
//      section, or in a section with no window, is never limited by time.
//
// Window semantics match services/marketplace/discoveryService.js
// (sectionWindowOpen), so browse and order agree: both ends inclusive, a
// window with from > to runs across midnight, a half window is open-from or
// open-until, and a malformed string fails closed.
// =============================================================================

const { _internal: { sectionWindowOpen, parseHHMM } } = require('./marketplace/discoveryService');
const { isOutOfStock } = require('./productStockDisplay');

const SERVING_TIME_ZONE = 'Africa/Accra';

// Minutes since local midnight in Accra. Ghana is UTC+0 with no DST, but the
// zone is named rather than assumed so the rule stays right if that changes.
function accraMinutesNow(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: SERVING_TIME_ZONE,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value);
    return hour * 60 + minute;
}

// Is this section serving right now? A missing section has no window.
function sectionAvailableNow(section, now = new Date()) {
    return sectionWindowOpen(section || null, accraMinutesNow(now));
}

// A window value as written by the business: null/'' clears it, anything else
// must be a strict "HH:mm". Returns { value } or { error }.
function normalizeWindowValue(value) {
    if (value === undefined) return { value: undefined };
    if (value === null || (typeof value === 'string' && value.trim() === '')) return { value: null };
    if (parseHHMM(value) == null) return { error: 'Serving times must be written as HH:mm (00:00 to 23:59).' };
    return { value: String(value).trim() };
}

class OrderAvailabilityError extends Error {
    constructor(code, message, productIds) {
        super(message);
        this.code = code;
        this.status = 409;
        this.productIds = productIds;
    }
}

// Checks every requested product of one business. Products that do not exist,
// belong elsewhere or are deactivated are ignored here: the caller's own
// lookup already answers those as "not available". Returns null when all the
// found products may be ordered now, otherwise an OrderAvailabilityError
// (not thrown) naming the products concerned. Sold out is reported before the
// serving window.
//
// refuseOutOfStock also refuses tracked stock at zero (INSUFFICIENT_STOCK),
// which the menu shows as sold out too. It is for orders that hold no stock (a
// tab line, a ticket order); the storefront checks quantities itself
// (services/storefrontCheckoutLines).
async function findOrderRefusal(db, { businessProfileId, productIds, now = new Date(), refuseOutOfStock = false, requireActive = false }) {
    const ids = [...new Set((productIds || []).filter(Boolean).map(String))];
    if (ids.length === 0) return null;
    const rows = await db.businessProduct.findMany({
        where: { id: { in: ids }, businessProfileId, isActive: true },
        select: {
            id: true,
            isAvailable: true,
            stockQty: true,
            catalogSection: { select: { isActive: true, availableFrom: true, availableTo: true } },
        },
    });
    // A product can disappear or be deactivated after the initial lookup.
    if (requireActive && rows.length !== ids.length) {
        const active = new Set(rows.map((row) => row.id));
        return new OrderAvailabilityError(
            'ITEM_UNAVAILABLE', 'An item is no longer available.', ids.filter((id) => !active.has(id)),
        );
    }
    const soldOut = rows.filter((p) => p.isAvailable === false).map((p) => p.id);
    if (soldOut.length > 0) {
        return new OrderAvailabilityError(
            'ITEM_SOLD_OUT',
            soldOut.length === 1 ? 'This item is sold out right now.' : 'Some items are sold out right now.',
            soldOut,
        );
    }
    const outOfStock = refuseOutOfStock ? rows.filter(isOutOfStock).map((p) => p.id) : [];
    if (outOfStock.length > 0) {
        return new OrderAvailabilityError(
            'INSUFFICIENT_STOCK',
            outOfStock.length === 1 ? 'This item is out of stock right now.' : 'Some items are out of stock right now.',
            outOfStock,
        );
    }
    const minutes = accraMinutesNow(now);
    const closed = rows
        .filter((p) => p.catalogSection && !sectionWindowOpen(p.catalogSection, minutes))
        .map((p) => p.id);
    if (closed.length > 0) {
        return new OrderAvailabilityError(
            'ITEM_OUTSIDE_SERVING_HOURS',
            closed.length === 1
                ? 'This item is not being served at this time of day.'
                : 'Some items are not being served at this time of day.',
            closed,
        );
    }
    return null;
}

// Locks the requested dishes' rows (always in id order, so two carts cannot
// deadlock on each other) until the caller's transaction ends. Marking a dish
// sold out updates that row, so it either committed before the lock, and the
// next read here sees it, or it waits until this order is written.
//   'UPDATE' for a caller that goes on to write the product (order counts, the
//            stock hold); 'SHARE' for one that only reads it (a tab line).
const PRODUCT_LOCKS = Object.freeze({ UPDATE: 'FOR UPDATE', SHARE: 'FOR SHARE' });
async function lockProductsForOrder(tx, { businessProfileId, productIds, lock }) {
    const clause = PRODUCT_LOCKS[lock];
    if (!clause) throw new Error('lock must be UPDATE or SHARE.');
    const ids = [...new Set((productIds || []).filter(Boolean).map(String))].sort();
    if (ids.length === 0) return;
    await tx.$queryRawUnsafe(
        `SELECT "id" FROM "BusinessProduct" WHERE "id" = ANY($1::text[]) AND "businessProfileId" = $2 ORDER BY "id" ${clause}`,
        ids, businessProfileId,
    );
}

// findOrderRefusal as the final word: call it inside the transaction that
// writes the order, before the write. A check made earlier in the request can
// be out of date by the time the order is written.
async function findOrderRefusalLocked(tx, { businessProfileId, productIds, lock, now, refuseOutOfStock }) {
    await lockProductsForOrder(tx, { businessProfileId, productIds, lock });
    return findOrderRefusal(tx, { businessProfileId, productIds, now, refuseOutOfStock, requireActive: true });
}

// Express helper: answers the refusal and returns true, or returns false.
function sendOrderRefusal(res, refusal) {
    if (!refusal) return false;
    res.status(refusal.status).json({
        success: false,
        code: refusal.code,
        message: refusal.message,
        productIds: refusal.productIds,
    });
    return true;
}

module.exports = {
    SERVING_TIME_ZONE,
    accraMinutesNow,
    sectionAvailableNow,
    normalizeWindowValue,
    findOrderRefusal,
    lockProductsForOrder,
    findOrderRefusalLocked,
    sendOrderRefusal,
    OrderAvailabilityError,
};
