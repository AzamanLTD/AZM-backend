// services/support/links.js — the order, stay, trip or payment a conversation
// is about. A person can only point at their own.
'use strict';

const { SupportError, invalid } = require('./rules');

const BUSINESS = { select: { businessName: true } };
const MONEY = { amountGhs: true, amountUsdc: true };

const LINKS = {
    ORDER: {
        table: 'businessOrder', owner: 'customerId',
        select: { orderRef: true, title: true, status: true, createdAt: true, businessProfile: BUSINESS, ...MONEY },
        read: (row) => ({ reference: row.orderRef, title: row.title, at: row.createdAt }),
    },
    STAY: {
        table: 'reservation', owner: 'customerId',
        select: { reservationRef: true, status: true, startDatetime: true, businessProfile: BUSINESS, ...MONEY },
        read: (row) => ({ reference: row.reservationRef, title: null, at: row.startDatetime }),
    },
    TRIP: {
        table: 'transitBooking', owner: 'customerId',
        select: {
            bookingRef: true, status: true, pickupAddress: true, dropoffAddress: true,
            scheduledAt: true, createdAt: true, businessProfile: BUSINESS, ...MONEY,
        },
        read: (row) => ({
            reference: row.bookingRef, title: `${row.pickupAddress} to ${row.dropoffAddress}`, at: row.scheduledAt || row.createdAt,
        }),
    },
    PAYMENT: {
        table: 'transactionHistory', owner: 'userId',
        select: { type: true, status: true, createdAt: true, ...MONEY },
        read: (row) => ({ reference: null, title: row.type, at: row.createdAt }),
    },
};

/** Cedis when the record has them; null, never zero, when it has no amount. */
function amountOf({ amountGhs, amountUsdc }) {
    if (amountGhs != null) return { amount: amountGhs.toString(), currency: 'GHS' };
    if (amountUsdc != null && !amountUsdc.isZero()) return { amount: amountUsdc.toString(), currency: 'USDC' };
    return { amount: null, currency: null };
}

/** The link to store, checked to belong to this person; null when none was sent. */
async function ownLink(prisma, userId, link) {
    if (link === undefined || link === null) return null;
    const kind = Object.hasOwn(LINKS, link.type) ? LINKS[link.type] : null;
    if (!kind || typeof link.id !== 'string' || !link.id || link.id.length > 64) {
        throw invalid('INVALID_LINK', 'Choose an order, stay, trip or payment of yours.');
    }
    const row = await prisma[kind.table].findFirst({ where: { id: link.id, [kind.owner]: userId }, select: { id: true } });
    if (!row) throw new SupportError(404, 'LINK_NOT_FOUND', 'This order, stay, trip or payment could not be found.');
    return { linkType: link.type, linkId: link.id };
}

/** What the link shows, or null when there is none or it is gone. */
async function linkedThing(prisma, { userId, linkType, linkId }) {
    if (!linkType) return null;
    const { table, owner, select, read } = LINKS[linkType];
    const row = await prisma[table].findFirst({ where: { id: linkId, [owner]: userId }, select });
    if (!row) return null;
    return {
        type: linkType, id: linkId, ...read(row),
        status: row.status, businessName: row.businessProfile?.businessName ?? null, ...amountOf(row),
    };
}

module.exports = { ownLink, linkedThing };
