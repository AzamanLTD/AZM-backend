// services/disputeView.js
// =============================================================================
// ONE DISPUTE, AS SOMEBODY IN IT SEES IT
//
// A notice says "Dispute updated" and carries only the dispute's id. This
// answers what the reader needs next: what it is about (the order, stay, trip
// or table, by the number they know), how much is held, when it was opened,
// whether it has been decided and what was decided.
//
//   • Only the two people whose money it is can read it. Anybody else gets the
//     same answer as for an id that does not exist.
//   • The reason is given back only to the person who wrote it, and the
//     reviewer's own notes to nobody: neither was written for the other side.
//   • An amount is given only when the held money is cedis. Otherwise it is
//     null, never 0.
// =============================================================================

const RULINGS = { FULL_RELEASE: 'PAID_OUT', FULL_REFUND: 'REFUNDED', SPLIT: 'SPLIT' };

const business = { select: { id: true, businessName: true } };

// What the held money was for: at most one of these is set on an escrow.
const ABOUT_SELECT = {
    ticketId: true,
    businessOrder: { select: { id: true, orderRef: true, businessProfile: business } },
    reservation: { select: { id: true, reservationRef: true, businessProfile: business } },
    transitBooking: { select: { id: true, bookingRef: true, businessProfile: business } },
    dineInTab: { select: { id: true, businessProfile: business } },
};

const DISPUTE_SELECT = {
    id: true, raisedById: true, reason: true, status: true, ruling: true,
    payerPct: true, payeePct: true, resolvedAt: true, createdAt: true,
    escrow: {
        select: {
            payerId: true, payeeId: true, currency: true, amountGhs: true,
            ...ABOUT_SELECT,
        },
    },
};

function _about(escrow) {
    const of = (kind, row, reference) => ({
        kind,
        id: row.id,
        reference: reference || null,
        businessName: (row.businessProfile && row.businessProfile.businessName) || null,
    });
    if (escrow.businessOrder) return of('ORDER', escrow.businessOrder, escrow.businessOrder.orderRef);
    if (escrow.reservation) return of('RESERVATION', escrow.reservation, escrow.reservation.reservationRef);
    if (escrow.transitBooking) return of('TRIP', escrow.transitBooking, escrow.transitBooking.bookingRef);
    if (escrow.dineInTab) return of('TABLE', escrow.dineInTab, null);
    return { kind: 'AGREEMENT', id: escrow.ticketId, reference: null, businessName: null };
}

/** The dispute for one of its two sides, or null when it is not theirs to read. */
async function readDispute(prisma, { disputeId, userId }) {
    const row = await prisma.escrowDispute.findUnique({
        where: { id: String(disputeId) },
        select: DISPUTE_SELECT,
    });
    if (!row || !row.escrow) return null;
    const { escrow } = row;
    if (escrow.payerId !== userId && escrow.payeeId !== userId) return null;

    const decided = row.status === 'RESOLVED';
    const inCedis = escrow.currency === 'GHS' && escrow.amountGhs != null;
    const share = (value) => (value == null ? null : Number(value));
    return {
        id: row.id,
        state: decided ? 'DECIDED' : 'IN_REVIEW',
        // The side of the money the reader is on.
        side: escrow.payerId === userId ? 'PAYER' : 'PAYEE',
        openedByMe: row.raisedById === userId,
        reason: row.raisedById === userId ? row.reason : null,
        openedAt: row.createdAt,
        decidedAt: decided ? row.resolvedAt : null,
        outcome: decided ? (RULINGS[row.ruling] || null) : null,
        payerPercent: decided && row.ruling === 'SPLIT' ? share(row.payerPct) : null,
        payeePercent: decided && row.ruling === 'SPLIT' ? share(row.payeePct) : null,
        amountGhs: inCedis ? Number(escrow.amountGhs).toFixed(2) : null,
        about: _about(escrow),
    };
}

/**
 * What each of a page of disputes is about, for the people of Azaman who rule
 * on them: { [escrowId]: { kind, id, reference, businessName } }.
 */
async function aboutEscrows(prisma, escrowIds) {
    if (!escrowIds.length) return {};
    const rows = await prisma.smartEscrow.findMany({
        where: { id: { in: escrowIds } },
        select: { id: true, ...ABOUT_SELECT },
    });
    return Object.fromEntries(rows.map((row) => [row.id, _about(row)]));
}

module.exports = { readDispute, aboutEscrows, DISPUTE_SELECT };
