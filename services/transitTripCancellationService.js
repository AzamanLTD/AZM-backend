// services/transitTripCancellationService.js
// =============================================================================
// r27 / P0-A — Transactionally authoritative transit trip cancellation.
//
// The old route marked a trip CANCELLED and its active bookings CANCELLED but
// never resolved the funded customer escrows: a customer's locked money stayed
// locked until some later expiry/dispute mechanism. Worse, the route's
// booking update used a non-existent `transitTripId` column, so any
// cancellation with bookings 500'd AFTER the trip was already marked
// CANCELLED (half-completed, non-atomic, funds stranded).
//
// This service guarantees, per booking, in ONE database transaction:
//   • the booking's status claim (PENDING/CONFIRMED/CHECKED_IN → CANCELLED)
//   • the canonical escrow refund (services/bookingEscrowService
//     _refundBookingEscrowTx — same economic identity, ledger entry,
//     TransactionHistory row and idempotency key as every other refund)
//
// Invariants (proven in __tests__/r27-transit-trip-cancellation-escrow.test.js):
//   1. Tenant scope: only the owning business can cancel (findFirst with
//      businessProfileId; mismatch = 404, never a leak).
//   2. Exactly-once economics: the escrow refund is a CAS on the escrow's
//      claimable status (FUNDED/IN_PROGRESS/PENDING_SETTLEMENT → REFUNDED) plus
//      the ledger's idempotency key. Retries and racing cancellations converge.
//   3. No false success: a booking is only reported REFUNDED when its escrow
//      committed REFUNDED and the payer's locked balance was restored in the
//      SAME transaction. Any booking failure rolls back its own booking+refund
//      pair and is reported explicitly; the trip is only flipped to CANCELLED
//      when every eligible booking resolved.
//   4. Recoverable partial failure: a failed booking remains in its prior
//      active state, so a retry of the same route re-resolves it. Retrying
//      after full success performs zero economic mutations.
//   5. Already-finalized escrows (REFUNDED/RELEASED/EXPIRED) never receive a
//      second economic mutation; DISPUTED escrows stay in the dispute
//      channel's custody and are reported distinctly, never as refunded.
//
// Seats paid to the operator directly have no money in Azaman. In the same
// transaction as the booking's cancellation the operator is noted as owing that
// money back (services/outsidePayments/refunds); it sends it itself and the
// passenger says whether it came.
//
// The route holds NO refund/ledger logic of its own.
// =============================================================================

const { REFUND_CAUSE, refundsFeeNow } = require('./feeRefundPolicy');
const { randomUUID } = require('crypto');
const { Prisma } = require('@prisma/client');
const {
    _refundBookingEscrowTx,
    REFUND_CLAIMABLE,
} = require('./bookingEscrowService');
const { crewOf, tellCrew } = require('./businessOS/crewService');
const { LIVE_CREW } = require('./businessOS/rideTrips');
const { waitingOn } = require('./businessOS/cargoService');
const logger = require('../src/config/logger');

// NOTE: 'CHECKED_IN' is NOT a TransitBookingStatus enum value — the old route
// filtered on it and PrismaClientValidationError'd on EVERY call before any
// mutation. Check-in state lives in TransitBooking.checkedInAt (on CONFIRMED),
// so PENDING + CONFIRMED is the complete cancellable-active set. IN_PROGRESS
// rides are not cancellable (the ride already started).
const ACTIVE_BOOKING_STATUSES = ['PENDING', 'CONFIRMED'];

// Finalized escrow states that must never be economically mutated again.
const ALREADY_FINALIZED = ['REFUNDED', 'RELEASED', 'EXPIRED'];

const _summary = (outcomes) => {
    const by = (outcome) => outcomes.filter((o) => o.outcome === outcome).length;
    return {
        refunded: by('REFUNDED'),
        cancelledWithoutEscrow: by('CANCELLED_NO_ESCROW'),
        escrowAlreadyFinalized: by('ESCROW_ALREADY_FINALIZED'),
        escrowDisputed: by('ESCROW_DISPUTED'),
        alreadyResolved: by('ALREADY_RESOLVED'),
        failed: by('FAILED'),
        // Counter tickets paid in cash: the operator gives that cash back at
        // the counter (Azaman never held it).
        counterCashToRefund: outcomes.filter((o) => o.counterCash && o.outcome === 'CANCELLED_NO_ESCROW').length,
        // Paid to the operator directly by people with an Azaman account.
        toGiveBack: {
            payments: outcomes.filter((o) => o.toGiveBackGhs).length,
            amountGhs: outcomes.reduce((sum, o) => sum.plus(o.toGiveBackGhs || 0), new Prisma.Decimal(0)).toFixed(2),
        },
    };
};

// Legacy callers use a separate transaction for each booking. A reviewed
// cancellation already holds the relevant rows in one transaction.
const _resolveBookings = async (prisma, bookings, { actorUserId, told, reviewed }) => {
    const run = reviewed ? (work) => work(prisma) : (work) => prisma.$transaction(work);
    const { oweForCancelled } = require('./outsidePayments/refunds');
    const outcomes = [];

    for (const booking of bookings) {
        const entry = {
            bookingId: booking.id,
            customerId: booking.customerId,
            amountUsdc: Number(booking.amountUsdc),
            counterCash: !!(booking.metadata && booking.metadata.channel === 'COUNTER' && booking.metadata.paidBy === 'CASH'),
        };
        try {
            const result = await run(async (tx) => {
                // 1. Claim the booking (guarded, idempotent). count 0 means a
                //    racing actor (worker/another cancellation) already moved
                //    it out of the active set.
                const claim = await tx.transitBooking.updateMany({
                    where: { id: booking.id, status: { in: ACTIVE_BOOKING_STATUSES } },
                    data: {
                        status: 'CANCELLED',
                        // So the cash still to give back can be listed again later.
                        ...(entry.counterCash ? { metadata: { ...booking.metadata, cancelledWithTrip: true } } : {}),
                    },
                });

                if (reviewed && ACTIVE_BOOKING_STATUSES.includes(booking.status) && claim.count !== 1) {
                    throw new Error('Booking changed during cancellation');
                }

                // 2. Resolve the escrow, if any, through the canonical refund.
                //    Re-read inside the tx: the load above is advisory only.
                if (booking.escrowId) {
                    const escrow = await tx.smartEscrow.findUnique({ where: { id: booking.escrowId } });
                    if (escrow && REFUND_CLAIMABLE.includes(escrow.status)) {
                        const reference = randomUUID();
                        // The operator cancelled the trip: the fee comes
                        // back too (feeRefundPolicy).
                        const refunded = await _refundBookingEscrowTx(tx, {
                            escrowId: escrow.id,
                            reference,
                            refundFee: await refundsFeeNow(tx, REFUND_CAUSE.BUSINESS_CANCELLED),
                        });
                        return {
                            outcome: 'REFUNDED', escrowStatus: 'REFUNDED', refundReference: reference,
                            feeRefundedUsdc: refunded ? refunded.feeRefundedUsdc : 0,
                            feeRefundOwedUsdc: refunded ? refunded.feeRefundOwedUsdc : 0,
                        };
                    }
                    if (escrow && escrow.status === 'DISPUTED') {
                        // Dispute resolution owns the money; never mutate it
                        // here. Booking cancellation still removes the
                        // booking from the no-show worker's CONFIRMED set.
                        return { outcome: 'ESCROW_DISPUTED', escrowStatus: 'DISPUTED' };
                    }
                    if (escrow && ALREADY_FINALIZED.includes(escrow.status)) {
                        // Already resolved by the canonical contract (prior
                        // refund/release/expiry). No second economic mutation.
                        return {
                            outcome: claim.count === 1 ? 'ESCROW_ALREADY_FINALIZED' : 'ALREADY_RESOLVED',
                            escrowStatus: escrow.status,
                        };
                    }
                    if (escrow) {
                        // DRAFT (never funded) or any unexpected state: no
                        // money is locked, so cancellation is safe, but the
                        // state is surfaced rather than silently dropped.
                        return { outcome: 'CANCELLED_NO_ESCROW', escrowStatus: escrow.status };
                    }
                    return { outcome: 'CANCELLED_NO_ESCROW', escrowStatus: null };
                }
                if (claim.count !== 1) return { outcome: 'ALREADY_RESOLVED', escrowStatus: null };
                const owed = await oweForCancelled(tx, { kind: 'SEAT', id: booking.id, actor: actorUserId ?? 0 });
                return { outcome: 'CANCELLED_NO_ESCROW', escrowStatus: null, ...(owed ? { owed, toGiveBackGhs: owed.amount } : {}) };
            });
            const { owed, ...outcome } = result;
            if (owed) told.push(owed);
            outcomes.push({ ...entry, ...outcome });
        } catch (err) {
            if (reviewed) throw err; // Roll back the entire reviewed snapshot.
            // The whole booking+refund pair rolled back: the booking stays in
            // its prior active state, recoverable by retrying this same route.
            logger.error({ err: err.message, bookingId: booking.id },
                '[transitTripCancellation] booking cancellation rolled back');
            outcomes.push({ ...entry, outcome: 'FAILED', error: err.message });
        }
    }

    return outcomes;
};

/** Best effort, after the commit: a notice can never announce a change that rolled back. */
const _tellPassengers = async (app, { trip, outcomes, told }) => {
    const { announce } = require('./outsidePayments');
    for (const owed of told) {
        try { await announce(app, owed); } catch (err) { logger.warn({ err }, '[transitTripCancellation] refund notice failed'); }
    }
    const notify = app.get('notificationService');
    if (!notify || typeof notify.sendNotification !== 'function') return;
    // Those who are owed money were told so above.
    const others = outcomes.filter((o) => o.customerId != null && !o.toGiveBackGhs && ['CANCELLED_NO_ESCROW', 'REFUNDED'].includes(o.outcome));
    for (const o of others) {
        try {
            await notify.sendNotification({
                userId: o.customerId, category: 'GENERAL', title: 'Trip cancelled',
                body: `${trip.origin} to ${trip.destination} was cancelled by the operator.${o.outcome === 'REFUNDED' ? ' Your money is back in your wallet.' : ''}`,
                actionPayload: { route: '/marketplace/transit/my-trips', action: 'TRANSIT_TRIP_CANCELLED', type: 'TRANSIT_TRIP_CANCELLED', bookingId: o.bookingId, tripId: trip.id },
            });
        } catch (err) {
            logger.warn({ err, bookingId: o.bookingId }, '[transitTripCancellation] could not tell a passenger');
        }
    }
};

/**
 * People who bought at the counter have no account: they hear by SMS when that
 * switch is on and the business's SMS is connected (as for a delay). Whoever is
 * not reached is counted, so the operator can call.
 */
const _tellCounterBuyers = async (prisma, { trip, bookings, outcomes }) => {
    const { queueSms, SMS_NOTICE_EVENT } = require('./transitCounterSaleService');
    const { saidTime } = require('./businessOS/rideTrips');
    const said = { bySms: 0, notReached: 0 };
    const gone = new Map(outcomes.filter((o) => o.customerId == null && o.outcome === 'CANCELLED_NO_ESCROW').map((o) => [o.bookingId, o]));
    for (const booking of bookings.filter((b) => gone.has(b.id))) {
        const buyer = booking.metadata && booking.metadata.buyer;
        const sms = await queueSms(prisma, {
            businessProfileId: trip.businessProfileId,
            phone: buyer && typeof buyer === 'object' ? buyer.phone : null,
            message: `Trip cancelled: ${trip.origin} to ${trip.destination}, ${saidTime(trip.departureAt)}, will not run.`
                + `${gone.get(booking.id).counterCash ? ' Bring your ticket to the counter to get your money back.' : ''} Ref ${booking.bookingRef}.`,
            eventType: SMS_NOTICE_EVENT,
        });
        said[sms.status === 'QUEUED' ? 'bySms' : 'notReached'] += 1;
    }
    return said;
};

/** Cash tickets this trip's cancellation ended: the counter gives that money back. */
const _counterCash = async (prisma, tripId) => {
    const rows = await prisma.transitBooking.findMany({
        where: { tripId, status: 'CANCELLED', customerId: null, metadata: { path: ['cancelledWithTrip'], equals: true } },
        select: { id: true, bookingRef: true, currency: true, amountGhs: true, metadata: true },
        orderBy: { createdAt: 'asc' },
    });
    const known = rows.filter((b) => b.currency === 'GHS' && b.amountGhs != null);
    return {
        tickets: rows.length,
        // Unknown when a ticket has no cedi price: null, never a smaller sum.
        amountGhs: known.length === rows.length ? known.reduce((sum, b) => sum.plus(b.amountGhs), new Prisma.Decimal(0)).toFixed(2) : null,
        list: rows.map((b) => {
            const buyer = b.metadata && b.metadata.buyer && typeof b.metadata.buyer === 'object' ? b.metadata.buyer : {};
            return {
                bookingId: b.id, bookingRef: b.bookingRef, name: buyer.name || null, phone: buyer.phone || null,
                amountGhs: b.currency === 'GHS' && b.amountGhs != null ? b.amountGhs.toFixed(2) : null,
            };
        }),
    };
};

// Lock the trip first, as seat allocation and trip reassignment do. After
// that, a new booking cannot claim capacity. Each booking is also the parent
// lock used by direct payment confirmation, even before a payment row exists.
async function reviewedCancellation(tx, input) {
    const { tripId, businessProfileId, cancellationReview } = input;
    // Passenger cancellation can restore capacity after locking its booking.
    // Fail fast instead of waiting across these two lock orders. As in the
    // passenger path, pin escrow first and reject a concurrently linked row.
    const locked = await tx.$queryRaw`SELECT id FROM "TransitTrip"
        WHERE id = ${tripId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE NOWAIT`;
    if (!locked.length) return { notFound: true };
    const escrows = await tx.$queryRaw`SELECT id FROM "SmartEscrow"
        WHERE id IN (SELECT "escrowId" FROM "TransitBooking" WHERE "tripId" = ${tripId})
        ORDER BY id FOR UPDATE NOWAIT`;
    const pinned = new Set(escrows.map(e => e.id));
    const bookings = await tx.$queryRaw`SELECT id, "escrowId" FROM "TransitBooking"
        WHERE "tripId" = ${tripId} ORDER BY id FOR UPDATE NOWAIT`;
    if (bookings.some(b => b.escrowId && !pinned.has(b.escrowId))) return { reviewChanged: true };
    await tx.$executeRaw`SELECT id FROM "TransitBookingSeat"
        WHERE "tripId" = ${tripId} ORDER BY id FOR UPDATE NOWAIT`;
    await tx.$executeRaw`SELECT id FROM "OutsidePayment" WHERE kind = 'SEAT'
        AND "billId" IN (SELECT id FROM "TransitBooking" WHERE "tripId" = ${tripId})
        ORDER BY id FOR UPDATE NOWAIT`;
    const { tripReport } = require('./transitTripSettlement');
    const report = await tripReport(tx, { tripId, businessProfileId });
    if (report.cancellationReview !== cancellationReview ||
        !['SCHEDULED', 'ACTIVE', 'BOARDING', 'DELAYED'].includes(report.trip.status) ||
        report.trip.departedAt || report.trip.arrivedAt) {
        return { reviewChanged: true };
    }
    return _cancel(tx, input, true);
}

const _cancel = async (prisma, { tripId, businessProfileId, actorUserId = null }, reviewed) => {
    const told = [];
    // Tenant-scoped load. Eligible bookings: still active, OR already
    // CANCELLED with a still-claimable escrow (legacy stranding recovery —
    // the old route could cancel a booking while leaving its escrow funded).
    const trip = await prisma.transitTrip.findFirst({
        where: { id: tripId, businessProfileId },
        include: {
            bookings: {
                where: {
                    OR: [
                        { status: { in: ACTIVE_BOOKING_STATUSES } },
                        { status: 'CANCELLED', escrow: { status: { in: REFUND_CLAIMABLE } } },
                    ],
                },
                include: { escrow: true },
            },
        },
    });
    if (!trip) {
        return { notFound: true };
    }

    const outcomes = await _resolveBookings(prisma, trip.bookings, { actorUserId, told, reviewed });

    let summary = _summary(outcomes);
    let crew = [];
    const bookings = [...trip.bookings];

    // 3. Flip the trip to CANCELLED only when every eligible booking resolved.
    //    CAS-guarded: a racing cancellation that already flipped the trip is
    //    the same terminal state, and a partial failure leaves the trip active
    //    so the operation is honestly retryable.
    if (summary.failed === 0) {
        const flip = await prisma.transitTrip.updateMany({
            where: { id: tripId, businessProfileId, status: { not: 'CANCELLED' } },
            data: { status: 'CANCELLED' },
        });
        if (reviewed && flip.count !== 1) throw new Error('Trip changed during cancellation');
        // Its crew is free again. Whoever is claimed here is told once.
        crew = await crewOf(prisma, { businessProfileId, tripId });
        if (crew.length) {
            const freed = await prisma.driverAssignment.updateMany({ where: { id: { in: crew.map((row) => row.id) }, status: { in: LIVE_CREW } }, data: { status: 'CANCELLED' } });
            if (!freed.count) crew = [];
        }

        // 4. A booking that committed between the load above and the flip
        //    (a wallet payment racing this cancellation) is not in the
        //    snapshot. Once the trip is CANCELLED no new booking can commit
        //    (bookSeats' capacity claim requires a bookable trip), so ONE
        //    fresh sweep resolves every straggler.
        // The reviewed path has locked the trip before loading all bookings.
        const late = reviewed ? [] : await prisma.transitBooking.findMany({
            where: {
                tripId,
                OR: [
                    { status: { in: ACTIVE_BOOKING_STATUSES } },
                    { status: 'CANCELLED', escrow: { status: { in: REFUND_CLAIMABLE } } },
                ],
                id: { notIn: outcomes.map(o => o.bookingId) },
            },
            include: { escrow: true },
        });
        if (late.length > 0) {
            bookings.push(...late);
            outcomes.push(...await _resolveBookings(prisma, late, { actorUserId, told, reviewed }));
            summary = _summary(outcomes);
        }
    }

    return { trip, outcomes, summary, bookings, crew, told };
};

/**
 * cancelTripWithRefunds — cancel a business transit trip and resolve every
 * funded customer escrow through the canonical refund authority.
 *
 * @param {PrismaClient} prisma
 * @param {object} args
 *   tripId: the trip's id
 *   businessProfileId: the caller's resolved business profile (tenant scope)
 *   actorUserId: who cancels, for the history of what is owed back
 *   app: when given, passengers are told once everything has committed
 *
 * @returns {object} {
 *   notFound?: true,                                  // trip not in tenant scope
 *   cancelled: boolean,                               // trip reached CANCELLED
 *   tripId, tripStatus,
 *   summary: { refunded, cancelledWithoutEscrow, escrowAlreadyFinalized,
 *              escrowDisputed, alreadyResolved, failed },
 *   bookings: [{ bookingId, customerId, amountUsdc, outcome, escrowStatus,
 *                 refundReference?, error? }],
 * }
 */
const cancelTripWithRefunds = async (prisma, input) => {
    const { tripId, businessProfileId, actorUserId = null, app = null, cancellationReview } = input;
    if (cancellationReview !== undefined &&
        (typeof cancellationReview !== 'string' || !/^[a-f0-9]{64}$/.test(cancellationReview))) {
        return { invalidReview: true };
    }
    let result;
    if (cancellationReview === undefined) {
        result = await _cancel(prisma, input, false);
    } else {
        try {
            result = await prisma.$transaction((tx) => reviewedCancellation(tx, input), { timeout: 30000 });
        } catch (err) {
            if (err.code === 'P2034' || err.code === '55P03' ||
                (err.code === 'P2010' && ['55P03', '40P01'].includes(err.meta?.code))) {
                return { reviewChanged: true };
            }
            logger.error({ code: err.code, tripId }, '[transitTripCancellation] reviewed cancellation unconfirmed');
            throw Object.assign(new Error('Cancellation could not be confirmed. Refresh the trip before trying again.'), {
                statusCode: 503, code: 'TRIP_CANCELLATION_UNCONFIRMED',
            });
        }
    }
    if (result.notFound || result.reviewChanged) return result;
    const { trip, outcomes, summary, bookings, crew, told } = result;
    // Only announce a reviewed cancellation after the transaction commits.
    let counterBuyersTold = null;
    if (app) {
        await _tellPassengers(app, { trip, outcomes, told });
        counterBuyersTold = await _tellCounterBuyers(prisma, { trip, bookings, outcomes });
        await tellCrew(app, { rows: crew, kind: 'CANCELLED', except: actorUserId });
    }

    const tripAfter = await prisma.transitTrip.findUnique({ where: { id: tripId }, select: { status: true } });

    return {
        // Cancelled means the trip flipped AND every booking resolved. A
        // failure in the post-flip sweep leaves the trip CANCELLED with an
        // unresolved booking; that is a partial failure (retry is safe: a
        // cancelled trip's active bookings are reprocessed), never success.
        cancelled: tripAfter?.status === 'CANCELLED' && summary.failed === 0,
        tripId,
        tripStatus: tripAfter?.status,
        summary,
        bookings: outcomes,
        // Cash to give back at the counter: { tickets, amountGhs, list }. The
        // same answer when the trip is cancelled again.
        counterCash: await _counterCash(prisma, tripId),
        // Counter buyers told now: { bySms, notReached }.
        counterBuyersTold,
        // Parcels still on this trip, to be moved to another one.
        parcels: await waitingOn(prisma, { businessProfileId, tripId }),
    };
};

module.exports = {
    cancelTripWithRefunds,
    ACTIVE_BOOKING_STATUSES,
    REFUND_CLAIMABLE,
};
