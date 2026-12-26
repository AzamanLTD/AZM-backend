// services/people/person.js
// =============================================================================
// Everything under one person, on one page, for whoever helps them: who they
// are and how they get in, what they bought and booked, the money they and a
// business still wait for, their shops and work, their savings groups, what
// they wrote to Azaman, and the phones they are signed in on.
//
// Never here, for anybody: the words, pictures and voice notes they sent to
// other people, their identity papers, their PIN, or where they live. Opening
// the page is written down, with the name of who opened it.
//
// Two views. FULL is for administrators with the right to see people. SUPPORT
// is for the support desk: the email and phone number in part, no addresses of
// their phones, no balance, and only how often they were reported.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');
const { SupportError, referenceOf } = require('../support/rules');
const { activityOf } = require('../activity/read');
const { PERSON, shown } = require('./find');
const { checkup } = require('./checkup');

const EACH = 15;
// The same page opened again within the half hour is one look, not many.
const ONE_LOOK = 30 * 60 * 1000;

const BUSINESS = { select: { id: true, businessName: true, logoUrl: true, category: true } };
const newest = (by = 'createdAt') => ({ orderBy: { [by]: 'desc' }, take: EACH });
const cedis = (value) => (value === null || value === undefined ? null : value.toString());
const place = (b) => (b ? { id: b.id, name: b.businessName, logoUrl: b.logoUrl, category: b.category } : null);

const noSuchPerson = () => new SupportError(404, 'USER_NOT_FOUND', 'There is no such person.');

// What was bought and booked. `kind` is what the customer's own payment row
// (OutsidePayment.kind) calls it, so the money can be put beside it.
const THINGS = [
    {
        kind: 'ORDER', table: 'businessOrder', whose: 'customerId', by: 'createdAt',
        select: { orderRef: true, title: true, status: true, shopStage: true, amountGhs: true, cancelReason: true, cancelledAt: true, createdAt: true, businessProfile: BUSINESS },
        read: (r) => ({ reference: r.orderRef, title: r.title, at: r.createdAt, stage: r.shopStage, amountGhs: cedis(r.amountGhs), why: r.cancelReason, endedAt: r.cancelledAt }),
    },
    {
        kind: 'TABLE', table: 'dineInTab', whose: 'customerId', by: 'openedAt',
        select: { status: true, grandTotalGhs: true, openedAt: true, closedAt: true, partySize: true, table: { select: { label: true } }, businessProfile: BUSINESS },
        read: (r) => ({ reference: null, title: r.table?.label ?? null, at: r.openedAt, amountGhs: cedis(r.grandTotalGhs), endedAt: r.closedAt, people: r.partySize }),
    },
    {
        kind: 'TABLE_BOOKING', table: 'tableBooking', whose: 'customerId', by: 'createdAt',
        select: { bookingRef: true, status: true, startsAt: true, partySize: true, createdAt: true, cancelledAt: true, businessProfileId: true },
        read: (r) => ({ reference: r.bookingRef, title: null, at: r.createdAt, starts: r.startsAt, amountGhs: null, people: r.partySize, endedAt: r.cancelledAt }),
    },
    {
        kind: 'STAY', table: 'reservation', whose: 'customerId', by: 'createdAt',
        select: {
            reservationRef: true, status: true, startDatetime: true, endDatetime: true, dayStay: true, amountGhs: true, partySize: true,
            cancelReason: true, cancelledAt: true, createdAt: true, businessProfile: BUSINESS,
        },
        read: (r) => ({
            reference: r.reservationRef, title: null, dayStay: r.dayStay, at: r.createdAt, starts: r.startDatetime, ends: r.endDatetime,
            amountGhs: cedis(r.amountGhs), people: r.partySize, why: r.cancelReason, endedAt: r.cancelledAt,
        }),
    },
    {
        kind: 'SEAT', table: 'transitBooking', whose: 'customerId', by: 'createdAt',
        select: { bookingRef: true, status: true, pickupAddress: true, dropoffAddress: true, scheduledAt: true, amountGhs: true, cancelReason: true, createdAt: true, businessProfile: BUSINESS },
        read: (r) => ({
            reference: r.bookingRef, title: `${r.pickupAddress} to ${r.dropoffAddress}`, at: r.createdAt, starts: r.scheduledAt,
            amountGhs: cedis(r.amountGhs), why: r.cancelReason,
        }),
    },
    {
        kind: 'INVOICE', table: 'businessInvoice', whose: 'customerId', by: 'createdAt',
        select: { invoiceRef: true, status: true, billTotalGhs: true, dueDate: true, paidAt: true, createdAt: true, businessProfile: BUSINESS },
        // A bill nobody has sent yet is the business's own paper.
        where: { status: { not: 'DRAFT' } },
        read: (r) => ({ reference: r.invoiceRef, title: null, at: r.createdAt, starts: r.dueDate, amountGhs: cedis(r.billTotalGhs), endedAt: r.paidAt }),
    },
];

async function thingsOf(prisma, userId) {
    const lists = await Promise.all(THINGS.map(async ({ kind, table, whose, by, select, where, read }) => {
        const mine = { [whose]: userId, ...where };
        const [rows, total] = await Promise.all([
            prisma[table].findMany({ where: mine, select: { id: true, ...select }, ...newest(by) }), prisma[table].count({ where: mine }),
        ]);
        // A table booking names its business by number only.
        const named = rows.some((r) => r.businessProfileId)
            ? new Map((await prisma.businessProfile.findMany({ where: { id: { in: rows.map((r) => r.businessProfileId) } }, ...BUSINESS })).map((b) => [b.id, b])) : null;
        return {
            kind, total,
            rows: rows.map((r) => ({ kind, id: r.id, status: r.status, business: place(r.businessProfile || named?.get(r.businessProfileId)), ...read(r) })),
        };
    }));
    const bills = lists.flatMap((l) => l.rows.map((r) => ({ kind: r.kind, billId: r.id })));
    const paid = bills.length === 0 ? [] : await prisma.outsidePayment.findMany({
        where: { payer: userId, OR: bills.map(({ kind, billId }) => ({ kind, billId })) },
        select: { kind: true, billId: true, status: true, refundState: true },
    });
    const money = new Map(paid.map((p) => [`${p.kind}:${p.billId}`, { status: p.status, refund: p.refundState }]));
    return {
        counts: Object.fromEntries(lists.map((l) => [l.kind, l.total])),
        list: lists.flatMap((l) => l.rows).map((r) => ({ ...r, payment: money.get(`${r.kind}:${r.id}`) ?? null }))
            .sort((a, b) => b.at - a.at),
    };
}

async function shopsOf(prisma, userId) {
    const [owns, works] = await Promise.all([
        prisma.businessProfile.findMany({
            where: { userId }, orderBy: { createdAt: 'asc' },
            select: { id: true, bizId: true, businessName: true, logoUrl: true, category: true, kybStatus: true, isSuspended: true, suspendReason: true, isPausedByOwner: true, isTesting: true, createdAt: true },
        }),
        prisma.businessEmployee.findMany({
            where: { userId }, orderBy: { createdAt: 'desc' }, take: EACH,
            select: { id: true, title: true, status: true, hireDate: true, terminationDate: true, businessProfile: BUSINESS },
        }),
    ]);
    return {
        owns: owns.map(({ businessName, ...b }) => ({ ...b, name: businessName })),
        works: works.map(({ businessProfile, ...w }) => ({ ...w, business: place(businessProfile) })),
    };
}

async function wroteToUs(prisma, userId) {
    const rows = await prisma.supportConversation.findMany({
        where: { userId }, orderBy: { lastMessageAt: 'desc' }, take: EACH,
        select: { id: true, number: true, kind: true, topic: true, status: true, createdAt: true, lastMessageAt: true, waitingSince: true, assignedTo: { select: { id: true, username: true, displayName: true } } },
    });
    return rows.map(({ number, ...c }) => ({ ...c, reference: referenceOf(number) }));
}

const savingsOf = async (prisma, userId) => (await prisma.susuMember.findMany({
    where: { userId }, take: EACH, orderBy: { susu: { createdAt: 'desc' } },
    select: { id: true, status: true, susu: { select: { id: true, status: true, startDate: true, frozenAt: true, groupChat: { select: { name: true } } } } },
})).map(({ susu: g, ...m }) => ({ ...m, groupId: g.id, name: g.groupChat?.name ?? null, groupStatus: g.status, startDate: g.startDate, frozen: Boolean(g.frozenAt) }));

async function reportsOf(prisma, userId, { full }) {
    const about = { targetUserId: userId };
    const [made, received, waiting, rows] = await Promise.all([
        prisma.contentReport.count({ where: { reporterId: userId } }),
        prisma.contentReport.count({ where: about }),
        prisma.contentReport.count({ where: { ...about, status: { in: ['OPEN', 'REVIEWING'] } } }),
        full ? prisma.contentReport.findMany({
            where: about, orderBy: { createdAt: 'desc' }, take: EACH,
            // Not who reported them, nor what was in it: the reports page has that.
            select: { id: true, targetType: true, reason: true, status: true, createdAt: true },
        }) : [],
    ]);
    return { made, received, waiting, list: rows };
}

/** Written before anything is shown. If it cannot be written, nothing is. */
async function writeDown(prisma, { actor, ipAddress, view, now }, userId) {
    const target = { targetType: 'USER', targetId: String(userId) };
    const lately = await prisma.auditLog.findFirst({
        where: { actorId: actor.id, action: 'OPEN_PERSON', ...target, createdAt: { gte: new Date(now.getTime() - ONE_LOOK) } }, select: { id: true },
    });
    if (lately) return;
    await audit(prisma, { actorId: actor.id, actorName: actor.username, action: 'OPEN_PERSON', ...target, ipAddress, metadata: { view } }, { throwOnError: true });
}

/**
 * @param {{ view: 'FULL'|'SUPPORT', actor: object, ipAddress?: string }} by
 */
async function everythingOf(prisma, id, { view, actor, ipAddress = null, now = new Date() }) {
    const userId = Number(id);
    if (!Number.isInteger(userId) || userId < 1 || userId > 2147483647) throw noSuchPerson();
    const full = view === 'FULL';
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            ...PERSON, bio: true, country: true, phoneVerified: true, banUntil: true, kycStatus: true, proofOfResidencyStatus: true,
            googleId: true, appleId: true, pinHash: true, isTwoFactorEnabled: true, lockedUntil: true, fcmToken: true,
            discoverable: true, strikeCount: true, nativeGhsBalance: true,
        },
    });
    if (!user) throw noSuchPerson();
    await writeDown(prisma, { actor, ipAddress, view, now }, userId);

    const {
        googleId, appleId, pinHash, isTwoFactorEnabled, lockedUntil, fcmToken, nativeGhsBalance, discoverable, strikeCount, ...who
    } = user;
    const [things, shops, support, savings, reports, activity, groups, friends] = await Promise.all([
        thingsOf(prisma, userId), shopsOf(prisma, userId), wroteToUs(prisma, userId), savingsOf(prisma, userId),
        reportsOf(prisma, userId, { full }), activityOf(prisma, userId),
        prisma.groupMember.count({ where: { userId, removedAt: null } }),
        prisma.friendship.count({ where: { status: 'ACCEPTED', OR: [{ requesterId: userId }, { addresseeId: userId }] } }),
    ]);
    const signedInOn = activity.signedInOn.map(({ address, ...s }) => (full ? { address, ...s } : s));
    const facts = {
        user, things: things.list, shops, support, events: activity.events, signedInOn: activity.signedInOn,
    };
    return {
        view,
        person: {
            ...shown(who, { contacts: full }),
            waysIn: { google: Boolean(googleId), apple: Boolean(appleId), twoFactor: isTwoFactorEnabled, launcherPin: Boolean(pinHash) },
            lockedUntil: lockedUntil && lockedUntil > now ? lockedUntil : null,
            noticesReach: Boolean(fcmToken), discoverable, strikeCount,
            ...(full ? { balanceGhs: cedis(nativeGhsBalance) } : {}),
        },
        mayBeWrong: await checkup(prisma, facts, { now }),
        things, shops, savings, support, reports, signedInOn,
        circle: { groups, friends },
        activity: {
            keepDays: activity.keepDays, made: activity.made,
            // The desk sees when they came in and what refused them, not all they did.
            events: full ? activity.events : activity.events.filter((e) => e.kind !== 'DID').map(({ address: _whereFrom, ...e }) => e),
            next: full ? activity.next : null,
        },
    };
}

module.exports = { everythingOf };
