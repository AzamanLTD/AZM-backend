'use strict';

// =============================================================================
// A till sale taken back: somebody with the right says why, once.
//
//   • The order becomes CANCELLED (cancelReason TILL_UNDONE) with the reason and
//     who did it. Its lines and its bill number stay as they were.
//   • The income goes out of the business's book by its exact opposite
//     (outsidePayments/income). The first row is never changed.
//   • The stock the sale took is put back: only for products that were counted when
//     it was sold (the sale's own record, `stockTakenFor`), each into its own size,
//     and the ingredients it took. What cannot be put back is named in the answer,
//     to be counted by hand.
//   • Azaman held none of this cash. The person at the till gives it back, and the
//     answer says how much.
//
// The order's row is locked first, then the products in id order, as everywhere.
// =============================================================================

const { withRetry } = require('../itemHold');
const { isTillOrder } = require('../../src/lib/tillOrder');
const { audit } = require('../../utils/audit');
const { lockOrder } = require('../shopOrderCancelService');
const { takeBackIncome } = require('../outsidePayments/income');
const { moveStock } = require('../shopStock');
const { sizesOf, chosenSize } = require('../sizeStock');
const { lockProducts } = require('./stockMovementService');
const { PosOrderError } = require('./posOrderService');
const tillUnits = require('./tillUnits');
const tickets = require('./orderTicketService');
const logger = require('../../src/config/logger');

const TILL_UNDONE = 'TILL_UNDONE';
const MAX_REASON = 300;

const fail = (status, code, message) => { throw new PosOrderError(message, code, status); };

async function putBack(tx, { order, sale, actor, ip }) {
    const lines = await tx.businessOrderItem.findMany({
        where: { orderId: order.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { productId: true, name: true, quantity: true, variants: true },
    });
    const taken = Array.isArray(sale?.stockTakenFor) ? sale.stockTakenFor : null;
    const products = await lockProducts(tx, order.businessProfileId, lines.map((line) => line.productId));
    const moves = []; const byHand = [];
    for (const line of lines) {
        const product = products.get(line.productId);
        if (taken && !taken.includes(line.productId)) continue;
        const size = chosenSize(product, line.variants);
        const originalShelf = !product?.locationId || product.locationId === order.locationId;
        const known = taken && product && originalShelf && product.stockQty !== null && (!sizesOf(product) || (size !== null && Object.hasOwn(sizesOf(product).left, size)));
        // An older sale does not say what it took, and a size may be gone since.
        if (known) moves.push({ productId: product.id, name: line.name, size, units: line.quantity });
        else if (product && product.stockQty !== null) byHand.push({ productId: product.id, name: line.name, units: line.quantity });
    }
    await moveStock(tx, { businessProfileId: order.businessProfileId, moves, actor, ip, why: { orderId: order.id, orderRef: order.orderRef, undone: true } });
    for (const { inventoryItemId, quantity } of sale?.ingredientsTaken ?? []) {
        await tx.inventoryItem.updateMany({ where: { id: inventoryItemId, businessProfileId: order.businessProfileId }, data: { currentStock: { increment: Number(quantity) } } });
    }
    return { putBack: moves.map(({ productId, name, size, units }) => ({ productId, name, size, units })), countByHand: byHand };
}

/** Returns { already, order: { id, orderRef, status, undone: { at, reason } }, giveBackGhs, putBack, countByHand }. */
async function undoTillSale(prisma, { businessProfileId, orderId, reason: raw, returnedSerialNumbers, impersonating, actor, ip = null, app = null, checkBranch }) {
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (!reason) fail(400, 'REASON_REQUIRED', 'Say why this sale is undone.');
    if (reason.length > MAX_REASON) fail(400, 'REASON_TOO_LONG', `Keep the reason to ${MAX_REASON} letters.`);
    const { ticketId, ...done } = await withRetry(() => prisma.$transaction(async (tx) => {
        const locked = await lockOrder(tx, orderId);
        if (!locked || locked.businessProfileId !== businessProfileId || !isTillOrder(locked)) fail(404, 'SALE_NOT_FOUND', 'Sale not found.');
        const order = await tx.businessOrder.findUnique({
            where: { id: locked.id },
            select: { id: true, businessProfileId: true, locationId: true, orderRef: true, status: true, currency: true, amountGhs: true, cancelledAt: true, cancelReason: true, cancelNote: true },
        });
        await checkBranch?.(tx, order.locationId, true);
        const entry = await tx.businessLedgerEntry.findFirst({ where: { businessProfileId, sourceType: 'POS_SALE', sourceId: order.id, reversalOfId: null }, select: { metadata: true } });
        const expectedCount = entry?.metadata?.serialUnitCount ?? 0;
        const release = (already, restoredProductIds) => tillUnits.release(tx, {
            businessProfileId, orderId, locationId: order.locationId,
            serialNumbers: returnedSerialNumbers, expectedCount, restoredProductIds, already, impersonating,
        });
        const answer = (undone, more = {}) => ({
            ...(expectedCount ? { serialUnitCount: expectedCount } : {}),
            order: { id: order.id, orderRef: order.orderRef, status: 'CANCELLED', undone }, giveBackGhs: order.amountGhs.toFixed(2), putBack: [], countByHand: [], ...more,
        });
        if (order.status === 'CANCELLED' && order.cancelReason === TILL_UNDONE) {
            await release(true, []);
            return { already: true, ...answer({ at: order.cancelledAt, reason: order.cancelNote }) };
        }
        if (order.status !== 'COMPLETED' || order.currency !== 'GHS') fail(409, 'SALE_NOT_UNDOABLE', 'This sale cannot be undone here.');

        const now = new Date();
        await tx.businessOrder.update({
            where: { id: order.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: TILL_UNDONE, cancelNote: reason, cancelledById: actor.id },
        });
        await takeBackIncome(tx, { business: businessProfileId, sourceType: 'POS_SALE', sourceId: order.id, reason });
        const stock = await putBack(tx, { order, sale: entry?.metadata, actor, ip });
        // The cancellation, income reversal and shelf changes all roll back
        // if even one numbered unit is missing or cannot return to this shelf.
        await release(false, stock.putBack.map(line => line.productId));
        await audit(tx, {
            actorId: actor.id, actorName: actor.username, action: 'TILL_SALE_UNDONE', targetType: 'BUSINESS_ORDER', targetId: order.id,
            metadata: { businessProfileId, orderRef: order.orderRef, reason, amountGhs: order.amountGhs.toFixed(2) }, ipAddress: ip,
        }, { throwOnError: true });
        return { already: false, ticketId: await tickets.cancelForOrder(tx, order.id), ...answer({ at: now, reason }, stock) };
    }, { maxWait: 15000, timeout: 20000 }));
    if (ticketId) await require('./kitchenRoutingService').announce(prisma, [ticketId]);
    if (app && !done.already) {
        await require('../till/receipts').announceTakenBack(app, orderId).catch((err) => logger.warn({ err, orderId }, '[tillUndo] the customer was not told'));
    }
    return done;
}

module.exports = { TILL_UNDONE, undoTillSale };
