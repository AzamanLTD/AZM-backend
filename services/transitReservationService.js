// services/transitReservationService.js
// =============================================================================
// Ride: reserving seats and paying the operator directly (24 Dec 2026).
//
// A reservation is a PENDING TransitBooking with seats and no escrow: nothing
// was paid in Azaman. The passenger pays the operator (at the station, by
// their mobile money) and the operator confirms it here.
//
//   How long the seats are kept (ride.reserveHoldMinutes and
//   ride.reserveCutoffMinutes, platform settings with a business override):
//     the earlier of "that many minutes from now" and "that many minutes
//     before departure", so the operator still has time to sell a seat nobody
//     paid for. When the cutoff is already near or past, the seats are kept
//     for half the time left, at most LATE_HOLD_MINUTES. A coach that leaves
//     in under 2 x MIN_HOLD_MINUTES is not reservable: buy at the station.
//     The moment is fixed on the booking (expiresAt) and shown to the
//     passenger; workers/transitBookingExpiryWorker releases the seats.
//
//   How one person cannot block a coach (assertMayReserveTx): at most
//     ride.reserveSeatsPerTrip unpaid seats on one trip, unpaid reservations
//     on at most ride.reserveOpenTrips trips at once, and
//     MAX_RELEASED_PER_TRIP reservations given up or lapsed on one trip. All
//     counted under a per-passenger lock inside the booking's transaction, so
//     requests sent together cannot pass it together. Wallet pay is not
//     affected.
//
//   Confirming (confirmReservation): the operator, or staff who sell at the
//     counter or manage trips, keep the seat, and say whether they were paid.
//     "Paid" is only ever what a named person at the operator recorded
//     (metadata.directPayment, with an audit row in the same transaction). It
//     is never an Azaman payment, and nobody confirms their own reservation.
//     A fare taken after boarding is still recorded, also once the trip ended.
//
//   Releasing (releaseReservation): the same staff put unpaid seats back on
//     sale. A seat with a payment recorded is not released from here.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const settings = require('./orderExpirySettingsService');
const fares = require('./transitFares');
const proofs = require('./outsidePayments/record');
const { addIncome } = require('./outsidePayments/income');
const { audit } = require('../utils/audit');
const logger = require('../src/config/logger');

const MINUTE_MS = 60 * 1000;
const LATE_HOLD_MINUTES = 30;
const MIN_HOLD_MINUTES = 10;
const MAX_RELEASED_PER_TRIP = 3;
const WARN_BEFORE_MINUTES = 30;
const PAID_METHODS = Object.freeze(['CASH', 'MOMO', 'BANK', 'CARD', 'OTHER']);
const CLOSED_TRIP_STATUSES = ['CANCELLED', 'ARRIVED', 'COMPLETED'];
// Boarded: the seat needs no confirming, but the fare may still come in.
const BOARDED_STATUSES = ['IN_PROGRESS', 'COMPLETED'];
const PASSENGER_LINK = Object.freeze({ route: '/bookings?tab=trips', action: 'OPEN_TRANSIT_TRIPS' });

const _err = (code, message, httpStatus = 409) =>
    Object.assign(new Error(message), { code, httpStatus, status: httpStatus });
const _meta = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const _plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** "24 Dec, 14:30 (GMT)": Ghana keeps GMT all year. */
const _when = (at) => {
    const d = new Date(at);
    const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    return `${day}, ${d.toISOString().slice(11, 16)} (GMT)`;
};

/** What the operator recorded about a payment made to them directly, or null. */
const directPaymentOf = (booking) => {
    const p = _meta(_meta(booking && booking.metadata).directPayment);
    return p.at && p.by != null ? p : null;
};

/**
 * Until when a reservation made at `now` is kept, or null when the coach
 * leaves too soon to reserve. Pure.
 */
const heldUntil = ({ departureAt, now = Date.now(), holdMinutes, cutoffMinutes }) => {
    const full = now + holdMinutes * MINUTE_MS;
    if (!departureAt) return new Date(full);
    const departure = new Date(departureAt).getTime();
    const cutoff = departure - cutoffMinutes * MINUTE_MS;
    if (cutoff - now >= LATE_HOLD_MINUTES * MINUTE_MS) return new Date(Math.min(full, cutoff));
    const late = Math.min(LATE_HOLD_MINUTES * MINUTE_MS, (departure - now) / 2);
    if (late < MIN_HOLD_MINUTES * MINUTE_MS) return null;
    return new Date(Math.min(full, now + late));
};

/** The settings a reservation on this business's trip is made under. */
const reservationTerms = async (prisma, { businessProfileId, departureAt, now = Date.now() }) => {
    if (departureAt && new Date(departureAt).getTime() <= now) {
        throw _err('TRIP_DEPARTED', 'This trip has already left.');
    }
    const [holdMinutes, cutoffMinutes, seatsPerTrip, openTrips] = await Promise.all([
        settings.resolveMinutes(prisma, 'ride.reserveHoldMinutes', businessProfileId),
        settings.resolveMinutes(prisma, 'ride.reserveCutoffMinutes', businessProfileId),
        settings.resolveCount(prisma, 'ride.reserveSeatsPerTrip', businessProfileId),
        settings.resolveCount(prisma, 'ride.reserveOpenTrips'),
    ]);
    const expiresAt = heldUntil({ departureAt, now, holdMinutes, cutoffMinutes });
    if (!expiresAt) {
        throw _err('TOO_LATE_TO_RESERVE', 'This coach leaves too soon to reserve a seat. Buy your ticket from the operator.');
    }
    return { expiresAt, seatsPerTrip, openTrips };
};

/**
 * Inside the booking's transaction, before anything is written: may this
 * passenger hold `seats` more unpaid seats on this trip? One request per
 * passenger at a time from here to the commit.
 */
const assertMayReserveTx = async (tx, { customerId, tripId, seats, seatsPerTrip, openTrips }) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`transit-reserve:${customerId}`}))`;
    const open = await tx.transitBooking.findMany({
        where: { customerId, status: 'PENDING', tripId: { not: null } },
        select: { id: true, tripId: true },
    });
    const here = open.filter((b) => b.tripId === tripId).map((b) => b.id);
    const seatsHere = here.length ? await tx.transitBookingSeat.count({ where: { bookingId: { in: here } } }) : 0;
    if (seatsHere + seats > seatsPerTrip) {
        throw _err('RESERVATION_SEAT_LIMIT', `You can reserve up to ${_plural(seatsPerTrip, 'seat')} on one trip before paying. `
            + (seatsHere > 0 ? `You already have ${seatsHere}.` : 'Call the operator for a bigger group.'));
    }
    if (here.length === 0 && new Set(open.map((b) => b.tripId)).size >= openTrips) {
        throw _err('RESERVATION_LIMIT',
            `You have unpaid seats on ${_plural(openTrips, 'trip')}. Pay the operator or cancel one, then reserve again.`);
    }
    const released = await tx.transitBooking.count({ where: { customerId, tripId, status: 'CANCELLED', escrowId: null } });
    if (released >= MAX_RELEASED_PER_TRIP) {
        throw _err('RESERVED_TOO_OFTEN',
            `You have reserved on this trip ${released} times without keeping the seats. Buy your ticket from the operator.`);
    }
};

/**
 * A departure moved: an unpaid reservation is never kept past the new
 * cutoff. A later departure does not add time. Same transaction as the move.
 */
const shortenHoldsTx = async (tx, { tripId, departureAt, now = Date.now() }) => {
    const trip = await tx.transitTrip.findUnique({ where: { id: tripId }, select: { businessProfileId: true } });
    if (!trip) return 0;
    const cutoffMinutes = await settings.resolveMinutes(tx, 'ride.reserveCutoffMinutes', trip.businessProfileId);
    const latest = heldUntil({ departureAt, now, holdMinutes: 366 * 24 * 60, cutoffMinutes })
        || new Date(Math.max(now, Math.min(new Date(departureAt).getTime(), now + MIN_HOLD_MINUTES * MINUTE_MS)));
    const out = await tx.transitBooking.updateMany({
        where: { tripId, status: 'PENDING', expiresAt: { gt: latest } },
        data: { expiresAt: latest },
    });
    return out.count;
};

// =============================================================================
// Confirming
// =============================================================================

/**
 * Keeps a reservation. `paid` says whether the operator has the money; when
 * true the method and the fare on the booking are recorded (the amount is
 * never taken from the caller). A reservation confirmed without payment can be
 * recorded as paid later by calling again, also after the passenger boarded.
 * Repeating a call changes nothing.
 * Returns { booking, confirmed, paymentRecorded, paidDirect }.
 */
const confirmReservation = async (prisma, {
    bookingId, businessProfileId, actorUserId, actorName = null, paid, method = null, ipAddress = null, now = new Date(),
}) => {
    const how = _paidHow({ bookingId, businessProfileId, actorUserId, paid, method });
    return prisma.$transaction(async (tx) => {
        const out = await confirmReservationTx(tx, { bookingId, businessProfileId, actorUserId, actorName, paid, how, ipAddress, now });
        // The passenger's own proof, when they sent one, is settled by this.
        if (out.paymentRecorded) {
            // The booking is locked. Re-read any part payment before recording
            // a whole fare. A refusal rolls the booking back with the audit.
            const proof = await proofs.find(tx, 'SEAT', out.booking.id, { lock: true });
            if (proof && (Number(proof.received) !== 0 || proof.refundState ||
                [proofs.CONFIRMED, proofs.REFUND].includes(proof.status))) {
                throw _err('SEAT_PAYMENT_REVIEW', 'Check the recorded payment before taking any more money.');
            }
            const { bookingRef, currency, amountGhs } = out.booking;
            if (currency === 'GHS' && amountGhs != null && amountGhs.gt(0)) {
                const testing = await require('./testingBusiness').isTestingBusiness(tx, businessProfileId);
                await addIncome(tx, {
                    business: businessProfileId, sourceType: 'SEAT_OUTSIDE', sourceId: out.booking.id, category: 'TRANSIT', amount: amountGhs.toFixed(2),
                    description: `Coach seats ${bookingRef} paid by ${how}`, metadata: { reference: bookingRef, paymentMethod: how, recordedBy: actorUserId, ...(testing ? { testing: true } : {}) },
                });
            }
            await proofs.settledByHand(tx, 'SEAT', out.booking.id, { reviewer: actorUserId, method: ['CASH', 'BANK'].includes(how) ? how : 'MOMO' });
        }
        return out;
    });
};

/** What a call to confirm must say, and how the fare was paid. */
const _paidHow = ({ bookingId, businessProfileId, actorUserId, paid, method }) => {
    if (!bookingId || !businessProfileId || !actorUserId) {
        throw _err('BAD_REQUEST', 'The booking and who is confirming it are required.', 400);
    }
    if (typeof paid !== 'boolean') throw _err('PAID_REQUIRED', 'Say whether the passenger has paid you (paid: true or false).', 400);
    if (!paid && method != null) throw _err('METHOD_WITHOUT_PAYMENT', 'A payment method is recorded only with a payment.', 400);
    const how = paid ? String(method || '').trim().toUpperCase() : null;
    if (paid && !PAID_METHODS.includes(how)) {
        throw _err('METHOD_REQUIRED', `Say how you were paid: ${PAID_METHODS.join(', ')}.`, 400);
    }
    return how;
};

/** The same, inside the caller's transaction. `how` is one of PAID_METHODS, or null when unpaid. */
const confirmReservationTx = async (tx, { bookingId, businessProfileId, actorUserId, actorName, paid, how, ipAddress, now }) => {
    // The booking row is held, so the release, a cancellation and another
    // confirmation of it run before or after this, never in between.
    await tx.$executeRaw`SELECT "id" FROM "TransitBooking" WHERE "id" = ${String(bookingId)} FOR UPDATE`;
    const booking = await tx.transitBooking.findUnique({
        where: { id: String(bookingId) },
        include: { trip: { select: { id: true, status: true } } },
    });
    if (!booking || booking.businessProfileId !== businessProfileId || !booking.tripId) {
        throw _err('NOT_FOUND', 'Reservation not found.', 404);
    }
    if (booking.customerId === actorUserId) {
        throw _err('OWN_RESERVATION', 'You cannot confirm your own reservation. Ask someone else at the operator.', 403);
    }
    if (booking.escrowId) throw _err('PAID_IN_APP', 'This booking is paid in Azaman, not directly.');
    const meta = _meta(booking.metadata);
    if (meta.paidBy === 'CASH') throw _err('COUNTER_TICKET', 'This ticket was sold for cash at the counter.');
    if (booking.status === 'CANCELLED') {
        throw _err('RESERVATION_RELEASED', 'These seats were already released. Sell them again from the counter.');
    }
    const boarded = BOARDED_STATUSES.includes(booking.status);
    if (!['PENDING', 'CONFIRMED'].includes(booking.status) && !(boarded && paid)) {
        throw _err('NOT_CONFIRMABLE', boarded ? 'This passenger has boarded.'
            : `This booking is ${booking.status.toLowerCase().replace('_', ' ')}.`);
    }
    // A trip that ended takes no new seat; a fare for it can still be recorded.
    if (booking.trip && (boarded ? booking.trip.status === 'CANCELLED' : CLOSED_TRIP_STATUSES.includes(booking.trip.status))) {
        throw _err('TRIP_CLOSED', `This trip is ${booking.trip.status.toLowerCase()}.`);
    }
    const alreadyPaid = !!directPaymentOf(booking);
    const confirmed = booking.status === 'PENDING';
    const paymentRecorded = paid && !alreadyPaid;
    if (!confirmed && !paymentRecorded) {
        return { booking, confirmed: false, paymentRecorded: false, paidDirect: alreadyPaid };
    }
    // A booking with no cedi fare has no known amount: null, never 0.
    const amountGhs = booking.currency === 'GHS' ? fares.ghsOrNull(booking.amountGhs) : null;
    const payment = paymentRecorded ? {
        method: how, by: actorUserId, at: now.toISOString(), amountGhs: amountGhs == null ? null : amountGhs.toFixed(2),
    } : null;
    const claim = await tx.transitBooking.updateMany({
        where: { id: booking.id, businessProfileId, status: booking.status, escrowId: null },
        data: {
            ...(confirmed ? { status: 'CONFIRMED' } : {}),
            metadata: {
                ...meta,
                ...(confirmed ? { confirmed: { by: actorUserId, at: now.toISOString() } } : {}),
                ...(payment ? { directPayment: payment } : {}),
            },
        },
    });
    if (claim.count !== 1) throw _err('RESERVATION_CHANGED', 'This reservation just changed. Reload and try again.');
    await audit(tx, {
        actorId: actorUserId,
        actorName,
        action: confirmed ? 'TRANSIT_RESERVATION_CONFIRMED' : 'TRANSIT_DIRECT_PAYMENT_RECORDED',
        targetType: 'TRANSIT_BOOKING',
        targetId: booking.id,
        metadata: {
            bookingRef: booking.bookingRef, businessProfileId, tripId: booking.tripId,
            from: booking.status, to: confirmed ? 'CONFIRMED' : booking.status, directPayment: payment,
        },
        ipAddress,
    }, { throwOnError: true });
    return {
        booking: await tx.transitBooking.findUnique({ where: { id: booking.id } }),
        confirmed, paymentRecorded, paidDirect: paid || alreadyPaid,
    };
};

/**
 * Puts unpaid seats back on sale: a reservation nobody confirmed, or one kept
 * and never paid. The cancellation, the seats and the audit row, which names
 * the person, are one transaction. Repeating a call changes nothing.
 * Returns { booking, released }.
 */
const releaseReservation = async (prisma, { bookingId, businessProfileId, actorUserId, actorName = null, ipAddress = null }) => {
    if (!bookingId || !businessProfileId || !actorUserId) {
        throw _err('BAD_REQUEST', 'The booking and who is releasing it are required.', 400);
    }
    const booking = await prisma.transitBooking.findUnique({
        where: { id: String(bookingId) }, include: { businessProfile: { select: { userId: true } } },
    });
    if (!booking || booking.businessProfileId !== businessProfileId || !booking.tripId) {
        throw _err('NOT_FOUND', 'Reservation not found.', 404);
    }
    if (_meta(booking.metadata).channel === 'COUNTER') throw _err('COUNTER_TICKET', 'This ticket was sold at the counter.');
    // The passenger gives up their own seats from their ticket, not from here.
    if (booking.customerId === actorUserId) {
        throw _err('OWN_RESERVATION', 'You cannot release your own reservation here. Give up the seats from your trips, or ask someone else at the operator.', 403);
    }
    const { cancelTransitBooking } = require('./transitBookingService');
    const out = await cancelTransitBooking(prisma, {
        bookingId: booking.id,
        cancelledBy: booking.businessProfile.userId,
        onlyFromStatuses: ['PENDING', 'CONFIRMED'],
        // Judged after the claim, so a payment made or recorded meanwhile
        // keeps the seats: throwing undoes the release.
        beforeCommit: async (tx) => {
            const now = await tx.transitBooking.findUnique({ where: { id: booking.id }, select: { escrowId: true, metadata: true } });
            if (now.escrowId) throw _err('PAID_IN_APP', 'This booking is paid in Azaman, not directly.');
            if (directPaymentOf(now)) throw _err('PAID_DIRECT', 'You recorded a payment for these seats. The owner can cancel the booking.');
            const proof = await proofs.find(tx, 'SEAT', booking.id, { lock: true });
            if (proof && (Number(proof.received) !== 0 || proof.refundState ||
                [proofs.CONFIRMED, proofs.REFUND].includes(proof.status))) {
                throw _err('SEAT_PAYMENT_REVIEW', 'Check the recorded payment before releasing these seats.');
            }
            if (proof?.status === proofs.WAITING) throw _err('PAYMENT_BEING_CHECKED', 'The passenger says they have paid. Check that payment first.');
            await audit(tx, {
                actorId: actorUserId,
                actorName,
                action: 'TRANSIT_RESERVATION_RELEASED',
                targetType: 'TRANSIT_BOOKING',
                targetId: booking.id,
                metadata: { bookingRef: booking.bookingRef, businessProfileId, tripId: booking.tripId, from: booking.status, to: 'CANCELLED' },
                ipAddress,
            }, { throwOnError: true });
        },
    });
    return { booking: out.booking, released: !out.alreadyCancelled };
};

// Kept by the operator to be paid later: confirmed, with nothing recorded as
// paid. Only the passengers of coming trips; the rest is history.
const _keptUnpaid = (b) => !directPaymentOf(b) && !_meta(b.metadata).paidBy && _meta(b.metadata).channel !== 'COUNTER';

/**
 * The operator's unpaid reservations, soonest release first. With `kept`, also
 * the seats kept to be paid later, on trips that have not ended: one list of
 * everything reserved and not paid. `viewerId` marks what that person reserved
 * themselves, which somebody else has to answer.
 */
const listReservations = async (prisma, { businessProfileId, tripId = null, now = new Date(), take = 200, kept = false, viewerId = null }) => {
    const include = {
        seats: { select: { seatId: true, passengerName: true } },
        trip: { select: { id: true, origin: true, destination: true, departureAt: true, status: true } },
        customer: { select: { azamanId: true, displayName: true, username: true } },
    };
    const own = { businessProfileId, escrowId: null, tripId: tripId ? String(tripId) : { not: null } };
    const rows = await prisma.transitBooking.findMany({
        where: { ...own, status: 'PENDING' }, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take, include,
    });
    let proofOf = new Map();
    if (kept) {
        const later = await prisma.transitBooking.findMany({
            where: {
                ...own, status: { in: ['CONFIRMED', 'IN_PROGRESS'] }, customerId: { not: null },
                trip: { is: { status: { notIn: ['CANCELLED', 'ARRIVED', 'COMPLETED'] } } },
            },
            orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }], take, include,
        });
        rows.push(...later.filter(_keptUnpaid));
        const sent = await prisma.outsidePayment.findMany({
            where: { kind: 'SEAT', billId: { in: rows.map((b) => b.id) } }, select: { billId: true, status: true, received: true },
        });
        proofOf = new Map(sent.map((p) => [p.billId, p]));
    }
    return rows.map((b) => {
        const amount = b.currency === 'GHS' ? fares.ghsOrNull(b.amountGhs) : null;
        const waiting = b.status === 'PENDING';
        const proof = proofOf.get(b.id) || null;
        return {
            id: b.id,
            bookingRef: b.bookingRef,
            status: b.status,
            payment: 'UNPAID',
            trip: b.trip,
            seats: b.seats,
            passenger: b.customer
                ? { azamanId: b.customer.azamanId || null, name: b.customer.displayName || b.customer.username || null } : null,
            customerNote: b.customerNote || null,
            amountGhs: amount == null ? null : amount.toFixed(2),
            heldUntil: b.expiresAt,
            overdue: waiting && !!b.expiresAt && b.expiresAt <= now,
            createdAt: b.createdAt,
            ...(kept ? {
                // RESERVED: goes back on sale at heldUntil. KEPT: stays until paid or released.
                state: waiting ? 'RESERVED' : 'KEPT',
                minutesLeft: waiting && b.expiresAt ? Math.max(0, Math.ceil((new Date(b.expiresAt) - now) / 60000)) : null,
                // The passenger sent a proof: answered under Payments to check.
                paymentToCheck: !!proof && proof.status === proofs.WAITING,
                // Less what the business already said it received.
                owedGhs: amount == null ? null : Prisma.Decimal.max(0, amount.minus(proof ? proof.received : 0)).toFixed(2),
                yours: viewerId !== null && b.customerId === viewerId,
            } : {}),
        };
    });
};

// =============================================================================
// Telling people. After the commit and best effort: a notice that fails never
// turns a committed change into an error.
// =============================================================================

const _loadForNotice = (prisma, bookingId) => prisma.transitBooking.findUnique({
    where: { id: bookingId },
    include: {
        seats: { select: { seatId: true } },
        customer: { select: { displayName: true, username: true } },
        businessProfile: { select: { id: true, userId: true, businessName: true, isTesting: true } },
    },
});
const _seatText = (b) => {
    const ids = b.seats.map((s) => s.seatId).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
    return `seat${ids.length === 1 ? '' : 's'} ${ids.join(', ')}`;
};
const _tripText = (b) => `${b.pickupAddress} to ${b.dropoffAddress}${b.scheduledAt ? `, ${_when(b.scheduledAt)}` : ''}`;
const _owed = (b) => {
    const amount = b.currency === 'GHS' ? fares.ghsOrNull(b.amountGhs) : null;
    return amount ? `GH₵${amount.toFixed(2)}` : null;
};

const _bestEffort = async (what, bookingId, fn) => {
    try {
        return await fn();
    } catch (err) {
        logger.warn({ err: err.message, bookingId }, `[transitReservation] ${what} failed`);
        return null;
    }
};

/** The operator hears of a new reservation: the app, and the portal's feed. */
const tellOperatorReserved = (prisma, { bookingId, notify = null, io = null }) =>
    _bestEffort('operator notice', bookingId, async () => {
        const b = await _loadForNotice(prisma, bookingId);
        if (!b || b.status !== 'PENDING' || !b.businessProfile) return null;
        const who = String((b.customer && (b.customer.displayName || b.customer.username)) || 'A passenger').slice(0, 60);
        const owed = _owed(b);
        const title = 'Seats reserved, not paid';
        const body = `${who} reserved ${_seatText(b)}, ${_tripText(b)}. ${owed ? `Collect ${owed}` : 'Collect the fare'} and confirm`
            + `${b.expiresAt ? ` before ${_when(b.expiresAt)}, or the seats go back on sale` : ''}. Ref ${b.bookingRef}.`;
        // A tap opens the trip, where the seats reserved and not paid are answered.
        const ids = { bookingId: b.id, bookingRef: b.bookingRef, tripId: b.tripId, opens: 'TRIP' };
        const row = await require('./bizNotificationService').notifyTransitReservation(prisma, {
            businessProfileId: b.businessProfile.id, ownerUserId: b.businessProfile.userId, title, body, metadata: ids, io,
        });
        if (notify && b.businessProfile.userId) {
            await notify.sendNotification({
                userId: b.businessProfile.userId,
                title,
                body,
                category: 'STOREFRONT',
                // The app opens this action as the owner's business
                // notifications, where the row written above is.
                actionPayload: { route: '/business/notifications', action: 'VIEW_BUSINESS_ORDER', type: 'TRANSIT_BOOKING_NEW', side: 'BUSINESS', businessId: b.businessProfile.id, ...ids },
                actorId: b.customerId,
            });
        }
        return row;
    });

const _tellPassenger = (prisma, { bookingId, notify, what, type, copy }) =>
    _bestEffort(what, bookingId, async () => {
        if (!notify) return null;
        const b = await _loadForNotice(prisma, bookingId);
        if (!b || b.customerId == null) return null;
        const { title, body } = copy(b, (b.businessProfile && b.businessProfile.businessName) || 'The operator');
        return notify.sendNotification({
            userId: b.customerId,
            title,
            body,
            category: 'STOREFRONT',
            actionPayload: { ...PASSENGER_LINK, type, bookingId: b.id, bookingRef: b.bookingRef, tripId: b.tripId },
        });
    });

/** The operator kept the seats (and, when they said so, was paid). */
const tellPassengerConfirmed = (prisma, { bookingId, notify = null, paidDirect, confirmed = true }) => _tellPassenger(prisma, {
    bookingId,
    notify,
    what: 'confirmation notice',
    type: 'TRANSIT_BOOKING_CONFIRMED',
    copy: (b, operator) => {
        const owed = _owed(b);
        return {
            title: confirmed ? 'Your seats are confirmed' : 'Payment recorded',
            body: `${operator}: ${_seatText(b)}, ${_tripText(b)}. `
                + (paidDirect
                    ? `The operator recorded your payment${owed ? ` of ${owed}` : ''} to them.`
                    : `You still pay the operator directly${owed ? `: ${owed}` : ''}.`)
                + ' Your boarding pass is under your trips.',
        };
    },
});

/** The operator let an unpaid reservation go. */
const tellPassengerDeclined = (prisma, { bookingId, notify = null }) => _tellPassenger(prisma, {
    bookingId,
    notify,
    what: 'release notice',
    type: 'BOOKING_RELEASED',
    copy: (b, operator) => ({
        title: 'Seats released',
        body: `${operator} released your seats on booking ${b.bookingRef}, ${_tripText(b)}. You were not charged in Azaman.`,
    }),
});

/**
 * A passenger gave up their seats (transitBookingService.cancelTransitBooking):
 * whoever sells seats hears that they are free again, and what the passenger
 * had paid the operator directly. Returns that: { amountGhs } or null.
 */
const tellOperatorGivenUp = async (app, { bookingId, seatIds = [] }) => {
    const prisma = app.get('prisma');
    return _bestEffort('given-up notice', bookingId, async () => {
        const b = await _loadForNotice(prisma, bookingId);
        const direct = directPaymentOf(b);
        const proof = await prisma.outsidePayment.findUnique({ where: { kind_billId: { kind: 'SEAT', billId: bookingId } }, select: { received: true } });
        const came = proof && fares.ghsOrNull(proof.received);
        const amount = came && came.gt(0) ? came : direct ? fares.ghsOrNull(b.amountGhs) : null;
        const paid = amount || direct ? { amountGhs: amount ? amount.toFixed(2) : null } : null;
        const who = String((b.customer && (b.customer.displayName || b.customer.username)) || 'A passenger').slice(0, 60);
        const seats = _seatText({ seats: seatIds.map((seatId) => ({ seatId })) });
        await require('./tellBusiness').tellBusiness(app, {
            businessProfileId: b.businessProfile.id, rights: ['transit.counter.sell', 'transit.trips.manage'],
            title: seatIds.length === 1 ? 'A seat is free again' : 'Seats are free again',
            body: `${who} gave up ${seats}, ${_tripText(b)}. Ref ${b.bookingRef}.${paid ? ` They had paid you${paid.amountGhs ? ` GH₵${paid.amountGhs}` : ''} directly: agree with them about that money.` : ''}`,
            opens: 'TRIP', ids: { tripId: b.tripId, bookingId: b.id, bookingRef: b.bookingRef }, except: b.customerId,
        });
        return paid;
    });
};

/**
 * Tells passengers whose seats are about to be released, once each. Only for
 * a hold long enough that the reminder adds something.
 */
const warnBeforeRelease = async (prisma, { notify = null, now = Date.now() } = {}) => {
    if (!notify) return 0;
    const due = await prisma.transitBooking.findMany({
        where: {
            status: 'PENDING',
            escrowId: null,
            tripId: { not: null },
            expiresAt: { gt: new Date(now), lte: new Date(now + WARN_BEFORE_MINUTES * MINUTE_MS) },
        },
        select: { id: true, createdAt: true, expiresAt: true, metadata: true },
    });
    let warned = 0;
    for (const b of due) {
        if (_meta(b.metadata).releaseWarnedAt) continue;
        if (new Date(b.expiresAt) - new Date(b.createdAt) < 2 * WARN_BEFORE_MINUTES * MINUTE_MS) continue;
        // Claimed first, by one statement that sets only this key: a reminder
        // is sent once and no other change to the booking is lost.
        const claimed = await _bestEffort('reminder claim', b.id, () => prisma.$executeRaw`
            UPDATE "TransitBooking"
            SET "metadata" = (CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" ELSE '{}'::jsonb END)
                || jsonb_build_object('releaseWarnedAt', ${new Date(now).toISOString()}::text)
            WHERE "id" = ${b.id} AND "status" = 'PENDING' AND "escrowId" IS NULL
              AND "metadata"->>'releaseWarnedAt' IS NULL`);
        if (claimed !== 1) continue;
        const sent = await _tellPassenger(prisma, {
            bookingId: b.id,
            notify,
            what: 'reminder',
            type: 'TRANSIT_RESERVATION_ENDING',
            copy: (row, operator) => ({
                title: 'Your seats are still unpaid',
                body: `${operator} keeps ${_seatText(row)}, ${_tripText(row)}, until ${_when(row.expiresAt)}. `
                    + 'Pay the operator before then, or the seats go back on sale.',
            }),
        });
        if (sent) warned += 1;
    }
    return warned;
};

module.exports = {
    LATE_HOLD_MINUTES, MIN_HOLD_MINUTES, MAX_RELEASED_PER_TRIP, WARN_BEFORE_MINUTES, PAID_METHODS, PASSENGER_LINK,
    directPaymentOf, heldUntil, reservationTerms, assertMayReserveTx, shortenHoldsTx,
    confirmReservation, confirmReservationTx, releaseReservation, listReservations,
    tellOperatorReserved, tellOperatorGivenUp, tellPassengerConfirmed, tellPassengerDeclined, warnBeforeRelease,
};
