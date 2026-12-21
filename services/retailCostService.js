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

/**
 * True when a purchase order request is a cedi one: any line carries
 * unitCostGhs. A line ordered in packs is always a cedi line, so a pack size
 * sent with an older USDC order is refused, never dropped.
 */
const isCediOrder = (items) => Array.isArray(items) && items.some(
    (item) => item && typeof item === 'object' && (item.unitCostGhs !== undefined || hasPack(item)),
);

// ── Packs ────────────────────────────────────────────────────────────────────
// A line may be ordered in packs: quantity 5 with unitsPerPack 24 is 5 packs,
// 120 units. unitCostGhs is then the cost of one pack, so the line total stays
// exact (a unit cost worked out from a pack often is not a whole pesewa).

/** The most units one pack line may bring in; well inside the stock column. */
const MAX_PACK_LINE_UNITS = 1000000;

const hasPack = (item) => item.unitsPerPack !== undefined && item.unitsPerPack !== null;

/** How many single units a purchase order line is. */
const unitsOf = (item) => item.quantity * (item.unitsPerPack ?? 1);

/** The pack size of a requested line, or null for a line in single units. */
function parseUnitsPerPack(item, quantity, i) {
    if (!hasPack(item)) return null;
    const size = item.unitsPerPack;
    const refuse = (message) => { throw new RetailCostError('INVALID_PO_PACK', message, `items[${i}].unitsPerPack`); };
    if (!Number.isInteger(size) || size < 2) refuse(`Line ${i + 1} needs a pack size that is a whole number of 2 or more.`);
    if (quantity * size > MAX_PACK_LINE_UNITS) refuse(`Line ${i + 1} is more than ${MAX_PACK_LINE_UNITS.toLocaleString('en-GB')} units. Check the packs and the pack size.`);
    return size;
}

/**
 * The lines and total of a cedi purchase order, in exact pesewas.
 * Every line needs a name, a whole quantity of 1 or more and a cedi unit cost
 * (of one pack, on a line with unitsPerPack).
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
        const unitsPerPack = parseUnitsPerPack(item, quantity, i);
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
            ...(unitsPerPack ? { unitsPerPack } : {}),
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
    unitsOf,
};
