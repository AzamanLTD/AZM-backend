'use strict';

// =============================================================================
// Who hears what about an online order (services/tellBusiness.js does the
// sending). Food orders are the same orders, so this covers them too.
//
//   newOrder             the owner, and staff who may work on orders
//   stageReached         the customer: accepted, ready, on its way
//   stageTakenBack       the customer, when they were told to come and must not yet
//   branchSet            the customer who collects it: where
//   cancelledByShop      the customer
//   cancelledByCustomer  the owner and the same staff
//   problemAsked         the owner and the same staff
//   problemAnswered      the customer
//
// Every tap opens the order. Call after the commit, and only by the request that
// made the change: a repeated request finds the change already made and tells
// nobody a second time. Nothing here throws.
//
// An amount is said in cedis or not at all.
// =============================================================================

const { Prisma } = require('@prisma/client');
const logger = require('../src/config/logger');
const { tellBusiness, tellPerson } = require('./tellBusiness');
const { fmtGhs } = require('./merchantCediText');

const ORDER_RIGHTS = Object.freeze(['orders.manage']);

const cedisOf = (order) => (order.currency === 'GHS' && order.amountGhs != null ? new Prisma.Decimal(String(order.amountGhs)).toFixed(2) : null);

// ORDER_TRACKING with READY or OUT_FOR_DELIVERY may ring in quiet hours
// (services/notificationChoices.js): somebody is waiting for it.
const orderPage = (order, status) => ({ type: 'ORDER_TRACKING', action: 'OPEN_ORDER', route: '/my-orders', orderId: order.id, orderRef: order.orderRef, status });

const quietly = async (work) => {
    try { return await work(); } catch (err) {
        logger.warn({ err: err && err.message }, '[shopOrderNotices] not told');
        return null;
    }
};

/** Once the order's money is final (after any offer), so the amount is what the customer pays. */
const newOrder = (app, order) => quietly(async () => {
    if (!order?.id || !order.businessProfileId) return;
    const customer = order.customerId == null ? null : await app.get('prisma').user.findUnique({
        where: { id: order.customerId }, select: { displayName: true },
    });
    const amount = cedisOf(order);
    await tellBusiness(app, {
        businessProfileId: order.businessProfileId, rights: ORDER_RIGHTS, type: 'NEW_ORDER', opens: 'ORDER', except: order.customerId,
        title: `New order ${order.orderRef}`,
        body: `${customer?.displayName || 'A customer'} ordered ${order.title}${amount ? ` for ${fmtGhs(amount)}` : ''}. ${order.fulfilment === 'DELIVERY' ? 'For delivery' : 'To be collected'}. Not paid yet.`,
        ids: { orderId: order.id, orderRef: order.orderRef, ...(amount ? { currency: 'GHS', amount } : {}) },
    });
});

const STAGE_WORDS = Object.freeze({
    ACCEPTED: (shop, ref) => ({ title: 'Order accepted', body: `${shop} accepted your order ${ref}.` }),
    READY: (shop, ref) => ({ title: 'Ready to collect', body: `Your order ${ref} is ready at ${shop}. Show the code in your order when you collect it.` }),
    OUT_FOR_DELIVERY: (shop, ref) => ({ title: 'On its way', body: `${shop} has sent your order ${ref}. Give the code in your order when it arrives.` }),
});

/** Packed is nothing the customer can act on, so it only shows in the order. */
const stageReached = (app, order, shopName) => quietly(async () => {
    const words = STAGE_WORDS[order.shopStage];
    if (!words) return;
    await tellPerson(app, { userId: order.customerId, ...words(shopName || 'The shop', order.orderRef), payload: orderPage(order, order.shopStage) });
});

/** Somebody tapped "ready" too early. Other steps were nothing to act on. */
const stageTakenBack = (app, order, { from, shopName }) => quietly(async () => {
    if (!['READY', 'OUT_FOR_DELIVERY'].includes(from)) return;
    await tellPerson(app, {
        userId: order.customerId, title: from === 'READY' ? 'Not ready yet' : 'Not sent yet',
        body: `${shopName || 'The shop'} is still working on your order ${order.orderRef}. You will hear when it is ${from === 'READY' ? 'ready' : 'on its way'}.`,
        payload: orderPage(order, order.shopStage ?? order.status),
    });
});

const branchSet = (app, order) => quietly(async () => {
    if (order.fulfilment === 'DELIVERY' || !order.location) return;
    await tellPerson(app, {
        userId: order.customerId, title: `Collect at ${order.location.label}`,
        body: `Your order ${order.orderRef} will be at ${order.location.label}, ${order.location.address}.`, payload: orderPage(order, order.shopStage ?? order.status),
    });
});

const cancelledByShop = (app, order, { shopName, reason }) => quietly(() => tellPerson(app, {
    userId: order.customerId, title: 'Order cancelled',
    body: `${shopName || 'The shop'} cancelled your order ${order.orderRef}.${reason ? ` Reason: ${reason}` : ''}`,
    payload: orderPage(order, 'CANCELLED'),
}));

const cancelledByCustomer = (app, order, { reason }) => quietly(() => tellBusiness(app, {
    businessProfileId: order.businessProfileId, rights: ORDER_RIGHTS, type: 'ORDER_CANCELLED', opens: 'ORDER', except: order.customerId,
    title: `Order ${order.orderRef} cancelled`,
    body: `The customer cancelled ${order.title}.${reason ? ` Reason: ${reason}` : ''}`,
    ids: { orderId: order.id, orderRef: order.orderRef },
}));

/** The customer says something is wrong with it (services/shopOrderProblemService.js). */
const problemAsked = (app, order, { problem, what }) => quietly(() => tellBusiness(app, {
    businessProfileId: order.businessProfileId, rights: ORDER_RIGHTS, opens: 'ORDER', except: order.customerId,
    title: `Something is wrong with order ${order.orderRef}`,
    body: `${what}. The customer asks for ${problem.wants === 'EXCHANGE' ? 'another one' : 'their money back'}.${problem.note ? ` "${problem.note}"` : ''}`,
    ids: { orderId: order.id, orderRef: order.orderRef, problemId: problem.id },
}));

const problemAnswered = (app, order, { problem, shopName }) => quietly(() => {
    const shop = shopName || 'The shop';
    const said = {
        EXCHANGE: `${shop} will give you another one.`,
        MONEY_BACK: `${shop} agreed to give back ${problem.amountGhs == null ? 'money' : fmtGhs(problem.amountGhs.toFixed(2))}.`,
        REFUSED: `${shop} did not agree.`,
    }[problem.status];
    return tellPerson(app, {
        userId: order.customerId, title: `Your request about order ${order.orderRef}`, body: `${said}${problem.answerNote ? ` ${problem.answerNote}` : ''}`,
        payload: { ...orderPage(order, order.status), problemId: problem.id },
    });
});

const deliveryFee = (app, order, status) => quietly(async () => {
    if (status === 'PENDING') {
        return tellPerson(app, { userId: order.customerId, title: 'Review delivery fee',
            body: 'Open your order to review the cost before it leaves the shop.',
            payload: orderPage(order, 'DELIVERY_FEE') });
    }
    return tellBusiness(app, {
        businessProfileId: order.businessProfileId, rights: ORDER_RIGHTS, type: 'ORDER_TRACKING',
        opens: 'ORDER', except: order.customerId, title: status === 'ACCEPTED' ? 'Delivery fee accepted' : 'Delivery fee declined',
        body: 'Open the order to review the next step.', ids: { orderId: order.id, orderRef: order.orderRef },
    });
});

module.exports = { deliveryFee, ORDER_RIGHTS, problemAsked, problemAnswered, orderPage, newOrder, stageReached, stageTakenBack, branchSet, cancelledByShop, cancelledByCustomer };
