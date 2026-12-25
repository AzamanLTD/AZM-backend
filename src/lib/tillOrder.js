'use strict';
// =============================================================================
// What marks an order as a till (POS) sale.
//
// Every writer of a till sale, past and present, gives it an orderRef that
// starts with 'POS-': services/businessOS/posOrderService.js, the retired
// inline /pos/cash-sale route and the retired /sync-outbox (which recorded
// cash sales against customer 1). Every other order is 'AZM-...', and
// 'ORD-...' before that (services/billNumber.js). BusinessOrder has no other field
// that says where a sale was rung up.
//
// It matters because the till recorded every sale against the CASHIER until
// walk-in sales were given no customer: production holds till orders whose
// customer is the member of staff who rang them up. Such an order is never
// the customer's purchase: not in their order history, not a review.
// =============================================================================

const TILL_ORDER_REF_PREFIX = 'POS-';

/** True for a till sale, whoever it was recorded against. */
const isTillOrder = (order) => typeof order?.orderRef === 'string' && order.orderRef.startsWith(TILL_ORDER_REF_PREFIX);

/** A where-clause fragment: till sales only. */
const tillOrdersOnly = () => ({ orderRef: { startsWith: TILL_ORDER_REF_PREFIX } });

/** A where-clause fragment: no till sales. */
const excludingTillOrders = () => ({ orderRef: { not: { startsWith: TILL_ORDER_REF_PREFIX } } });

module.exports = { TILL_ORDER_REF_PREFIX, isTillOrder, tillOrdersOnly, excludingTillOrders };
