// services/ghsStoreEscrowService.js
// =============================================================================
// CEDI STORE CHECKOUT (phase 1) — a cedi escrow for a cedi store order.
//
// A cedi-priced store order (BusinessOrder currency 'GHS', created by
// businessOrderService.createGhsOrder from the merchant's own confirmed cedi
// price) is paid through a cedi SmartEscrow: funded from the customer's native
// cedi wallet (POST /api/escrow/fund), held, and released in cedis to the
// merchant's native cedi wallet after delivery — the same escrow lifecycle,
// 72-hour release after hand-over, refunds and disputes as a USDC order.
//
// The merchant only ever sees and receives cedis: the escrow carries cedi
// amounts only (amountUsdc/feeUsdc are NULL), and release always credits the
// merchant's cedi wallet.
//
// Phase 1 is service-level only. Phase 2 wires the checkout routes (cart
// /checkout, single /order, dine-in) to these functions.
//
// Refused while GlobalSettings.nativeGhsPurchaseEnabled is off
// (NATIVE_GHS_PURCHASE_DISABLED), with nothing written.
// =============================================================================

'use strict';

const escrowService = require('./escrowService');
const businessOrderService = require('./businessOrderService');
const { refuseSecondPayment } = require('./outsidePayments/record');

const _error = (code, message) => Object.assign(new Error(message), { code });

/**
 * Create the cedi escrow (DRAFT) and its ticket for an existing cedi order, and
 * link them to the order — one transaction. The order must be the customer's,
 * in cedis, awaiting payment and not yet linked to an escrow; the link is a
 * compare-and-set, so two concurrent calls create one escrow.
 */
async function createGhsEscrowForOrder(prisma, { orderId, customerId }) {
    if (!orderId) throw new Error('orderId is required.');
    if (!customerId) throw new Error('customerId is required.');
    await escrowService.assertNativeGhsPurchaseEnabled(prisma);

    return prisma.$transaction(async (tx) => {
        // Authoritative switch read inside the transaction that writes.
        await escrowService.assertNativeGhsPurchaseEnabled(tx);

        const order = await tx.businessOrder.findUnique({
            where: { id: orderId },
            select: {
                id: true, orderRef: true, title: true, status: true, currency: true, amountGhs: true,
                customerId: true, escrowId: true, businessProfileId: true,
            },
        });
        if (!order) throw _error('ORDER_NOT_FOUND', 'Order not found.');
        if (order.customerId !== customerId) throw _error('ORDER_NOT_YOURS', 'This order belongs to another customer.');
        if (order.currency !== 'GHS' || order.amountGhs == null) {
            throw _error('ORDER_NOT_GHS', 'Only a cedi-priced order can be paid from the cedi wallet.');
        }
        if (order.status !== 'AWAITING_PAYMENT') {
            throw _error('ORDER_NOT_AWAITING_PAYMENT', `Order is ${order.status}, not awaiting payment.`);
        }
        if (order.escrowId) throw _error('ORDER_ALREADY_HAS_ESCROW', 'This order already has a payment.');

        const business = await tx.businessProfile.findUnique({
            where: { id: order.businessProfileId },
            select: { id: true, userId: true, isSuspended: true },
        });
        if (!business) throw _error('BUSINESS_NOT_FOUND', 'Business profile not found.');
        if (business.isSuspended) throw _error('STORE_SUSPENDED', 'This store is suspended and cannot take orders.');
        if (business.userId === customerId) throw _error('OWN_STORE', 'You cannot buy from your own store.');

        const ticket = await tx.ticket.create({
            data: {
                creatorId: customerId,
                counterpartyId: business.userId,
                name: `Store order — ${order.orderRef}`.slice(0, 80),
                type: 'ESCROW',
                targetAmount: order.amountGhs,
                targetCurrency: 'GHS',
                status: 'OPEN',
                businessProfileId: business.id,
                lastActivityAt: new Date(),
            },
        });

        const escrow = await escrowService.createGhsEscrow(tx, {
            ticketId: ticket.id,
            payerId: customerId,
            payeeId: business.userId,
            amountGhs: order.amountGhs,
            deliveryTerms: `Store order ${order.orderRef}: ${order.title}`.slice(0, 1000),
        });

        const linked = await tx.businessOrder.updateMany({
            // The price the escrow and ticket were built from is part of the claim: a
            // voucher applied or let go in between changes the order total, and an escrow
            // at a different price must never be linked to it.
            where: { id: order.id, status: 'AWAITING_PAYMENT', escrowId: null, amountGhs: order.amountGhs },
            data: { escrowId: escrow.id, ticketId: ticket.id },
        });
        if (linked.count !== 1) {
            // Lost to a concurrent call: roll everything back.
            const now = await tx.businessOrder.findUnique({ where: { id: order.id }, select: { escrowId: true } });
            if (now && now.escrowId) throw _error('ORDER_ALREADY_HAS_ESCROW', 'This order already has a payment.');
            throw _error('ORDER_PRICE_CHANGED', 'The order total changed while its payment was being prepared. Try again.');
        }
        // The order's row is held by the update above.
        await refuseSecondPayment(tx, 'ORDER', order.id);
        return { orderId: order.id, escrow, ticketId: ticket.id };
    });
}

/**
 * Create a cedi order (businessOrderService.createGhsOrder: priced from the
 * merchant's confirmed cedi price, no USDC) and its cedi escrow. The order is
 * written first; if the escrow cannot be created the order stays
 * AWAITING_PAYMENT with no escrow and lapses through the order draft expiry.
 */
async function createGhsStoreOrder(prisma, args) {
    await escrowService.assertNativeGhsPurchaseEnabled(prisma);
    const order = await businessOrderService.createGhsOrder(prisma, args);
    const { escrow, ticketId } = await createGhsEscrowForOrder(prisma, { orderId: order.id, customerId: args.customerId });
    return { order: { ...order, escrowId: escrow.id, ticketId }, escrow };
}

module.exports = { createGhsEscrowForOrder, createGhsStoreOrder };
