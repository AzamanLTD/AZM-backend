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
};
