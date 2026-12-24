// services/marketplace/thingState.js
// =============================================================================
// What a person can do with a thing right now, in one word:
//
//   CAN_BUY       it can be bought
//   LAST_ONES     it can be bought and few are left (`left`: 1 to 5)
//   SOLD_OUT      counted stock is at zero, or the shop marked it sold out
//   KEPT          everything left is held by other buyers, until `keptUntil`
//   NOT_NOW       its part of the menu is not served at this hour
//                 (`servedFrom` / `servedUntil`, "HH:MM", Ghana time)
//   NOT_FOR_SALE  taken down, no price, or the shop is closed to customers
//
// The stock words come from services/productStockDisplay, the holds from
// services/marketplace/itemHold. Checkout decides again when the person buys.
// =============================================================================
'use strict';

const { stockState } = require('../productStockDisplay');

const STATES = Object.freeze(['CAN_BUY', 'LAST_ONES', 'SOLD_OUT', 'KEPT', 'NOT_NOW', 'NOT_FOR_SALE']);

const answer = (code, extra = {}) => ({
    code, canBuy: code === 'CAN_BUY' || code === 'LAST_ONES', left: null, keptUntil: null, servedFrom: null, servedUntil: null, ...extra,
});

/**
 * @param product  { isAvailable, stockQty }
 * @param options  onSale: the shop and the thing are open to customers and priced
 *                 served: its section is being served now
 *                 window: { from, to } of the section
 *                 kept:   { until } from itemHold, or undefined
 */
function thingState(product, { onSale = true, served = true, window = null, kept = null } = {}) {
    if (!onSale) return answer('NOT_FOR_SALE');
    const stock = stockState(product);
    if (stock === 'SOLD_OUT') return answer('SOLD_OUT');
    if (!served) return answer('NOT_NOW', { servedFrom: window?.from ?? null, servedUntil: window?.to ?? null });
    if (kept) return answer('KEPT', { keptUntil: kept.until instanceof Date ? kept.until.toISOString() : null });
    if (stock === 'LOW') return answer('LAST_ONES', { left: Number(product.stockQty), servedUntil: window?.to ?? null });
    return answer('CAN_BUY', { servedUntil: window?.to ?? null });
}

module.exports = { STATES, thingState };
