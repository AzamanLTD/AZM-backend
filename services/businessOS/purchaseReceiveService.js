'use strict';

// =============================================================================
// A supplier's order arrives: its goods go on the shelf, once, with a line in the
// stock history, all in the caller's transaction.
//
// A product counted by size needs to be told which sizes came: `sizes` is
// { <line id>: { S: 3, M: 2 } }, adding up to the units of that line. Without it
// nothing is received, because nobody could say later where the units went.
// =============================================================================

const stockMovements = require('./stockMovementService');
const { unitsOf } = require('../retailCostService');
const { sizesOf, changeSize } = require('../sizeStock');

const refuse = (statusCode, code, message) => { throw Object.assign(new Error(message), { statusCode, code }); };

/** What came of each size of one line, as [[size, units]]. */
function sizesOfLine(product, units, sent) {
    const names = Object.keys(sizesOf(product).left);
    const came = Object.entries(sent && typeof sent === 'object' && !Array.isArray(sent) ? sent : {}).filter(([, n]) => n !== 0);
    if (came.some(([size, n]) => !names.includes(size) || !Number.isInteger(n) || n < 0) || came.reduce((sum, [, n]) => sum + n, 0) !== units) {
        refuse(409, 'SIZES_REQUIRED', `Say how many of each size of ${product.name} came: ${names.join(', ')}. Together ${units}.`);
    }
    return came;
}

async function receivePurchaseOrder(tx, { businessProfileId, id, data, sizes = {}, actor, ipAddress }) {
    // CAS: only the first receiver flips an open PO to RECEIVED. Open
    // only, so a receive can never overtake a cancellation that landed
    // after the caller's own check.
    const claimed = await tx.purchaseOrder.updateMany({ where: { id, businessProfileId, status: { in: ['DRAFT', 'SUBMITTED'] } }, data });
    if (claimed.count !== 1) {
        const now = await tx.purchaseOrder.findFirst({ where: { id, businessProfileId }, select: { status: true } });
        throw new Error(now?.status === 'CANCELLED'
            ? 'Purchase order was cancelled. No stock was added.'
            : 'Purchase order already received.');
    }
    const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: id } });
    const held = await stockMovements.lockProducts(tx, businessProfileId, items.map((i) => i.productId));
    const received = [];
    for (const item of items) {
        const product = item.productId ? held.get(item.productId) : null;
        if (!product) continue;
        // A line ordered in packs adds packs x units per pack.
        const units = unitsOf(item);
        const came = sizesOf(product) ? sizesOfLine(product, units, sizes?.[item.id]) : null;
        if (came) {
            for (const [size, n] of came) await changeSize(tx, { productId: product.id, size, units: n });
        } else {
            // Increment atomically, scoped to the effective business. A
            // product nobody counts (stockQty NULL) stays uncounted.
            await tx.businessProduct.updateMany({ where: { id: item.productId, businessProfileId }, data: { stockQty: { increment: units } } });
        }
        const before = product.stockQty;
        product.stockQty = before === null ? null : before + units;
        // `quantity` is always units here; packs say how they came.
        received.push({
            itemId: item.id, productId: item.productId, quantity: units,
            ...(item.unitsPerPack ? { packs: item.quantity, unitsPerPack: item.unitsPerPack } : {}),
            ...(came ? { sizes: Object.fromEntries(came) } : {}),
            before, after: product.stockQty,
        });
    }
    await stockMovements.recordStockChange(tx, 'RECEIPT', { businessProfileId, actor, targetId: id, ipAddress, metadata: { lines: received } });
}

module.exports = { receivePurchaseOrder };
