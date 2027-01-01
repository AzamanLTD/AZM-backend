'use strict';

// =============================================================================
// Cancelling an online order: by the business (one or many), or by the customer
// while nobody has accepted it and nothing was paid.
//
//   • Each order is its own transaction, so one that cannot be cancelled leaves
//     the others done.
//   • The order's row is locked first, then the product by the release trigger,
//     as in every cancellation. The trigger puts the counted stock back once.
//   • Money the shop had confirmed is owed back from that same transaction
//     (outsidePayments/refunds). Azaman moves none of it. A proof the shop has not
//     answered still waits for its answer: "it came, and goes back".
//   • Asking again for an order already cancelled answers yes and does nothing.
//   • An order paid inside Azaman is not cancelled here by the shop: its money
//     goes back through POST /orders/:id/refund.
// =============================================================================

const { randomUUID } = require('node:crypto');
const logger = require('../src/config/logger');
const { isTillOrder } = require('../src/lib/tillOrder');
const { emitBusinessOrder, EVENTS } = require('../src/sockets/liveChannels');
const { audit } = require('../utils/audit');
const payments = require('./outsidePayments');
const { oweForCancelled } = require('./outsidePayments/refunds');
const { withRetry } = require('./itemHold');
const notices = require('./shopOrderNotices');
const tickets = require('./businessOS/orderTicketService');
const { ShopFulfilmentError } = require('./shopFulfilmentService');

const BY_SHOP = 'BY_SHOP';
const BY_CUSTOMER = 'BY_CUSTOMER';
const MAX_AT_ONCE = 100;
const MAX_REASON = 300;
const SHOP_MAY_CANCEL = Object.freeze(['AWAITING_PAYMENT', 'PAID', 'DELIVERED']);
const NOT_DONE = 'This order could not be cancelled. Try again.';

const fail = (status, code, message) => { throw new ShopFulfilmentError(status, code, message); };

function reasonFrom(raw, { required }) {
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (!reason && required) fail(400, 'REASON_REQUIRED', 'Say why you cancel this order. The customer reads it.');
    if (reason.length > MAX_REASON) fail(400, 'REASON_TOO_LONG', `Keep the reason to ${MAX_REASON} letters.`);
    return reason || null;
}

/** The order's row, held until the transaction ends. */
async function lockOrder(tx, orderId) {
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64) return null;
    const [row] = await tx.$queryRaw`SELECT id,"businessProfileId","locationId","customerId","orderRef",title,status::text AS status,"escrowId","ticketId","paymentMode",
        "shopStage","cancelReason" FROM "BusinessOrder" WHERE id=${orderId} FOR UPDATE`;
    return row ?? null;
}

async function markCancelled(tx, order, { reason, by, code, now }) {
    const claimed = await tx.businessOrder.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: 'CANCELLED', cancelledAt: now, cancelReason: code, cancelNote: reason, cancelledById: by },
    });
    if (claimed.count !== 1) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
    await tx.shopOrderStep.create({ data: { id: randomUUID(), orderId: order.id, step: 'CANCELLED', byId: by, createdAt: now } });
    if (order.ticketId) {
        await tx.ticket.updateMany({ where: { id: order.ticketId, status: { not: 'CANCELLED' } }, data: { status: 'CANCELLED', cancelledAt: now, lastActivityAt: now } });
    }
}

const cancelOne = (prisma, { businessProfileId, orderId, actor, reason, ip }) => withRetry(() => prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (!order || order.businessProfileId !== businessProfileId) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    if (order.status === 'CANCELLED') return { order, already: true };
    if (isTillOrder(order)) fail(409, 'TILL_SALE', 'This was sold at the till. Undo it from the till.');
    if (order.escrowId) fail(409, 'PAID_IN_AZAMAN', 'This order is paid inside Azaman. Give the money back from the order instead.');
    if (order.shopStage === 'HANDED_OVER' || !SHOP_MAY_CANCEL.includes(order.status)) {
        fail(409, 'ORDER_CLOSED', order.status === 'COMPLETED' || order.shopStage === 'HANDED_OVER'
            ? 'This order was already handed over. Answer the customer from the order instead.' : 'This order is no longer open.');
    }
    await markCancelled(tx, order, { reason, by: actor.id, code: BY_SHOP, now: new Date() });
    const ticketId = await tickets.cancelForOrder(tx, order.id);
    const owed = order.customerId == null ? null : await oweForCancelled(tx, { kind: 'ORDER', id: order.id, actor: actor.id });
    const waiting = await tx.outsidePayment.count({ where: { kind: 'ORDER', billId: order.id, status: 'WAITING' } });
    await audit(tx, {
        actorId: actor.id, actorName: actor.username, action: 'SHOP_ORDER_CANCELLED', targetType: 'BUSINESS_ORDER', targetId: order.id,
        metadata: { businessProfileId, orderRef: order.orderRef, from: order.status, reason, moneyOwed: owed?.amount ?? null }, ipAddress: ip,
    }, { throwOnError: true });
    return { order, owed, ticketId, paymentToCheck: waiting > 0 };
}, payments.TX));

/** After the commit: the vouchers it earned, the live screens, and the customer. */
async function afterCancel(app, { order, owed, ticketId }, { shopName, reason, byCustomer = false }) {
    const prisma = app.get('prisma');
    if (ticketId) await require('./businessOS/kitchenRoutingService').announce(prisma, [ticketId]);
    await require('./storeRewards/orderHooks').afterOrderReversed(prisma, order.id);
    try {
        emitBusinessOrder(order.businessProfileId, order.customerId, EVENTS.SHOP_ORDER_UPDATED, { orderId: order.id, orderRef: order.orderRef, stage: order.shopStage, status: 'CANCELLED' });
    } catch (err) { logger.warn({ err: err && err.message }, '[shopOrderCancel] emit failed'); }
    setImmediate(async () => {
        if (byCustomer) await notices.cancelledByCustomer(app, order, { reason });
        else await notices.cancelledByShop(app, order, { shopName, reason });
        if (owed) await payments.announce(app, owed).catch((err) => logger.warn({ err: err && err.message }, '[shopOrderCancel] refund notice failed'));
    });
}

/**
 * The business cancels orders of its own. Every id gets an answer:
 *   { orderId, orderRef, cancelled, already, moneyOwedGhs, paymentToCheck } or
 *   { orderId, cancelled: false, code, message }
 * `moneyOwedGhs`: what the shop now has to give back, exact cedis, or null.
 * `paymentToCheck`: the customer had sent proof nobody answered yet.
 */
async function cancelByShop(app, { businessProfileId, orderIds, actor, reason: raw, reasonRequired = true, ip = null }) {
    const reason = reasonFrom(raw, { required: reasonRequired });
    const ids = Array.isArray(orderIds) ? [...new Set(orderIds)] : [];
    if (!ids.length) fail(400, 'ORDERS_REQUIRED', 'Choose the orders to cancel.');
    if (ids.length > MAX_AT_ONCE) fail(400, 'TOO_MANY_ORDERS', `Cancel at most ${MAX_AT_ONCE} orders at a time.`);
    const prisma = app.get('prisma');
    let shopName = null;
    const results = [];
    for (const orderId of ids) {
        try {
            const done = await cancelOne(prisma, { businessProfileId, orderId, actor, reason, ip });
            if (!done.already) {
                shopName ??= (await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessName: true } }))?.businessName ?? null;
                await afterCancel(app, done, { shopName, reason });
            }
            results.push({
                orderId, orderRef: done.order.orderRef, cancelled: true, already: Boolean(done.already),
                moneyOwedGhs: done.owed?.amount ?? null, paymentToCheck: Boolean(done.paymentToCheck),
            });
        } catch (err) {
            if (!(err instanceof ShopFulfilmentError)) logger.error({ err, orderId }, '[shopOrderCancel] failed');
            results.push({ orderId, cancelled: false, code: err instanceof ShopFulfilmentError ? err.code : 'NOT_CANCELLED', message: err instanceof ShopFulfilmentError ? err.message : NOT_DONE, status: err.status });
        }
    }
    return results;
}

/** The customer changed their mind before anybody at the shop did anything. */
async function cancelByCustomer(app, { userId, orderId, reason: raw }) {
    const reason = reasonFrom(raw, { required: false });
    const prisma = app.get('prisma');
    const done = await withRetry(() => prisma.$transaction(async (tx) => {
        const order = await lockOrder(tx, orderId);
        if (!order || order.customerId !== userId || isTillOrder(order)) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
        if (order.status === 'CANCELLED') return { order, already: true };
        if (order.status !== 'AWAITING_PAYMENT') fail(409, 'ORDER_PAID', 'This order is paid. Ask the shop to cancel it.');
        // Staff send an order to the kitchen themselves, so a ticket is an answer too.
        const [cooking] = await tx.$queryRaw`SELECT id FROM "KitchenOrder" WHERE "businessOrderId"=${order.id} AND status::text<>'CANCELLED' LIMIT 1`;
        if (order.shopStage || cooking) fail(409, 'ORDER_ACCEPTED', 'The shop already accepted this order. Ask them to cancel it.');
        const [proof] = await tx.$queryRaw`SELECT id FROM "OutsidePayment" WHERE kind='ORDER' AND "billId"=${order.id}
            UNION ALL SELECT "orderId" FROM "ShopReceipt" WHERE "orderId"=${order.id} AND version>=2 LIMIT 1`;
        if (proof) fail(409, 'PAYMENT_SENT', 'You said you paid for this order. Ask the shop to cancel it, so your money comes back.');
        const now = new Date();
        if (order.escrowId) {
            // Not funded yet, or a payment won and nothing is cancelled.
            const draft = await tx.smartEscrow.updateMany({ where: { id: order.escrowId, status: { in: ['DRAFT', 'EXPIRED'] } }, data: { status: 'EXPIRED' } });
            if (draft.count !== 1) fail(409, 'ORDER_PAID', 'This order is paid. Ask the shop to cancel it.');
        }
        await markCancelled(tx, order, { reason, by: userId, code: BY_CUSTOMER, now });
        return { order };
    }, payments.TX));
    if (!done.already) await afterCancel(app, done, { reason, byCustomer: true });
    return { already: Boolean(done.already) };
}

/** The older POST /orders/bulk-status with CANCELLED: its own answer, and what became of each order beside it. */
async function answerBulkCancel(app, res, input) {
    let results;
    try {
        results = await cancelByShop(app, { ...input, reasonRequired: false });
    } catch (err) {
        if (!(err instanceof ShopFulfilmentError)) throw err;
        return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    const updated = results.filter((r) => r.cancelled && !r.already).length;
    const own = results.filter((r) => r.code !== 'ORDER_NOT_FOUND');
    if (own.length && !own.some((r) => r.cancelled)) {
        return res.status(409).json({ success: false, code: own[0].code, message: own.length === 1 ? own[0].message : 'None of these orders can be cancelled any more.', skipped: own.length, results });
    }
    return res.json({ success: true, updated, skipped: own.length - updated, results });
}

module.exports = { BY_SHOP, BY_CUSTOMER, MAX_AT_ONCE, lockOrder, cancelByShop, cancelByCustomer, answerBulkCancel };
