'use strict';

// Who may look at a payment and decide on it, and who hears about it.
//
// The shop's side is its owner, staff the owner named for the branch
// (ShopReceiptGrant), and staff who may already record this kind of payment by
// hand. Nobody decides on a payment of their own.

const logger = require('../../src/config/logger');
const { resolvePermissions } = require('../../middleware/requirePermission');
const { emitToRooms, ROOMS } = require('../../src/sockets/liveChannels');
const { notifyPaymentToCheck } = require('../bizNotificationService');

const LIVE_EVENT = 'outside_payment_updated';

const holds = (permissions, keys) => permissions.includes('*') || keys.some((key) => permissions.includes(key));

/**
 * What this person may do for the business: { owner, permissions, grants,
 * employee }, or null when nothing. `actor` is who they act as: an admin in one
 * of Azaman's testing businesses acts as its owner. A branch they were named
 * for counts only while the job, the branch and the owner who named them stand.
 */
async function reviewerIn(db, { actor, business }) {
    if (actor === business.userId) return { owner: true, permissions: ['*'], grants: [], employee: null };
    const job = await db.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId: business.id, userId: actor } }, select: { id: true, status: true },
    });
    if (!job || job.status !== 'ACTIVE') return null;
    const permissions = await resolvePermissions(db, actor, business.id);
    const grants = await db.$queryRaw`SELECT g.outlet FROM "ShopReceiptGrant" g JOIN "BusinessLocation" l ON l.id=g.outlet
        WHERE g.employee=${job.id} AND g.holder=${actor}::int AND g.owner=${business.userId}::int
        AND l."businessProfileId"=${business.id} AND l."isActive"`;
    return { owner: false, permissions, grants, employee: job.id };
}

const mayReview = (reviewer, { rights, outlet }) => Boolean(reviewer.owner
    || (rights.length > 0 && holds(reviewer.permissions, rights))
    || (outlet && reviewer.grants.some((grant) => grant.outlet === outlet)));

/** The owner and the people named for this branch, never the payer. */
async function reviewersToTell(db, { business, outlet, payer }) {
    const named = outlet ? await db.$queryRaw`SELECT DISTINCT g.holder FROM "ShopReceiptGrant" g
        JOIN "BusinessEmployee" e ON e.id=g.employee AND e."userId"=g.holder
        JOIN "BusinessLocation" l ON l.id=g.outlet AND l."businessProfileId"=e."businessProfileId"
        WHERE g.outlet=${outlet} AND g.owner=${business.userId}::int AND e."businessProfileId"=${business.id} AND e.status='ACTIVE' AND l."isActive"` : [];
    return [...new Set([business.userId, ...named.map((grant) => grant.holder)])].filter((id) => id !== payer);
}

// Where each kind opens in released apps. Newer ones and the portal open the
// payment itself: `type`, `side`, `kind` and `billId` say which, and as whom.
const PAGES = Object.freeze({
    INVOICE: (id) => ({ action: 'OPEN_INVOICE', invoiceId: id, route: `/bills/${id}` }),
    TABLE: () => ({ route: '/notifications' }),
    TABLE_SHARE: () => ({ route: '/notifications' }),
    ORDER: (id) => ({ route: '/my-orders', orderId: id }),
    STAY: () => ({ route: '/my-bookings' }),
    SEAT: () => ({ route: '/bookings?tab=trips', action: 'OPEN_TRANSIT_TRIPS' }),
});

// Amounts, transaction IDs and account details stay out of notices.
const TO_SHOP = Object.freeze({
    PROOF: 'A customer says they have paid. Check that the money reached your own account, then confirm it.',
    LATE: 'A customer says they had already paid for something that is no longer kept for them. Check whether the money reached your account.',
    REFUND_RECEIVED: 'A customer confirmed that they have their money back.',
    REFUND_MISSING: 'A customer says the money you sent back did not arrive. Check it and send it again.',
    NUDGE: 'A customer is still waiting for you to check their payment.',
});
const SHOP_TITLE = Object.freeze({ REFUND_RECEIVED: 'Money given back', REFUND_MISSING: 'Money did not arrive' });
const TO_PAYER = Object.freeze({
    CONFIRMED: (name) => `${name} confirmed that your payment arrived.`,
    REFUND_OWED: (name) => `${name} received your payment too late and will send the money back.`,
    CANCELLED_OWED: (name) => `${name} cancelled and has to give back what you paid. You will be told when it is sent.`,
    AGREED_OWED: (name) => `${name} agreed to give money back. You will be told when it is sent.`,
    REFUND_SENT: (name) => `${name} says your money is on its way back. Tell them when it arrives.`,
    PROBLEM: (name) => `${name} could not match your payment. Open it to see why.`,
});

/** After the commit. A notice that fails never undoes or repeats what was saved. */
async function tell(app, { what, bill, business, payment, state }) {
    const service = app.get('notificationService');
    const db = app.get('prisma');
    let shopSide = [business.userId];
    try {
        shopSide = await reviewersToTell(db, { business, outlet: payment.outlet, payer: bill.payer });
    } catch (err) {
        logger.warn({ err }, '[outsidePayment] could not read who reviews');
    }
    emitToRooms([ROOMS.user(bill.payer), ROOMS.businessOrders(business.id), ...shopSide.map(ROOMS.user)], LIVE_EVENT, {
        kind: bill.kind, billId: bill.id, businessId: business.id, state, version: payment.version,
    });
    const test = payment.test ? 'Test: ' : '';
    if (TO_SHOP[what]) {
        await notifyPaymentToCheck(db, {
            businessProfileId: business.id, reviewers: shopSide, title: `${test}${SHOP_TITLE[what] ?? 'Payment to check'}`, body: TO_SHOP[what],
            metadata: { kind: bill.kind, billId: bill.id, reference: bill.reference, state }, io: app.get('socketio'),
        });
    }
    if (!service) return;
    const send = async (userId, side, title, body, page) => {
        try {
            await service.sendNotification({
                userId, category: 'MONEY', title: `${test}${title}`, body,
                actionPayload: { ...page, type: 'OUTSIDE_PAYMENT', side, businessId: business.id, kind: bill.kind, billId: bill.id, state },
            });
        } catch (err) {
            logger.warn({ err, userId }, '[outsidePayment] notice failed');
        }
    };
    if (TO_SHOP[what]) for (const id of shopSide) await send(id, 'BUSINESS', SHOP_TITLE[what] ?? 'Payment to check', TO_SHOP[what], { route: '/business/notifications' });
    if (TO_PAYER[what]) await send(bill.payer, 'PAYER', 'Your payment', TO_PAYER[what](business.businessName), PAGES[bill.kind](bill.id));
}

module.exports = { LIVE_EVENT, reviewerIn, mayReview, tell };
