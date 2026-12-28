'use strict';

// =============================================================================
// What the public sees when a tracked product runs out (owner decision,
// 2026-12-07).
//
// Stock tracking is per product: BusinessProduct.stockQty NULL means "not
// tracked" (never refused, never counted down); a number means tracked. A
// product starts untracked until the owner enters a count.
//
// For a tracked product the owner chooses what happens at zero, in
// BusinessProduct.outOfStockDisplay:
//   SHOW_SOLD_OUT (default) - it stays on the shelf, flagged soldOut: true,
//                             and checkout refuses it (INSUFFICIENT_STOCK).
//   HIDE                    - it leaves the public shelf until stock returns.
//
// The public product reads (storefront products, the menu, the business's
// product list and the marketplace business page) filter with
// shelfVisibleWhere() and flag with isSoldOut().
// =============================================================================

const OUT_OF_STOCK_DISPLAY = Object.freeze(['SHOW_SOLD_OUT', 'HIDE']);
const DEFAULT_OUT_OF_STOCK_DISPLAY = 'SHOW_SOLD_OUT';

const MAX_STOCK_QTY = 1_000_000;

// A Prisma condition, to go inside an AND list: the product is on the public
// shelf unless it is tracked, at or below zero, and set to HIDE. Written as an
// OR of positive cases on purpose: NOT (HIDE AND stockQty <= 0) would also
// drop untracked HIDE products, because stockQty <= 0 is NULL for them in SQL.
function shelfVisibleWhere() {
    return {
        OR: [
            { outOfStockDisplay: { not: 'HIDE' } },
            { stockQty: null },
            { stockQty: { gt: 0 } },
        ],
    };
}

// Prisma condition: tracked products that have stock, plus untracked ones.
function inStockWhere() {
    return { OR: [{ stockQty: null }, { stockQty: { gt: 0 } }] };
}

function isOutOfStock(product) {
    if (!product) return false;
    const qty = product.stockQty;
    return qty !== null && qty !== undefined && Number(qty) <= 0;
}

// Sold out for the customer: the kitchen marked it unavailable, or tracked
// stock has run out.
function isSoldOut(product) {
    if (!product) return false;
    return product.isAvailable === false || isOutOfStock(product);
}

// ── What a customer is told about stock ─────────────────────────────────────
// Every public product read adds these fields beside soldOut:
//   stockState  'UNTRACKED' - the owner does not count it; nothing is said
//               'IN_STOCK'  - counted, more than PUBLIC_LOW_STOCK_MAX left
//               'LOW'       - counted, 1..PUBLIC_LOW_STOCK_MAX left
//               'SOLD_OUT'  - counted at zero, or marked unavailable
//   stockLeft   the exact count, only when LOW ("only 2 left"); otherwise null
//   stockBySize each size when the owner counts by size (services/sizeStock), in
//               the order they are sold in: [{ name, soldOut, left }], with
//               `left` said only when it is low. Otherwise null.
//   restockExpected / restockEta
//               only when SOLD_OUT: true when the business has a submitted
//               purchase order for it that has not arrived ("back soon"), and
//               the order's expected date (YYYY-MM-DD) when it is today or
//               later; null otherwise. Never guessed.
// The public cap is fixed, not the owner's reorder alert level
// (lowStockThreshold, which stays private).
const PUBLIC_LOW_STOCK_MAX = 5;

function stockState(product) {
    if (!product) return 'UNTRACKED';
    if (product.isAvailable === false) return 'SOLD_OUT';
    const qty = product.stockQty;
    if (qty === null || qty === undefined) return 'UNTRACKED';
    const n = Number(qty);
    if (n <= 0) return 'SOLD_OUT';
    if (n <= PUBLIC_LOW_STOCK_MAX) return 'LOW';
    return 'IN_STOCK';
}

// What the merchant sees on their own product list, decided once by the
// server so the portal, the till and the app cannot disagree. The alert level
// is the owner's lowStockThreshold (0 means only when it is gone), or the fixed 5
// the low-stock report has always used when none is set.
//   stockLevel  'UNTRACKED' (not counted) | 'OUT' (0 or below) |
//               'LOW' (at or under the alert level) | 'OK'
//   lowStockAt  the effective alert level (a whole number)
// Never returned on a public read.
const DEFAULT_LOW_STOCK_AT = 5;

const lowStockAtOf = (product) => {
    const level = product ? product.lowStockThreshold : null;
    return Number.isInteger(level) && level >= 0 ? level : DEFAULT_LOW_STOCK_AT;
};

function merchantStockFields(product) {
    const lowStockAt = lowStockAtOf(product);
    const qty = product ? product.stockQty : null;
    let stockLevel = 'UNTRACKED';
    if (qty !== null && qty !== undefined) {
        const n = Number(qty);
        if (n <= 0) stockLevel = 'OUT';
        else if (n <= lowStockAt) stockLevel = 'LOW';
        else stockLevel = 'OK';
    }
    return { stockLevel, lowStockAt };
}

// Asked for here, because services/sizeStock reads this file.
function publicSizes(product) {
    const sizes = require('./sizeStock').sizeList(product);
    return sizes && sizes.map(({ name, left }) => ({
        name, soldOut: product.isAvailable === false || left <= 0, left: left > 0 && left <= PUBLIC_LOW_STOCK_MAX ? left : null,
    }));
}

function publicStockFields(product, restockByProduct) {
    const state = stockState(product);
    const stockBySize = publicSizes(product);
    const restock = state === 'SOLD_OUT' && restockByProduct ? restockByProduct.get(product.id) : null;
    return {
        soldOut: isSoldOut(product),
        stockState: state,
        stockLeft: state === 'LOW' ? Number(product.stockQty) : null,
        stockBySize,
        // The same option name can occur in more than one variant group.
        ...(stockBySize && { countedGroup: require('./sizeStock').sizesOf(product).group }),
        // null when the purchase-order read failed: unknown, not "no".
        restockExpected: state === 'SOLD_OUT' && restockByProduct ? Boolean(restock) : null,
        restockEta: restock && restock.eta ? restock.eta : null,
    };
}

// Sold-out products that have stock on the way: a SUBMITTED purchase order
// (not received, not cancelled) with a line for the product. Map of
// productId -> { eta: 'YYYY-MM-DD' | null }, the earliest expected date that
// is today or later. One query for the whole page. Public reads call it
// through restockFor, which never lets it take the shelf down.
async function restockByProduct(prisma, products, now = new Date()) {
    const ids = [...new Set((products || [])
        .filter(p => p && stockState(p) === 'SOLD_OUT')
        .map(p => p.id))];
    const out = new Map();
    if (ids.length === 0 || !prisma?.purchaseOrderItem?.findMany) return out;
    const today = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
    const lines = await prisma.purchaseOrderItem.findMany({
        where: { productId: { in: ids }, purchaseOrder: { status: 'SUBMITTED' } },
        select: { productId: true, quantity: true, receivedQty: true, purchaseOrder: { select: { expectedDate: true } } },
    });
    for (const line of lines) {
        if (Number(line.receivedQty || 0) >= Number(line.quantity || 0)) continue;
        const when = line.purchaseOrder?.expectedDate ? new Date(line.purchaseOrder.expectedDate) : null;
        const eta = when && when >= today ? when.toISOString().slice(0, 10) : null;
        const prev = out.get(line.productId);
        if (!prev) out.set(line.productId, { eta });
        else if (eta && (!prev.eta || eta < prev.eta)) prev.eta = eta;
    }
    return out;
}

// Best-effort wrapper for public reads: a failed purchase-order read answers
// null, and publicStockFields then sends restockExpected null (unknown), not
// false.
//
// It first counts the units others may take over (services/itemHold) as in
// stock on these rows, so an item somebody left unpaid is offered again.
async function restockFor(prisma, products, logger) {
    await require('./itemHold').countTakeable(prisma, products, PUBLIC_LOW_STOCK_MAX);
    try {
        return await restockByProduct(prisma, products);
    } catch (err) {
        logger?.warn?.({ err }, 'restock lookup failed; shelf served without back-soon hints');
        return null;
    }
}

// Owner input for the stock settings. Returns { data } or { error }.
// stockQty: null turns tracking off; a whole number 0..MAX turns it on.
function cleanStockSettings({ stockQty, outOfStockDisplay } = {}) {
    const data = {};
    if (stockQty !== undefined) {
        if (stockQty === null) {
            data.stockQty = null;
        } else {
            const n = typeof stockQty === 'string' && stockQty.trim() !== '' ? Number(stockQty) : stockQty;
            if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_STOCK_QTY) {
                return { error: `stockQty must be null (not tracked) or a whole number from 0 to ${MAX_STOCK_QTY}.` };
            }
            data.stockQty = n;
        }
    }
    if (outOfStockDisplay !== undefined) {
        if (!OUT_OF_STOCK_DISPLAY.includes(outOfStockDisplay)) {
            return { error: `outOfStockDisplay must be one of: ${OUT_OF_STOCK_DISPLAY.join(', ')}.` };
        }
        data.outOfStockDisplay = outOfStockDisplay;
    }
    return { data };
}

module.exports = {
    OUT_OF_STOCK_DISPLAY,
    DEFAULT_OUT_OF_STOCK_DISPLAY,
    MAX_STOCK_QTY,
    shelfVisibleWhere,
    inStockWhere,
    isOutOfStock,
    isSoldOut,
    cleanStockSettings,
    PUBLIC_LOW_STOCK_MAX,
    stockState,
    publicStockFields,
    merchantStockFields,
    lowStockAtOf,
    DEFAULT_LOW_STOCK_AT,
    restockByProduct,
    restockFor,
};
