'use strict';
// =============================================================================
// Retail cost prices in cedis (2026-12-08).
//
// Money is cedi first, and a merchant never sees USDC. What a product costs
// the business (BusinessProduct.costPriceGhs) and what a purchase order costs
// (PurchaseOrderItem.unitCostGhs / lineTotalGhs, PurchaseOrder.totalCostGhs)
// are entered and kept in cedis, as exact 2dp strings through the same
// parser the listing prices use (businessPriceService.parseGhsDecimal): a JS
// number, sub-pesewa precision or a negative amount is refused, never rounded.
//
// The USDC columns (costPrice, unitCost, lineTotal, totalCost) stay for rows
// written before. A cedi row leaves them at their defaults, where they mean
// nothing; nothing here converts between the two.
// =============================================================================

const {
    BusinessPriceError,
    parseGhsDecimal,
    toPesewas,
    pesewasToGhsString,
} = require('./businessPriceService');

class RetailCostError extends Error {
    constructor(code, message, field) {
        super(message);
        this.name = 'RetailCostError';
        this.code = code;
        this.field = field;
    }
}

/**
 * A cedi cost from a request: an exact 2dp string ("12.50"), 0 or more.
 * null or '' clears it (returns null). Anything else throws RetailCostError.
 * Returns the amount as a canonical 2dp string.
 */
function parseCostGhs(value, { field = 'costPriceGhs', label = 'Cost price' } = {}) {
    if (value === null || value === '') return null;
    try {
        return pesewasToGhsString(toPesewas(parseGhsDecimal(value, { field })));
    } catch (err) {
        if (!(err instanceof BusinessPriceError)) throw err;
        throw new RetailCostError(
            'INVALID_COST_GHS',
            `${label} must be an amount in cedis of 0 or more, sent as text with at most two decimal places (for example "12.50").`,
            field,
        );
    }
}

/** True when a purchase order request is a cedi one: any line carries unitCostGhs. */
const isCediOrder = (items) => Array.isArray(items) && items.some(
    (item) => item && typeof item === 'object' && item.unitCostGhs !== undefined,
);

/**
 * The lines and total of a cedi purchase order, in exact pesewas.
 * Every line needs a name, a whole quantity of 1 or more and a cedi unit cost.
 * Returns { items, totalCost, totalCostGhs } ready for prisma create, with the
 * USDC columns at 0.
 */
function buildCediPurchaseOrder(items) {
    let total = 0n;
    const lines = items.map((item, i) => {
        const n = i + 1;
        const productName = typeof item?.productName === 'string' ? item.productName.trim() : '';
        if (!productName) {
            throw new RetailCostError('INVALID_PO_LINE', `Line ${n} needs a product name.`, `items[${i}].productName`);
        }
        const quantity = Number(item.quantity);
        if (!Number.isInteger(quantity) || quantity < 1) {
            throw new RetailCostError('INVALID_PO_LINE', `Line ${n} needs a whole quantity of 1 or more.`, `items[${i}].quantity`);
        }
        if (item.unitCostGhs === undefined || item.unitCostGhs === null || item.unitCostGhs === '') {
            throw new RetailCostError('INVALID_COST_GHS', `Line ${n} needs a unit cost in cedis.`, `items[${i}].unitCostGhs`);
        }
        const unitCostGhs = parseCostGhs(item.unitCostGhs, { field: `items[${i}].unitCostGhs`, label: `Line ${n}'s unit cost` });
        const linePesewas = toPesewas(unitCostGhs) * BigInt(quantity);
        total += linePesewas;
        return {
            productId: item.productId || null,
            productName,
            sku: item.sku || null,
            quantity,
            unitCost: 0,
            lineTotal: 0,
            unitCostGhs,
            lineTotalGhs: pesewasToGhsString(linePesewas),
        };
    });
    return { items: lines, totalCost: 0, totalCostGhs: pesewasToGhsString(total) };
}

module.exports = {
    RetailCostError,
    parseCostGhs,
    isCediOrder,
    buildCediPurchaseOrder,
};
