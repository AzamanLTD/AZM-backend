// services/orderExpiryService.js
// =============================================================================
// Automatic cancellation of orders that were created but never paid
// (17 Dec 2026, owner decision: nothing sits unpaid for 24 hours).
//
// Safety model
//  * The scan is a stale candidate list. Every decision is a conditional claim
//    inside one transaction: the draft escrow is claimed DRAFT -> EXPIRED and the
//    order is claimed AWAITING_PAYMENT -> CANCELLED. If a payment committed first
//    either claim loses and the whole transaction rolls back, so a paid order is
//    never cancelled and a cancelled order is never charged.
//  * Idempotent: a cancelled order is no longer a candidate; running twice does
//    nothing the second time.
//  * Single instance: the scheduler fires each tick on one server (Redis) or one
//    local timer (no Redis); the claims above make an overlap harmless anyway.
//  * Cash / split orders are never swept; pay-at-store (paymentMode DIRECT)
//    orders use the longer pay-at-pickup hold, not the pay-now window.
//  * A grace of the MoMo prompt length after the deadline lets an approval that
//    is still settling land before the order is cancelled.
// =============================================================================

const logger = require('../src/config/logger');
const settings = require('./orderExpirySettingsService');
const { released } = require('./outsidePayments/history');

const REASON_UNPAID = 'UNPAID_TIMEOUT';
const REASON_NOT_ACCEPTED = 'NOT_ACCEPTED_TIMEOUT';
const BATCH = 200;

const REASON_TEXT = Object.freeze({
    [REASON_UNPAID]: 'it was not paid in time',
    [REASON_NOT_ACCEPTED]: 'the business did not accept it in time',
});

class Skip extends Error {}

/** Deadline for a new order: created + the pay-now window of its vertical. */
async function computeOrderDeadline(prisma, { businessProfileId, category, paymentMode = null, createdAt = new Date() }) {
    // DIRECT means the customer pays at the store or on delivery: that is a
    // promise to hold the goods (per policy), not an unpaid online cart.
    const key = String(paymentMode || '').toUpperCase() === 'DIRECT'
        ? 'shop.payAtPickupHoldMinutes'
        : settings.payNowKeyForCategory(category);
    const minutes = await settings.resolveMinutes(prisma, key, businessProfileId);
    return new Date(createdAt.getTime() + minutes * 60 * 1000);
}

/** Deadline for a checkout, or null when settings cannot be read (the sweep then falls back to createdAt). */
async function deadlineOrNull(prisma, args) {
    try {
        return await computeOrderDeadline(prisma, args);
    } catch (err) {
        logger.warn({ err }, '[orderExpiry] could not compute a deadline, leaving expiresAt empty');
        return null;
    }
}

const expiryReason = order => order.awaitingShop ? REASON_NOT_ACCEPTED : REASON_UNPAID;
const customerCopy = (order) => ({
    title: 'Order cancelled',
    body: order.awaitingShop ? `The shop did not accept order ${order.orderRef} in time. There is nothing to pay.` : order.paymentMode === 'DIRECT'
        ? `Order ${order.orderRef} expired without payment proof. If you already sent money, contact the store with your reference.`
        : `Your order ${order.orderRef} was cancelled because it was not paid in time. You have not been charged.`,
});
const merchantCopy = (order) => ({
    title: order.paymentMode === 'DIRECT' ? 'Order expired' : 'Unpaid order cancelled',
    body: order.awaitingShop ? `Order ${order.orderRef} expired before the shop accepted it.` : order.paymentMode === 'DIRECT'
        ? `Order ${order.orderRef} expired without payment proof. Check your records if the customer reports a payment.`
        : `Order ${order.orderRef} was cancelled because the customer did not pay in time.`,
});

async function notifyBoth(notificationService, order, businessOwnerId, now) {
    if (!notificationService) return;
    const payload = { type: 'ORDER_EXPIRED', orderId: order.id, orderRef: order.orderRef, reason: expiryReason(order), route: '/my-orders' };
    try {
        await notificationService.sendNotification({
            userId: order.customerId, ...customerCopy(order), category: 'STOREFRONT', actionPayload: payload,
        });
    } catch (err) {
        logger.warn({ err, orderId: order.id }, '[orderExpiry] customer notification failed');
    }
    if (businessOwnerId) {
        try {
            await notificationService.sendNotification({
                userId: businessOwnerId, ...merchantCopy(order), category: 'STOREFRONT',
                actionPayload: { ...payload, route: '/business/orders' },
            });
        } catch (err) {
            logger.warn({ err, orderId: order.id }, '[orderExpiry] merchant notification failed');
        }
    }
}

/**
 * Cancel unpaid orders past their deadline. Returns { scanned, cancelled, skipped, errors }.
 */
async function sweepUnpaidOrders(prisma, { notificationService = null, io = null, now = new Date() } = {}) {
    const graceMin = await settings.resolveMinutes(prisma, 'momo.promptMinutes');
    const grace = graceMin * 60 * 1000;
    const earliestWindow = Math.min(settings.WINDOWS['eat.payNowMinutes'].min, settings.WINDOWS['shop.payNowMinutes'].min) * 60 * 1000;

    const candidates = await prisma.businessOrder.findMany({
        where: {
            status: 'AWAITING_PAYMENT',
            OR: [{ paymentMethod: null }, { paymentMethod: 'AZAMAN_BALANCE' }],
            // A version-one receipt only supplies the payment details. Once
            // proof arrives the order needs review, even after a dispute.
            // Exclude it before the batch limit so unpaid orders still advance.
            shopReceipt: { isNot: { version: { gte: 2 } } },
            AND: [{
                OR: [
                    { expiresAt: { lt: new Date(now.getTime() - grace) } },
                    { expiresAt: null, createdAt: { lt: new Date(now.getTime() - earliestWindow - grace) } },
                ],
            }],
        },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
        select: {
            id: true, orderRef: true, customerId: true, paymentMode: true, escrowId: true, ticketId: true, awaitingShop: true, createdAt: true, expiresAt: true,
            businessProfileId: true,
            businessProfile: { select: { id: true, userId: true, category: true } },
        },
    });

    const result = { scanned: candidates.length, cancelled: 0, skipped: 0, errors: 0 };

    for (const order of candidates) {
        try {
            let deadline = order.expiresAt;
            if (!deadline) {
                deadline = await computeOrderDeadline(prisma, {
                    businessProfileId: order.businessProfileId,
                    category: order.businessProfile?.category,
                    paymentMode: order.paymentMode,
                    createdAt: order.createdAt,
                });
            }
            if (deadline.getTime() + grace > now.getTime()) { result.skipped += 1; continue; }

            await prisma.$transaction(async (tx) => {
                if (order.paymentMode === 'DIRECT' && !order.escrowId) {
                    // The proof writer locks this same order first. Use a separate
                    // read after the lock so a concurrent commit is visible.
                    const locked = await tx.$queryRaw`SELECT id,"expiresAt","awaitingShop" FROM "BusinessOrder"
                        WHERE id=${order.id} AND status='AWAITING_PAYMENT' AND "paymentMode"='DIRECT' AND "escrowId" IS NULL FOR UPDATE`;
                    if (!locked.length || Boolean(locked[0].awaitingShop) !== Boolean(order.awaitingShop)
                        || (locked[0].expiresAt && new Date(locked[0].expiresAt).getTime() + grace > now.getTime())) {
                        throw new Skip('order or deadline changed');
                    }
                    const receipt = await tx.shopReceipt.findUnique({
                        where: { orderId: order.id }, select: { version: true },
                    });
                    if (receipt && receipt.version >= 2) throw new Skip('payment proof submitted');
                    // A shop with no branch has no ShopReceipt, only this.
                    const proof = await tx.outsidePayment?.findUnique({
                        where: { kind_billId: { kind: 'ORDER', billId: order.id } }, select: { id: true },
                    });
                    if (proof) throw new Skip('payment proof submitted');
                }
                if (order.escrowId) {
                    const claim = await tx.smartEscrow.updateMany({
                        where: { id: order.escrowId, status: 'DRAFT' },
                        data: { status: 'EXPIRED' },
                    });
                    if (claim.count === 0) {
                        const current = await tx.smartEscrow.findUnique({ where: { id: order.escrowId }, select: { status: true } });
                        // Already expired by the escrow worker is fine; anything else (funded) means a payment won.
                        if (!current || current.status !== 'EXPIRED') throw new Skip('escrow no longer draft');
                    }
                }
                const claimed = await tx.businessOrder.updateMany({
                    where: { id: order.id, status: 'AWAITING_PAYMENT', paymentMode: order.paymentMode, escrowId: order.escrowId, OR: [{ paymentMethod: null }, { paymentMethod: 'AZAMAN_BALANCE' }] },
                    data: { status: 'CANCELLED', cancelledAt: now, cancelReason: expiryReason(order) },
                });
                if (claimed.count !== 1) throw new Skip('order no longer awaiting payment');
                if (order.paymentMode === 'DIRECT' && !order.escrowId) {
                    await released(tx, { kind: 'ORDER', id: order.id, business: order.businessProfileId, reason: expiryReason(order) });
                }
                if (order.ticketId) {
                    await tx.ticket.updateMany({
                        where: { id: order.ticketId, status: { not: 'CANCELLED' } },
                        data: { status: 'CANCELLED', cancelledAt: now, lastActivityAt: now },
                    });
                }
            });

            result.cancelled += 1;
            logger.info({ orderId: order.id, orderRef: order.orderRef }, '[orderExpiry] unpaid order cancelled');
            await notifyBoth(notificationService, order, order.businessProfile?.userId, now);
            if (io) {
                io.to(`user_${order.customerId}`).emit('order_expired', { orderId: order.id, orderRef: order.orderRef, reason: expiryReason(order) });
            }
        } catch (err) {
            if (err instanceof Skip) { result.skipped += 1; continue; }
            result.errors += 1;
            logger.error({ err, orderId: order.id }, '[orderExpiry] failed to cancel order');
        }
    }
    return result;
}

module.exports = {
    REASON_UNPAID, REASON_NOT_ACCEPTED, REASON_TEXT,
    computeOrderDeadline, deadlineOrNull, sweepUnpaidOrders,
};
