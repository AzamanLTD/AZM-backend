'use strict';

// =============================================================================
// Changing a product's own figure outside a sale: things that came back, things
// handed out instead, a till sale undone.
//
// The products are locked in id order for the whole move, so it happens once and
// whole, and each change is written in the stock history in the same transaction
// (businessOS/stockMovementService). A product that is not counted stays not
// counted: nothing is written for it.
// =============================================================================

const { ShopFulfilmentError } = require('./shopFulfilmentService');
const { lockProducts, recordStockChange } = require('./businessOS/stockMovementService');

/**
 * moves: [{ productId, units }] with units below zero for things that leave.
 * Every product must be the business's own. Returns what each figure was and is:
 * [{ productId, name, before, after }], null twice when it is not counted.
 */
async function moveStock(tx, { businessProfileId, moves, actor, ip = null, why = {} }) {
    const wanted = moves.filter((move) => move.units !== 0);
    const products = await lockProducts(tx, businessProfileId, wanted.map((move) => move.productId));
    const done = [];
    // What comes back first, so the same product can be swapped for itself.
    for (const move of [...wanted].sort((a, b) => b.units - a.units)) {
        const product = products.get(move.productId);
        if (!product) throw new ShopFulfilmentError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
        const before = product.stockQty;
        if (before === null) {
            done.push({ productId: product.id, name: product.name, before: null, after: null });
            continue;
        }
        const after = before + move.units;
        if (after < 0) throw new ShopFulfilmentError(409, 'INSUFFICIENT_STOCK', `Only ${before} of ${product.name} in stock.`);
        await tx.businessProduct.update({ where: { id: product.id }, data: { stockQty: after } });
        await recordStockChange(tx, 'ADJUST', {
            businessProfileId, actor, targetId: businessProfileId, ipAddress: ip,
            metadata: { ...why, productId: product.id, name: product.name, before, after },
        });
        product.stockQty = after;
        done.push({ productId: product.id, name: product.name, before, after });
    }
    return done;
}

module.exports = { moveStock };
