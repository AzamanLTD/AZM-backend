// services/people/checkup.js
// =============================================================================
// What may be wrong for this person, worked out before anybody asks: the first
// thing somebody who helps them reads. Only what the records say. Each line is
// a code and its facts; the portal has the words and the button beside it.
//
//   weight STOPS  they cannot use Azaman, or money of theirs is stuck
//          CARE   something waits, on them, on a business or on us
//          KNOW   not a fault, but it explains questions people ask
// =============================================================================
'use strict';

const { OWED } = require('../support/rules');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const LATELY = 7 * DAY;
// A business has five minutes to look at a payment before it is late.
const PAYMENT_LATE = 5 * 60 * 1000;
// Ran out by itself: nobody at the business or here cancelled it.
const RAN_OUT = new Set(['UNPAID_TIMEOUT', 'NOT_ACCEPTED_TIMEOUT']);
const ORDER = { STOPS: 0, CARE: 1, KNOW: 2 };

const cedis = (value) => (value === null || value === undefined ? null : value.toString());

/** The bill's own number, when it is among the things already read. */
const nameOf = (things, kind, billId) => things.find((t) => t.kind === kind && t.id === billId);

async function checkup(prisma, { user, things, shops, support, events, signedInOn }, { now = new Date() } = {}) {
    const lately = new Date(now.getTime() - LATELY);
    const id = user.id;
    const [deletion, payments, withdrawals, problems] = await Promise.all([
        prisma.accountDeletionRequest.findFirst({ where: { userId: id, activeKey: { not: null } }, select: { status: true, scheduledFor: true } }),
        prisma.outsidePayment.findMany({
            where: { payer: id, test: false, OR: [{ status: { in: ['WAITING', 'PROBLEM'] } }, { refundState: { in: ['OWED', 'SENT'] } }] },
            orderBy: { updatedAt: 'desc' }, take: 10,
            select: { kind: true, billId: true, amount: true, status: true, refundState: true, refundAmount: true, refundOwedAt: true, refundSentAt: true, updatedAt: true, profile: { select: { id: true, businessName: true } } },
        }),
        prisma.withdrawal.findMany({ where: { userId: id, status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 5, select: { id: true, amountGhs: true, createdAt: true } }),
        prisma.shopOrderProblem.findMany({
            where: { customerId: id, status: 'OPEN' }, orderBy: { createdAt: 'asc' }, take: 5,
            select: { orderId: true, what: true, wants: true, createdAt: true, order: { select: { orderRef: true } } },
        }),
    ]);

    const found = [];
    const say = (weight, code, facts = {}) => found.push({ weight, code, ...facts });

    if (user.isDeleted) say('STOPS', 'ACCOUNT_GONE');
    if (user.banStatus !== 'ACTIVE') say('STOPS', 'BANNED', { until: user.banUntil });
    if (user.lockedUntil && user.lockedUntil > now) say('STOPS', 'LOCKED_OUT', { until: user.lockedUntil });
    if (deletion) say('STOPS', 'LEAVING', { until: deletion.scheduledFor });

    // A sign-in that was refused: how often, and whether they got in after it.
    const refusedAtTheDoor = events.filter((e) => e.kind === 'REFUSED' && e.at >= lately && /^POST \/api\/auth\//.test(e.door));
    if (refusedAtTheDoor.length > 0) {
        const last = refusedAtTheDoor[0];
        const cameIn = events.some((e) => e.kind === 'SIGN_IN' && e.at > last.at);
        say(cameIn ? 'KNOW' : 'STOPS', 'SIGN_IN_REFUSED', {
            times: refusedAtTheDoor.reduce((n, e) => n + e.times, 0), at: last.at, reason: last.code, status: last.status, cameInAfter: cameIn,
        });
    }

    for (const p of payments) {
        const thing = nameOf(things, p.kind, p.billId);
        const facts = {
            kind: p.kind, billId: p.billId, reference: thing?.reference ?? null,
            business: { id: p.profile.id, name: p.profile.businessName }, amountGhs: cedis(p.amount),
        };
        if (p.refundState === 'OWED') say('STOPS', 'MONEY_BACK_OWED', { ...facts, amountGhs: cedis(p.refundAmount), at: p.refundOwedAt });
        else if (p.refundState === 'SENT') say('CARE', 'MONEY_BACK_NOT_CONFIRMED', { ...facts, amountGhs: cedis(p.refundAmount), at: p.refundSentAt });
        else if (p.status === 'PROBLEM') say('STOPS', 'PAYMENT_NOT_FOUND', { ...facts, at: p.updatedAt });
        else if (now - p.updatedAt > PAYMENT_LATE) say('CARE', 'PAYMENT_NOT_ANSWERED', { ...facts, at: p.updatedAt });
    }
    for (const w of withdrawals) say('CARE', 'WITHDRAWAL_WAITING', { withdrawalId: w.id, amountGhs: cedis(w.amountGhs), at: w.createdAt });
    for (const p of problems) say('CARE', 'ORDER_PROBLEM', { billId: p.orderId, reference: p.order?.orderRef ?? null, what: p.what, wants: p.wants, at: p.createdAt });
    for (const t of things) {
        if (RAN_OUT.has(t.why) && t.endedAt && t.endedAt >= lately) {
            say('KNOW', 'RAN_OUT', { kind: t.kind, billId: t.id, reference: t.reference, reason: t.why, business: t.business, at: t.endedAt });
        }
    }

    for (const shop of shops.owns) {
        const business = { id: shop.id, name: shop.name };
        if (shop.isSuspended) say('STOPS', 'SHOP_SUSPENDED', { business, reason: shop.suspendReason });
        else if (shop.kybStatus === 'PENDING') say('CARE', 'SHOP_PAPERS_WAITING', { business });
        else if (shop.isPausedByOwner) say('KNOW', 'SHOP_CLOSED_BY_OWNER', { business });
    }
    if (user.kycStatus === 'PENDING') say('CARE', 'PAPERS_WAITING');
    if (user.kycStatus === 'REJECTED') say('CARE', 'PAPERS_REFUSED');
    if (user.proofOfResidencyStatus === 'PENDING_REVIEW') say('CARE', 'ADDRESS_WAITING');
    if (user.proofOfResidencyStatus === 'REJECTED') say('CARE', 'ADDRESS_REFUSED');

    for (const c of support) {
        if (OWED.includes(c.status)) say('CARE', 'WE_OWE_AN_ANSWER', { conversationId: c.id, reference: c.reference, at: c.waitingSince });
    }
    // Signed in on a phone, and no address to send its notices to.
    if (!user.fcmToken && signedInOn.some((s) => s.door === 'APP')) say('CARE', 'NO_NOTICES');
    if (!user.discoverable) say('KNOW', 'HIDDEN_FROM_SEARCH');

    return found.map((f, n) => [f, n]).sort(([a, x], [b, y]) => ORDER[a.weight] - ORDER[b.weight] || x - y).map(([f]) => f);
}

module.exports = { checkup };
