// services/reservationLifecycleService.js
// =============================================================================
// r29 P0 — authoritative Reservation lifecycle/economic boundary.
//
// Every terminal lifecycle operation claims the escrow first (when present)
// and the Reservation second, inside ONE PostgreSQL transaction. All competing
// operations use this order, so cancellation/check-in/no-show cannot deadlock
// through inverted locks and exactly one economic fact can win.
// =============================================================================

const { occupyAssignedRoom } = require('./occupyAssignedRoom');
const { REFUND_CAUSE, refundsFeeNow } = require('./feeRefundPolicy');
const { isPaidStay, noShowCutoff } = require('./paidStayPolicy');
const { bookingTerms, cancellationShareBps } = require('./stayPenaltyTerms');
const { randomUUID } = require('crypto');
const { keepsBooking } = require('./outsidePayments/record');
const { released } = require('./outsidePayments/history');
const {
    _refundBookingEscrowTx,
    _releaseBookingEscrowTx,
    _splitReleaseFundedEscrowTx,
    REFUND_CLAIMABLE,
    RELEASE_CLAIMABLE,
} = require('./bookingEscrowService');

const CUSTODY_STATES = new Set(['DISPUTED', 'ADMIN_REVIEW']);
const fail = (code, message = code) => {
    const err = new Error(message);
    err.code = code;
    return err;
};

const loadAggregate = (tx, reservationId) => tx.reservation.findUnique({
    where: { id: reservationId },
    include: { escrow: true, businessProfile: true },
});

const claimReservation = async (tx, { reservationId, from, where = {}, data }) => {
    const claimed = await tx.reservation.updateMany({
        where: { id: reservationId, status: { in: from }, ...where },
        data,
    });
    if (claimed.count !== 1) throw fail('RESERVATION_STATE_CONFLICT');
    return tx.reservation.findUnique({ where: { id: reservationId } });
};

const expireDraftEscrow = async (tx, escrow) => {
    if (!escrow || escrow.status !== 'DRAFT') return;
    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrow.id, status: 'DRAFT' },
        data: { status: 'EXPIRED' },
    });
    if (claim.count !== 1) throw fail('ESCROW_STATE_CONFLICT');
};


const runConvergent = async (prisma, reservationId, targetStatus, work, { onConverge = null } = {}) => {
    try {
        return await prisma.$transaction(work);
    } catch (err) {
        // A same-operation contender can read the old aggregate before
        // blocking on the winner's escrow row. Converge from the committed
        // reservation fact after rollback; different terminal facts conflict.
        if (['ESCROW_ALREADY_FINALIZED', 'ESCROW_STATE_CONFLICT', 'RESERVATION_STATE_CONFLICT'].includes(err.code)) {
            const current = await prisma.reservation.findUnique({ where: { id: reservationId } });
            if (current?.status === targetStatus) {
                // r29: convergence is right for an idempotent retry and wrong
                // for a one-use credential. The caller decides which it is;
                // the default (null) keeps every existing path unchanged.
                if (onConverge) return onConverge(current);
                return current;
            }
        }
        throw err;
    }
};


const confirmReservation = async (prisma, { reservationId, businessProfileId, businessNotes = null }) => {
    const confirmedAt = new Date();
    return prisma.$transaction(async (tx) => {
        const claimed = await tx.reservation.updateMany({
            where: {
                id: reservationId,
                businessProfileId,
                status: 'PENDING',
            },
            data: {
                status: 'CONFIRMED',
                confirmedAt,
                businessNotes,
                // Yes to what the guest asked for: other dates offered
                // meanwhile are off the table.
                proposedStartDatetime: null,
                proposedEndDatetime: null,
                counterProposeMessage: null,
                counterProposedAt: null,
            },
        });

        if (claimed.count !== 1) {
            const current = await tx.reservation.findUnique({
                where: { id: reservationId },
                select: { businessProfileId: true, status: true },
            });
            if (!current || current.businessProfileId !== businessProfileId) {
                throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
            }
            throw fail('RESERVATION_CONFIRM_CONFLICT', `Reservation is already ${current.status}.`);
        }

        return tx.reservation.findUnique({ where: { id: reservationId } });
    });
};

const cancelReservation = async (prisma, { reservationId, customerId }) =>
    runConvergent(prisma, reservationId, 'CANCELLED_CUSTOMER', async (tx) => {
        const reservation = await loadAggregate(tx, reservationId);
        if (!reservation || reservation.customerId !== customerId) {
            throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        }
        if (reservation.status === 'CANCELLED_CUSTOMER') return reservation;
        if (!['PENDING', 'CONFIRMED'].includes(reservation.status)) {
            throw fail('RESERVATION_NOT_CANCELLABLE', `Cannot cancel a reservation with status ${reservation.status}.`);
        }

        const escrow = reservation.escrow;
        if (escrow && CUSTODY_STATES.has(escrow.status)) {
            throw fail('ESCROW_IN_DISPUTE', 'Reservation funds are in dispute custody.');
        }
        // A paid stay cancelled late (inside the hotel's window, or from the
        // check-in day): the hotel keeps the share the guest agreed to when
        // they paid; the rest comes back.
        const terms = bookingTerms(reservation);
        const shareBps = cancellationShareBps(terms, reservation.startDatetime);
        if (escrow && REFUND_CLAIMABLE.includes(escrow.status) && shareBps > 0) {
            await _splitReleaseFundedEscrowTx(tx, {
                escrowId: escrow.id,
                penaltyPct: shareBps / 10000,
                maxPct: 1,
                reason: Date.now() >= new Date(reservation.startDatetime).getTime()
                    ? 'Cancelled on the check-in day'
                    : `Late cancellation (within ${terms.lateCancelHours} hours of the check-in day)`,
                bookingType: 'RESERVATION',
                bookingId: reservation.id,
                releaseRef: randomUUID(),
                refundRef: randomUUID(),
                bookingOutcome: 'CANCELLED_CUSTOMER',
            });
            return tx.reservation.findUnique({ where: { id: reservationId } });
        }
        if (escrow && REFUND_CLAIMABLE.includes(escrow.status)) {
            await _refundBookingEscrowTx(tx, {
                escrowId: escrow.id,
                reference: randomUUID(),
                refundFee: await refundsFeeNow(tx, REFUND_CAUSE.CUSTOMER_CANCELLED),
            });
        } else if (escrow?.status === 'DRAFT') {
            await expireDraftEscrow(tx, escrow);
        } else if (escrow && !['REFUNDED', 'EXPIRED'].includes(escrow.status)) {
            throw fail('ESCROW_ECONOMIC_CONFLICT', `Escrow is already ${escrow.status}.`);
        }

        return claimReservation(tx, {
            reservationId,
            from: ['PENDING', 'CONFIRMED'],
            data: { status: 'CANCELLED_CUSTOMER', cancelledAt: new Date() },
        });
    });

// Release a PENDING reservation automatically (order/booking expiry, 17 Dec
// 2026), through the same economics as the other cancellations: a funded
// escrow is refunded (fee included, REFUND_CAUSE.EXPIRED: the booking did not
// take place), a draft one expires. Only a PENDING reservation created at or
// before `cutoff` can be released, re-checked in the claim's own conditional
// UPDATE, so a stay confirmed or paid at the same instant wins and any refund
// rolls back with the refused claim.
// reason is 'UNPAID_TIMEOUT' (CANCELLED_CUSTOMER: the guest did not pay) or
// 'NOT_ACCEPTED_TIMEOUT' (CANCELLED_BUSINESS: the business did not answer).
const expirePendingReservation = async (prisma, { reservationId, reason, cutoff, asOf = new Date() }) => {
    if (!['UNPAID_TIMEOUT', 'NOT_ACCEPTED_TIMEOUT'].includes(reason)) throw fail('BAD_REASON', 'Unknown expiry reason.');
    if (!(cutoff instanceof Date)) throw fail('BAD_CUTOFF', 'A cutoff time is required.');
    const target = reason === 'NOT_ACCEPTED_TIMEOUT' ? 'CANCELLED_BUSINESS' : 'CANCELLED_CUSTOMER';
    return runConvergent(prisma, reservationId, target, async (tx) => {
        const reservation = await loadAggregate(tx, reservationId);
        if (!reservation) throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        if (reservation.status === target) return reservation;
        if (reservation.status !== 'PENDING') {
            throw fail('RESERVATION_NOT_CANCELLABLE', `Reservation is ${reservation.status}, not pending.`);
        }
        // The guest says they paid the hotel. The row is held first, so a proof
        // sent at the same moment is either seen here or comes too late.
        await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id" = ${reservationId} FOR UPDATE`;
        if (await keepsBooking(tx, 'STAY', reservationId)) {
            throw fail('RESERVATION_NOT_CANCELLABLE', 'A payment for this reservation is being checked.');
        }
        const escrow = reservation.escrow;
        if (escrow && CUSTODY_STATES.has(escrow.status)) {
            throw fail('ESCROW_IN_DISPUTE', 'Reservation funds are in dispute custody.');
        }
        if (escrow && REFUND_CLAIMABLE.includes(escrow.status)) {
            await _refundBookingEscrowTx(tx, {
                escrowId: escrow.id,
                reference: randomUUID(),
                refundFee: await refundsFeeNow(tx, REFUND_CAUSE.EXPIRED),
            });
        } else if (escrow?.status === 'DRAFT') {
            await expireDraftEscrow(tx, escrow);
        } else if (escrow && !['REFUNDED', 'EXPIRED'].includes(escrow.status)) {
            throw fail('ESCROW_ECONOMIC_CONFLICT', `Escrow is already ${escrow.status}.`);
        }
        const freed = await claimReservation(tx, {
            reservationId,
            from: ['PENDING'],
            // A deadline moved while this ran (other dates were offered or
            // answered) wins as well.
            where: {
                createdAt: { lte: cutoff },
                ...(reason === 'NOT_ACCEPTED_TIMEOUT' ? { OR: [{ expiresAt: null }, { expiresAt: { lte: asOf } }] } : {}),
            },
            data: { status: target, cancelledAt: new Date(), cancelReason: reason },
        });
        if (!escrow) await released(tx, { kind: 'STAY', id: reservationId, business: reservation.businessProfileId, reason });
        return freed;
    });
};

// The hotel cancels a stay it cannot honour (or declines a request): a paid
// stay is refunded in the same transaction as the claim, the Azaman fee
// included (feeRefundPolicy: the business cancelled).
//
// unansweredAsOf (the request-expiry sweep): close it only while it is still
// an unanswered request at that moment (PENDING, and started or 72h old, and
// past the deadline it was given, if any: a hotel's answer window, or the time
// a guest has to answer other dates. A hotel's night starts at midnight, so
// without the deadline a request for tonight was closed within the hour),
// re-checked in the claim's own conditional UPDATE, so a business confirming
// (or a guest's deposit confirming it) at the same instant wins and the
// refund rolls back with the refused claim.
const REQUEST_ANSWER_WINDOW_MS = 72 * 60 * 60 * 1000;
const _unansweredWhere = (asOf) => ({
    AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { lte: asOf } }] },
        { OR: [
            { startDatetime: { lte: asOf } },
            { createdAt: { lte: new Date(asOf.getTime() - REQUEST_ANSWER_WINDOW_MS) } },
        ] },
    ],
});
const _isUnanswered = (r, asOf) => r.status === 'PENDING'
    && (!r.expiresAt || new Date(r.expiresAt) <= asOf)
    && ((r.startDatetime && new Date(r.startDatetime) <= asOf)
        || (r.createdAt && new Date(r.createdAt).getTime() <= asOf.getTime() - REQUEST_ANSWER_WINDOW_MS));

// onOwed hears what the hotel has to give back of money paid to it directly
// (services/outsidePayments/refunds), to announce after the commit.
const businessCancelReservation = async (prisma, { reservationId, businessProfileId, reason = null, unansweredAsOf = null, actorUserId = null, onOwed = null }) =>
    runConvergent(prisma, reservationId, 'CANCELLED_BUSINESS', async (tx) => {
        const reservation = await loadAggregate(tx, reservationId);
        if (!reservation || reservation.businessProfileId !== businessProfileId) {
            throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        }
        if (reservation.status === 'CANCELLED_BUSINESS') return reservation;
        if (unansweredAsOf && !_isUnanswered(reservation, unansweredAsOf)) {
            throw fail('RESERVATION_ANSWERED', 'This request was answered or changed; it is not expired.');
        }
        if (!['PENDING', 'CONFIRMED'].includes(reservation.status)) {
            throw fail('RESERVATION_NOT_CANCELLABLE', `Cannot cancel a reservation with status ${reservation.status}.`);
        }
        const escrow = reservation.escrow;
        if (escrow && CUSTODY_STATES.has(escrow.status)) {
            throw fail('ESCROW_IN_DISPUTE', 'Reservation funds are in dispute custody.');
        }
        // An expired request did not take place (REFUND_CAUSE.EXPIRED);
        // otherwise the business cancelled. Both give the fee back by
        // default; each is set separately in the Fee Lab.
        if (escrow && REFUND_CLAIMABLE.includes(escrow.status)) {
            await _refundBookingEscrowTx(tx, {
                escrowId: escrow.id,
                reference: randomUUID(),
                refundFee: await refundsFeeNow(tx, unansweredAsOf ? REFUND_CAUSE.EXPIRED : REFUND_CAUSE.BUSINESS_CANCELLED),
            });
        } else if (escrow?.status === 'DRAFT') {
            await expireDraftEscrow(tx, escrow);
        } else if (escrow && !['REFUNDED', 'EXPIRED'].includes(escrow.status)) {
            throw fail('ESCROW_ECONOMIC_CONFLICT', `Escrow is already ${escrow.status}.`);
        }
        const cancelled = await claimReservation(tx, {
            reservationId,
            from: unansweredAsOf ? ['PENDING'] : ['PENDING', 'CONFIRMED'],
            where: unansweredAsOf ? _unansweredWhere(unansweredAsOf) : {},
            data: {
                status: 'CANCELLED_BUSINESS',
                cancelledAt: new Date(),
                ...(reason ? { businessNotes: String(reason).slice(0, 500) } : {}),
            },
        });
        const owed = await require('./outsidePayments/refunds').oweForCancelled(tx, { kind: 'STAY', id: reservationId, actor: actorUserId ?? 0 });
        if (owed && onOwed) onOwed(owed);
        return cancelled;
    });

// method: 'QR' (the guest's own QR, qrCheckInService) or 'MANUAL' (staff by
// hand). A reservation whose money is held in Azaman (a paid stay, a funded
// deposit) never checks in by hand: its check-in is what pays the business,
// so it takes the guest's QR, or an ID check (stayCheckInService, which holds
// the money until the guest confirms). The rule lives here so no caller can
// skip it.
//
// businessProfileId is the business the caller acts for (businessActor or
// requirePermission), and the reservation must be that business's own. It
// was the owner's user id, compared with the reservation's business owner:
// staff of one of an owner's businesses could act on the reservations of
// the owner's other businesses. Businesses are compared by id, here, in
// markNoShowReservation and in checkOutReservation.
const checkInReservation = async (prisma, { reservationId, businessProfileId, requireFreshClaim = false, method = 'MANUAL' }) => {
    // A QR token is a ONE-USE credential; a staff retry on the same reservation
    // is not. `requireFreshClaim` keeps the convergent default for the manual
    // path and makes the token path refuse any use that did not itself perform
    // the transition. PostgreSQL arbitrates the race inside claimReservation's
    // conditional UPDATE, so exactly one caller can claim.
    const refuseIfConverged = requireFreshClaim
        ? () => { throw fail('RESERVATION_ALREADY_CHECKED_IN', 'This reservation has already been checked in.'); }
        : null;
    return runConvergent(prisma, reservationId, 'CHECKED_IN', async (tx) => {
        const reservation = await loadAggregate(tx, reservationId);
        if (!reservation || !businessProfileId || reservation.businessProfileId !== businessProfileId) {
            throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        }
        if (reservation.status === 'CHECKED_IN') {
            if (requireFreshClaim) {
                throw fail('RESERVATION_ALREADY_CHECKED_IN', 'This reservation has already been checked in.');
            }
            return reservation;
        }
        if (reservation.status !== 'CONFIRMED') {
            throw fail('RESERVATION_NOT_CHECKIN_READY', `Reservation is ${reservation.status}, cannot check in.`);
        }

        const escrow = reservation.escrow;
        if (escrow && CUSTODY_STATES.has(escrow.status)) {
            throw fail('ESCROW_IN_DISPUTE', 'Reservation funds are in dispute custody.');
        }
        if (method !== 'QR' && escrow && RELEASE_CLAIMABLE.includes(escrow.status)) {
            throw fail('QR_CHECKIN_REQUIRED', "This stay is paid in Azaman. Scan the guest's check-in QR, or check them in by ID check.");
        }
        if (escrow && RELEASE_CLAIMABLE.includes(escrow.status)) {
            await _releaseBookingEscrowTx(tx, { escrowId: escrow.id, reference: randomUUID() });
        } else if (escrow?.status === 'DRAFT') {
            await expireDraftEscrow(tx, escrow);
        } else if (escrow && !['SETTLED', 'EXPIRED'].includes(escrow.status)) {
            throw fail('ESCROW_ECONOMIC_CONFLICT', `Escrow is already ${escrow.status}.`);
        }

        const at = new Date();
        const checkedIn = await claimReservation(tx, {
            reservationId,
            from: ['CONFIRMED'],
            data: { status: 'CHECKED_IN', checkedInAt: at },
        });
        await occupyAssignedRoom(tx, reservation, at);
        return checkedIn;
    }, { onConverge: refuseIfConverged });
};

const markNoShowReservation = async (prisma, { reservationId, businessProfileId = null, worker = false }) =>
    runConvergent(prisma, reservationId, 'NO_SHOW', async (tx) => {
        const reservation = await loadAggregate(tx, reservationId);
        if (!reservation) throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        if (!worker && (!businessProfileId || reservation.businessProfileId !== businessProfileId)) {
            throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        }
        if (reservation.status === 'NO_SHOW') return reservation;
        if (reservation.status !== 'CONFIRMED') {
            throw fail('RESERVATION_NOT_NO_SHOW_READY', `Reservation is ${reservation.status}, cannot mark no-show.`);
        }
        // A stay paid in the app stays open for a late arrival until noon on
        // the check-out day (paidStayPolicy); any other reservation is a
        // no-show from its end.
        const cutoff = noShowCutoff(reservation);
        if (reservation.checkedInAt || reservation.endDatetime >= cutoff) {
            throw fail('RESERVATION_NOT_NO_SHOW_READY', isPaidStay(reservation)
                ? 'A paid stay can be marked no-show from noon on its check-out day.'
                : 'Reservation cannot be marked no-show before its end time.');
        }

        const escrow = reservation.escrow;
        if (escrow && CUSTODY_STATES.has(escrow.status)) {
            throw fail('ESCROW_IN_DISPUTE', 'Reservation funds remain in dispute custody.');
        }

        const penaltyPct = reservation.noShowPenaltyPct != null ? Number(reservation.noShowPenaltyPct) : null;
        const penaltyFlatUsdc = reservation.noShowPenaltyUsdc != null ? Number(reservation.noShowPenaltyUsdc) : null;
        const hasPenalty = (penaltyPct != null && penaltyPct > 0) || (penaltyFlatUsdc != null && penaltyFlatUsdc > 0);

        if (escrow && REFUND_CLAIMABLE.includes(escrow.status)) {
            if (hasPenalty) {
                await _splitReleaseFundedEscrowTx(tx, {
                    escrowId: escrow.id,
                    penaltyPct,
                    penaltyFlatUsdc,
                    // A stay paid under the hotel's terms carries the share
                    // the guest agreed to (within the limit then); older
                    // bookings keep the historical 50% cap.
                    ...(bookingTerms(reservation) ? { maxPct: 1 } : {}),
                    reason: worker ? 'Reservation no-show sweep' : 'Business marked reservation no-show',
                    bookingType: 'RESERVATION',
                    bookingId: reservation.id,
                    releaseRef: randomUUID(),
                    refundRef: randomUUID(),
                    reservationClaimWhere: {
                        checkedInAt: null,
                        endDatetime: { lt: cutoff },
                    },
                });
                return tx.reservation.findUnique({ where: { id: reservationId } });
            }
            await _refundBookingEscrowTx(tx, {
                escrowId: escrow.id,
                reference: randomUUID(),
                refundFee: await refundsFeeNow(tx, REFUND_CAUSE.NO_SHOW),
            });
        } else if (escrow?.status === 'DRAFT') {
            await expireDraftEscrow(tx, escrow);
        } else if (escrow && !['REFUNDED', 'EXPIRED'].includes(escrow.status)) {
            throw fail('ESCROW_ECONOMIC_CONFLICT', `Escrow is already ${escrow.status}.`);
        }

        return claimReservation(tx, {
            reservationId,
            from: ['CONFIRMED'],
            where: {
                checkedInAt: null,
                endDatetime: { lt: cutoff },
            },
            data: {
                status: 'NO_SHOW',
                penaltyChargedAt: hasPenalty ? new Date() : null,
                penaltyAmountUsdc: hasPenalty ? 0 : null,
            },
        });
    });

const checkOutReservation = async (prisma, { reservationId, businessProfileId }) =>
    runConvergent(prisma, reservationId, 'CHECKED_OUT', async (tx) => {
        // A room move can change the room we must release. The first folio
        // writer can also create a tab where there was no row to lock. Take
        // the same stay lock first, then read both the room and the bill.
        if (businessProfileId && typeof tx.$queryRaw === 'function') {
            await tx.$queryRaw`SELECT id FROM "Reservation"
                WHERE id = ${reservationId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
        }
        const reservation = await loadAggregate(tx, reservationId);
        if (!reservation || !businessProfileId || reservation.businessProfileId !== businessProfileId) {
            throw fail('RESERVATION_NOT_FOUND', 'Reservation not found.');
        }
        if (reservation.status === 'CHECKED_OUT') return reservation;
        if (reservation.status !== 'CHECKED_IN') {
            throw fail('RESERVATION_NOT_CHECKOUT_READY', `Reservation is ${reservation.status}, cannot check out.`);
        }
        // The room bill must be settled first (ROOM_BILL_OPEN); an empty one
        // is closed here. services/stayFolioService.
        await require('./stayFolioService').assertSettledForCheckout(tx, reservationId);
        const checkedOut = await claimReservation(tx, {
            reservationId,
            from: ['CHECKED_IN'],
            data: { status: 'CHECKED_OUT', checkedOutAt: new Date() },
        });

        // A hotel stay (its serviceItemId is one of this business's rooms)
        // frees its room, in this same transaction. Check-out used to leave
        // the room OCCUPIED with currentReservationId set, so it could not be
        // cleaned, re-let or walked into until someone fixed it by hand.
        // Any other reservation is unchanged.
        const room = reservation.serviceItemId
            ? await tx.hotelRoom.findFirst({
                where: { id: reservation.serviceItemId, businessProfileId: reservation.businessProfileId },
                select: { id: true },
            })
            : null;
        if (room) {
            const scope = { id: room.id, businessProfileId: reservation.businessProfileId };
            const released = { currentReservationId: null, checkedInAt: null, checkoutDueAt: null };
            // An out-of-service room (MAINTENANCE) stays out of service: if
            // this stay holds it, the hold is released and the status kept.
            await tx.hotelRoom.updateMany({
                where: { ...scope, currentReservationId: reservationId, status: 'MAINTENANCE' },
                data: released,
            });
            // Any other room this stay holds, or that nothing holds, is
            // released as needing cleaning (DIRTY). A room another stay holds
            // is never touched.
            await tx.hotelRoom.updateMany({
                where: {
                    ...scope,
                    status: { not: 'MAINTENANCE' },
                    OR: [{ currentReservationId: reservationId }, { currentReservationId: null }],
                },
                data: { status: 'DIRTY', ...released },
            });
            // A room another stay now holds (check-in does not take the room,
            // so a walk-in can be in it) gets no checkout clean: it is not
            // being left. Otherwise the checkout clean, as the hotel ops
            // service creates it, or the clean already open for the room; it
            // moves the free room on to CLEANING (never a MAINTENANCE one),
            // the state completing the task returns to AVAILABLE from.
            const after = await tx.hotelRoom.findFirst({ where: scope, select: { currentReservationId: true } });
            if (after && after.currentReservationId == null) {
                const { HotelOpsService } = require('./businessOS/hotelOpsService');
                await new HotelOpsService(tx).generateHousekeepingTask(reservationId, reservation.businessProfileId);
            }
        }
        return checkedOut;
    }).then(async result => {
        await require('./ownerActivity').activity(prisma, 'reservation', reservationId);
        return result;
    });

module.exports = {
    REQUEST_ANSWER_WINDOW_MS,
    unansweredWhere: _unansweredWhere,
    confirmReservation,
    cancelReservation,
    expirePendingReservation,
    businessCancelReservation,
    checkInReservation,
    checkOutReservation,
    markNoShowReservation,
};
