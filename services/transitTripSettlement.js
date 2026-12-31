'use strict';

// =============================================================================
// RIDE: SETTLING A TRIP ON ARRIVAL, AND THE TRIP REPORT
//
// When the crew taps Arrived, the operator's money for the trip settles in
// one go: every boarded booking is completed by completeTransitBooking, one
// transaction each, with the rules it already keeps:
//   • a fare is released only to a passenger boarded by their own pass or by
//     an ID check, and only after departure;
//   • an ID check the passenger has not confirmed waits out their window to
//     report it (the payout is held, then swept by the payout worker);
//   • a refunded or disputed fare is never released, and is listed.
// A booking that fails stops nothing: it is listed and the next is settled.
// Settling again is safe: completed bookings converge, stragglers (boarded
// after the first run) are settled.
//
// Passengers who never boarded are NOT marked no-show here: that keeps or
// refunds money by the operator's no-show policy, and stays the operator's
// tap. They are counted as "not boarded" in the report.
//
// The report: seats on the coach, seats sold (app and counter), boarded,
// not boarded, cancelled, and money in cedis (sold, released, held).
//   • A no-show's fare was split by the operator's no-show policy: only the
//     penalty reached the operator (penaltyAmountGhs); the rest went back to
//     the passenger and is never counted as paid out.
//   • A booking with no cedi amount (sold before cedi fares, or priced in
//     USDC) is never counted as GH₵0 and never converted: a total it belongs
//     to is null (unknown), and money.amountUnknown says how many bookings.
//   • Counter sales are bookings with metadata.channel = 'COUNTER'
//     (services/transitCounterSaleService). Cash taken at the counter is the
//     operator's and never passes through Azaman: it is reported as
//     counterCash, never as released or held.
//   • A seat reserved in the app and paid to the operator directly
//     (services/transitReservationService) is theirs too: `direct` says what
//     they recorded as paid to them, and what confirmed passengers still owe.
// =============================================================================

const { Prisma } = require('@prisma/client');
const { createHash } = require('node:crypto');
const fares = require('./transitFares');
const { paymentOf } = require('./transitBoardingService');
const { directPaymentOf } = require('./transitReservationService');
const logger = require('../src/config/logger');

const _err = (code, message, httpStatus = 400) =>
    Object.assign(new Error(message), { code, httpStatus, status: httpStatus });
const _meta = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const D0 = () => new Prisma.Decimal(0);
const _ghs = (v) => fares.ghsOrNull(v);
const _money = (d) => d.toFixed(2);

// A cedi total that may hold an amount nobody knows: unknown, never 0.
const _total = () => ({ sum: D0(), unknown: 0 });
const _add = (t, amount) => { if (amount == null) t.unknown += 1; else t.sum = t.sum.plus(amount); };
const _out = (t) => (t.unknown > 0 ? null : _money(t.sum));

// Counter sales are recorded (metadata.channel = 'COUNTER', from
// services/transitCounterSaleService), so the counter figures are real
// counts. Kept as a switch: a report built without counter sales recorded
// must show the counter figures as unknown, never 0.
const COUNTER_SALES_RECORDED = true;

const SETTLE_FROM = ['ARRIVED', 'COMPLETED'];
const LIVE = ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW'];

const _ownTrip = async (prisma, { tripId, businessProfileId }) => {
    const trip = tripId ? await prisma.transitTrip.findUnique({ where: { id: tripId } }) : null;
    if (!trip || !businessProfileId || trip.businessProfileId !== businessProfileId) {
        throw _err('NOT_FOUND', 'Trip not found.', 404);
    }
    return trip;
};

const channelOf = (booking) => (_meta(booking.metadata).channel === 'COUNTER' ? 'COUNTER' : 'APP');

/**
 * Settles every boarded booking of an arrived trip. Never throws for one
 * booking; throws only when the trip is not this business's or has not
 * arrived.
 */
const settleTrip = async (prisma, { tripId, businessProfileId, now = Date.now(), actorUserId = null }) => {
    const trip = await _ownTrip(prisma, { tripId, businessProfileId });
    if (!SETTLE_FROM.includes(trip.status)) {
        throw _err('NOT_ARRIVED', 'A trip is settled when it has arrived.', 409);
    }
    const { completeTransitBooking } = require('./transitBookingService');
    const boarded = await prisma.transitBooking.findMany({
        where: { tripId, status: 'IN_PROGRESS' },
        select: { id: true, bookingRef: true },
        orderBy: { createdAt: 'asc' },
    });
    const settled = [];
    for (const b of boarded) {
        try {
            const r = await completeTransitBooking(prisma, { bookingId: b.id, now });
            settled.push({
                bookingId: b.id,
                bookingRef: b.bookingRef,
                outcome: r.release ? 'RELEASED' : r.payoutHeld ? 'HELD' : r.escrowNotReleased ? 'NOT_RELEASED' : 'COMPLETED',
                ...(r.release && r.release.amountGhs ? { amountGhs: r.release.amountGhs } : {}),
                ...(r.payoutHeld ? { heldUntil: new Date(r.payoutHeld.until).toISOString() } : {}),
                ...(r.escrowNotReleased ? { escrowStatus: r.escrowNotReleased.escrowStatus } : {}),
            });
        } catch (err) {
            logger.warn({ err, bookingId: b.id, tripId }, '[transitTripSettlement] booking not settled');
            settled.push({ bookingId: b.id, bookingRef: b.bookingRef, outcome: 'FAILED', code: err.code || null, message: err.message });
        }
    }

    const report = await tripReport(prisma, { tripId, businessProfileId });
    const record = {
        at: new Date(now).toISOString(),
        by: actorUserId,
        settledNow: settled.filter((s) => s.outcome !== 'FAILED').length,
        failed: settled.filter((s) => s.outcome === 'FAILED').length,
        money: report.money,
    };
    // Kept on the trip (latest run, and the first time it was settled). One
    // statement that sets only metadata.settlement, so a status tap or another
    // settlement writing the trip's metadata at the same moment loses nothing.
    await prisma.$executeRaw`UPDATE "TransitTrip"
        SET "metadata" = jsonb_set(
                COALESCE("metadata", '{}'::jsonb),
                '{settlement}',
                ${JSON.stringify(record)}::jsonb || jsonb_build_object(
                    'firstAt', COALESCE("metadata"->'settlement'->'firstAt', to_jsonb(${record.at}::text)))),
            "updatedAt" = NOW()
        WHERE "id" = ${tripId}`;
    return { tripId, settled, report };
};

// This is a comparison value, never a permission or proof of identity.
// A different booking can have the same fare and number of seats. Include
// pending reservations, seat assignments, direct payments and escrow state.
// Keep buyer names, notes, receipts and contact details out of the snapshot.
function cancellationReview(trip, bookings, escrows, payments) {
    const sorted = rows => rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const snapshot = [
        'ride-review-v1', trip.businessProfileId, trip.id, trip.status, trip.departureAt,
        trip.origin, trip.destination, trip.routeName, trip.vehicleId, trip.fareGhs,
        _meta(trip.metadata).departedAt, _meta(trip.metadata).arrivedAt,
        sorted(bookings.map(b => [
            b.id, b.customerId, b.status, b.checkedInAt, b.currency, b.amountGhs, b.feeGhs,
            b.penaltyAmountGhs, b.escrowId, channelOf(b), _meta(b.metadata).paidBy,
            Boolean(directPaymentOf(b)), b.seats.map(s => s.seatId).sort(),
        ])),
        sorted(escrows.map(e => [e.id, e.status, e.currency, e.amountGhs, e.feeGhs])),
        sorted(payments.map(p => [
            p.id, p.billId, p.status, p.amount, p.received, p.refundState, p.refundAmount,
        ])),
    ];
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

/** Seats, sales by channel, boarding and cedi money for one trip. */
const tripReport = async (prisma, { tripId, businessProfileId }) => {
    const trip = await _ownTrip(prisma, { tripId, businessProfileId });
    const [bookings, vehicle] = await Promise.all([
        prisma.transitBooking.findMany({
            where: { tripId },
            select: {
                id: true, status: true, amountGhs: true, feeGhs: true, penaltyAmountGhs: true, currency: true, metadata: true, escrowId: true,
                customerId: true, checkedInAt: true, seats: { select: { seatId: true } },
            },
        }),
        trip.vehicleId
            ? prisma.transitVehicle.findUnique({ where: { id: trip.vehicleId }, select: { capacity: true } })
            : null,
    ]);
    const escrowIds = bookings.map((b) => b.escrowId).filter(Boolean);
    const [escrows, payments] = await Promise.all([
        escrowIds.length ? prisma.smartEscrow.findMany({
            where: { id: { in: escrowIds } },
            select: { id: true, status: true, currency: true, amountGhs: true, feeGhs: true },
        }) : [],
        bookings.length ? prisma.outsidePayment.findMany({
            where: { kind: 'SEAT', business: businessProfileId, billId: { in: bookings.map(b => b.id) } },
            select: { id: true, billId: true, status: true, amount: true, received: true, refundState: true, refundAmount: true },
        }) : [],
    ]);
    const escrowStatus = new Map(escrows.map((e) => [e.id, e.status]));

    const seats = (b) => b.seats.length || 1;
    const sum = (rows, f) => rows.reduce((n, b) => n + f(b), 0);
    const live = bookings.filter((b) => LIVE.includes(b.status));
    const byChannel = (ch) => live.filter((b) => channelOf(b) === ch);
    const boarded = live.filter((b) => b.status === 'IN_PROGRESS' || b.status === 'COMPLETED');
    const notBoarded = live.filter((b) => b.status === 'CONFIRMED' || b.status === 'NO_SHOW');

    const sold = _total();
    const released = _total();
    const held = _total();
    const cash = _total();
    const paidDirect = _total();
    const toCollect = _total();
    const partialReceived = _total();
    // Only a business acknowledgement changes the balance. An upload or
    // proposed amount alone is not money received. There is one SEAT record
    // per booking, already scoped to this operator.
    const receiptByBooking = new Map(payments.map(p => [p.billId, p]));
    let amountUnknown = 0;
    for (const b of live) {
        const amount = _ghs(b.amountGhs);
        if (amount == null) amountUnknown += 1;
        _add(sold, amount);
        const counterCash = channelOf(b) === 'COUNTER' && _meta(b.metadata).paidBy === 'CASH';
        if (counterCash) { _add(cash, amount); continue; }
        if (!b.escrowId) {
            const fare = b.currency === 'GHS' && amount?.gte(0) ? amount : null;
            if (directPaymentOf(b)) _add(paidDirect, fare);
            else if (b.status !== 'NO_SHOW') {
                const proof = receiptByBooking.get(b.id);
                const received = proof ? _ghs(proof.received) : D0();
                const bill = proof ? _ghs(proof.amount) : fare;
                // An inconsistent receipt is a reconciliation issue. Never
                // fall back to requesting the entire fare from the passenger.
                if (!fare || !received || received.lt(0) || received.gt(fare) ||
                    !bill?.eq(fare) || proof?.refundState) {
                    _add(toCollect, null);
                    _add(partialReceived, null);
                } else {
                    _add(partialReceived, received);
                    _add(toCollect, fare.minus(received));
                }
            }
            continue;
        }
        const payment = paymentOf(b.escrowId ? escrowStatus.get(b.escrowId) : null);
        if (payment === 'PAID_OUT') {
            // A no-show's split paid the operator the penalty only; the rest
            // went back to the passenger.
            _add(released, b.status === 'NO_SHOW' ? _ghs(b.penaltyAmountGhs) : amount);
        } else if (payment === 'HELD' || payment === 'REPORTED') {
            _add(held, amount);
        }
    }
    const counterOnly = (n) => (COUNTER_SALES_RECORDED ? n : null);

    const meta = _meta(trip.metadata);
    return {
        cancellationReview: cancellationReview(trip, bookings, escrows, payments),
        trip: {
            id: trip.id, routeName: trip.routeName || null, origin: trip.origin, destination: trip.destination,
            departureAt: trip.departureAt, status: trip.status,
            departedAt: meta.departedAt || null, arrivedAt: meta.arrivedAt || null,
            settledAt: _meta(meta.settlement).at || null,
        },
        seats: {
            capacity: vehicle && vehicle.capacity ? vehicle.capacity : null,
            sold: sum(live, seats),
            app: sum(byChannel('APP'), seats),
            counter: counterOnly(sum(byChannel('COUNTER'), seats)),
            boarded: sum(boarded, seats),
            notBoarded: sum(notBoarded, seats),
            cancelled: sum(bookings.filter((b) => b.status === 'CANCELLED'), seats),
        },
        bookings: {
            sold: live.length,
            app: byChannel('APP').length,
            counter: counterOnly(byChannel('COUNTER').length),
            noShow: live.filter((b) => b.status === 'NO_SHOW').length,
        },
        money: {
            currency: 'GHS',
            sold: _out(sold),
            released: _out(released),
            held: _out(held),
            counterCash: COUNTER_SALES_RECORDED ? _out(cash) : null,
            // Bookings with no cedi amount: every total they belong to is
            // null (unknown), never GH₵0.
            amountUnknown,
        },
        direct: { currency: 'GHS', paid: _out(paidDirect), partialReceived: _out(partialReceived), toCollect: _out(toCollect) },
    };
};

const _csv = (v) => {
    const s = v == null ? '' : String(v);
    // A cell starting with = + - @ is read as a formula by spreadsheets.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The passenger list as CSV, one row per seat, by seat. */
const manifestCsv = async (prisma, { tripId, businessProfileId }) => {
    const { buildTripManifest } = require('./transitBoardingService');
    const m = await buildTripManifest(prisma, { tripId, businessProfileId });
    const byId = new Map(m.passengers.map((p) => [p.id, p]));
    const rows = [['Seat', 'Passenger', 'Booked by', 'AZM-ID', 'Booking', 'Status', 'Paid', 'Boarded at']];
    for (const s of m.seats) {
        const p = byId.get(s.bookingId) || {};
        rows.push([
            s.seatId,
            s.passengerName || s.displayName || '',
            s.displayName || '',
            s.azamanId || '',
            s.bookingRef,
            s.status,
            p.paid ? 'Yes' : 'No',
            p.boarding && p.boarding.at ? p.boarding.at : '',
        ]);
    }
    return rows.map((r) => r.map(_csv).join(',')).join('\r\n') + '\r\n';
};

module.exports = { settleTrip, tripReport, manifestCsv, channelOf, SETTLE_FROM };
