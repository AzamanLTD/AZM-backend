// services/transitTripStatusService.js
// =============================================================================
// Ride: the crew's status taps for one trip, and every passenger told.
//
// The conductor (or driver, or the desk) taps one of four buttons:
//
//   BOARDING  boarding has started          SCHEDULED / DELAYED → BOARDING
//   DELAYED   running late, with a reason   before leaving: status DELAYED
//                                           on the road: status stays DEPARTED
//   DEPARTED  the coach has left            SCHEDULED / DELAYED / BOARDING → DEPARTED
//   ARRIVED   the coach is at the end       DEPARTED → ARRIVED
//
// A delay is given in minutes late against the timetable (the departure the
// passengers bought, kept in metadata.delay.scheduledDepartureAt the first
// time). Before departure the trip's departureAt moves to the new expected
// time, and its bookings and paid escrows follow (_rescheduleTripBookingsTx),
// so no-show windows and payout holds stay fair to the passenger. It never
// moves earlier than it already is: a shorter delay is shown, but what
// protects passengers is not shortened. On the road a delay moves only the
// expected arrival.
//
// Taps come from a phone that may be offline in the yard, so each carries an
// eventId the phone made, and the time it was tapped (`at`). The same eventId
// twice is a replay: nothing changes and nobody is told twice. A tap that no
// longer fits (BOARDING after the coach has left) is refused with
// STATUS_NOT_ALLOWED and the trip as it is now, so the phone can drop it.
//
// Arrived is refused sooner than a set time after the coach left
// (GlobalSettings.rideArrivalMinMinutes, admin-settable, 10 by default), so a
// tap made in the yard cannot pay the trip out. The arrival records when the
// trip's money settles (metadata.settleAfter: the arrival plus
// GlobalSettings.rideSettleDelayMinutes, 60 by default); a manager may settle
// sooner (services/transitTripSettlement, workers/transitSettlementWorker).
//
// One transaction holds the trip row (SELECT … FOR UPDATE), so two phones
// tapping at once are applied one after the other. Passengers are told after
// the commit (transitPassengerNotice): a notice never announces a change that
// rolled back.
// =============================================================================
'use strict';

const { _rescheduleTripBookingsTx } = require('./transitBookingService');

const EVENTS = Object.freeze(['BOARDING', 'DELAYED', 'DEPARTED', 'ARRIVED']);
const BEFORE_LEAVING = ['SCHEDULED', 'ACTIVE', 'DELAYED', 'BOARDING'];
const FROM = Object.freeze({
    BOARDING: ['SCHEDULED', 'ACTIVE', 'DELAYED', 'BOARDING'],
    DELAYED: [...BEFORE_LEAVING, 'DEPARTED'],
    DEPARTED: BEFORE_LEAVING,
    ARRIVED: ['DEPARTED'],
});
const MAX_DELAY_MINS = 12 * 60;
const MAX_REASON = 200;
const LOG_KEEP = 50;
// An offline tap may be replayed late, but not from another day; a phone
// clock a little ahead is trusted up to two minutes.
const MAX_AT_AGE_MS = 24 * 60 * 60 * 1000;
// The defaults when the settings row says nothing (admin-settable).
const ARRIVAL_MIN_MINUTES_DEFAULT = 10;
const SETTLE_DELAY_MINUTES_DEFAULT = 60;

const _minutes = (v, fallback) => (Number.isInteger(v) && v >= 0 ? v : fallback);
/** The arrival timings from GlobalSettings, with their defaults. */
const rideTimings = async (db) => {
    const gs = await db.globalSettings.findUnique({
        where: { id: 1 }, select: { rideArrivalMinMinutes: true, rideSettleDelayMinutes: true },
    });
    return {
        arrivalMinMinutes: _minutes(gs && gs.rideArrivalMinMinutes, ARRIVAL_MIN_MINUTES_DEFAULT),
        settleDelayMinutes: _minutes(gs && gs.rideSettleDelayMinutes, SETTLE_DELAY_MINUTES_DEFAULT),
    };
};
const MAX_AT_AHEAD_MS = 2 * 60 * 1000;

const _err = (code, message, httpStatus = 400, extra = {}) =>
    Object.assign(new Error(message), { code, httpStatus, ...extra });

const _meta = (m) => (m && typeof m === 'object' && !Array.isArray(m) ? m : {});

const _tappedAt = (at, now) => {
    if (at === undefined || at === null || at === '') return new Date(now);
    const t = new Date(at);
    if (Number.isNaN(t.getTime())) throw _err('AT_INVALID', 'at is not a valid time.');
    if (t.getTime() > now + MAX_AT_AHEAD_MS) return new Date(now);
    if (t.getTime() < now - MAX_AT_AGE_MS) throw _err('AT_TOO_OLD', 'This tap is more than a day old and was not applied.', 409);
    return t;
};

/** Validates the tap; returns { event, reason, minutes, eventId }. Pure. */
const parseTap = (body = {}) => {
    const event = String(body.status || body.event || '').trim().toUpperCase();
    if (!EVENTS.includes(event)) {
        throw _err('STATUS_INVALID', `status must be one of ${EVENTS.join(', ')}.`);
    }
    const eventId = body.eventId == null ? null : String(body.eventId).trim();
    if (eventId !== null && !/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) {
        throw _err('EVENT_ID_INVALID', 'eventId must be 8 to 64 letters, digits, - or _.');
    }
    let reason = body.reason == null ? null : String(body.reason).trim().slice(0, MAX_REASON);
    if (reason === '') reason = null;
    let minutes = null;
    if (event === 'DELAYED') {
        minutes = Number(body.minutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DELAY_MINS) {
            throw _err('DELAY_MINUTES_INVALID', `minutes must be a whole number from 1 to ${MAX_DELAY_MINS}.`);
        }
        if (!reason) throw _err('DELAY_REASON_REQUIRED', 'Say why the coach is late: every passenger is told.');
    }
    return { event, reason, minutes, eventId };
};

/**
 * Applies one tap. Returns { trip, replayed, event, notice } where notice is
 * what to tell the passengers (null on a replay).
 */
const applyTripStatus = async (prisma, {
    tripId, businessProfileId, body, actorUserId = null, now = Date.now(),
}) => {
    const tap = parseTap(body);
    const at = _tappedAt(body && body.at, now);

    return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "TransitTrip" WHERE id = ${tripId} FOR UPDATE`;
        const trip = await tx.transitTrip.findUnique({ where: { id: tripId } });
        if (!trip || trip.businessProfileId !== businessProfileId) {
            throw _err('NOT_FOUND', 'Trip not found.', 404);
        }
        const meta = _meta(trip.metadata);
        const log = Array.isArray(meta.statusLog) ? meta.statusLog : [];
        if (tap.eventId && log.some((e) => e && e.eventId === tap.eventId)) {
            return { trip, replayed: true, event: tap.event, notice: null };
        }
        if (!FROM[tap.event].includes(trip.status)) {
            throw _err('STATUS_NOT_ALLOWED',
                `This trip is ${trip.status.toLowerCase()}; it cannot be marked ${tap.event.toLowerCase()} now.`,
                409, { trip: { id: trip.id, status: trip.status } });
        }

        const data = {};
        const next = { ...meta };
        const onRoad = trip.status === 'DEPARTED';
        let notice;
        if (tap.event === 'BOARDING') {
            data.status = 'BOARDING';
            next.boardingAt = at.toISOString();
            notice = { event: 'BOARDING' };
        } else if (tap.event === 'DEPARTED') {
            data.status = 'DEPARTED';
            next.departedAt = at.toISOString();
            notice = { event: 'DEPARTED' };
        } else if (tap.event === 'ARRIVED') {
            const timings = await rideTimings(tx);
            const leftAt = meta.departedAt ? new Date(meta.departedAt) : new Date(trip.departureAt);
            const earliest = new Date(leftAt.getTime() + timings.arrivalMinMinutes * 60000);
            if (Number.isFinite(earliest.getTime()) && at.getTime() < earliest.getTime()) {
                throw _err('ARRIVED_TOO_SOON',
                    `The coach left at ${_clock(leftAt)} (GMT). It can be marked arrived from ${_clock(earliest)}.`,
                    409, { trip: { id: trip.id, status: trip.status }, earliestAt: earliest.toISOString() });
            }
            data.status = 'ARRIVED';
            next.arrivedAt = at.toISOString();
            // When the trip's money settles unless a manager settles sooner.
            next.settleAfter = new Date(at.getTime() + timings.settleDelayMinutes * 60000).toISOString();
            notice = { event: 'ARRIVED' };
        } else {
            const prev = _meta(meta.delay);
            if (onRoad) {
                const base = prev.scheduledArrivalAt || (trip.arrivalAt ? new Date(trip.arrivalAt).toISOString() : null);
                next.delay = {
                    ...prev,
                    reason: tap.reason, minutes: tap.minutes, onRoad: true, at: at.toISOString(),
                    scheduledArrivalAt: base,
                    expectedArrivalAt: base ? new Date(new Date(base).getTime() + tap.minutes * 60000).toISOString() : null,
                };
            } else {
                const scheduled = prev.scheduledDepartureAt || new Date(trip.departureAt).toISOString();
                const expected = new Date(new Date(scheduled).getTime() + tap.minutes * 60000);
                const baseArrival = prev.scheduledArrivalAt || (trip.arrivalAt ? new Date(trip.arrivalAt).toISOString() : null);
                next.delay = {
                    reason: tap.reason, minutes: tap.minutes, onRoad: false, at: at.toISOString(),
                    scheduledDepartureAt: scheduled,
                    expectedDepartureAt: expected.toISOString(),
                    scheduledArrivalAt: baseArrival,
                    expectedArrivalAt: baseArrival ? new Date(new Date(baseArrival).getTime() + tap.minutes * 60000).toISOString() : null,
                };
                // Boarding already under way stays boarding; it is just late.
                if (trip.status !== 'BOARDING') data.status = 'DELAYED';
                if (expected.getTime() > new Date(trip.departureAt).getTime()) {
                    data.departureAt = expected;
                    if (baseArrival) data.arrivalAt = new Date(next.delay.expectedArrivalAt);
                }
            }
            notice = {
                event: 'DELAYED', reason: tap.reason, minutes: tap.minutes, onRoad,
                expectedDepartureAt: next.delay.expectedDepartureAt || null,
                expectedArrivalAt: next.delay.expectedArrivalAt || null,
            };
        }
        next.statusLog = [...log, {
            eventId: tap.eventId, event: tap.event, at: at.toISOString(),
            recordedAt: new Date(now).toISOString(), by: actorUserId,
            ...(tap.reason ? { reason: tap.reason } : {}),
            ...(tap.minutes ? { minutes: tap.minutes } : {}),
        }].slice(-LOG_KEEP);
        data.metadata = next;

        const updated = await tx.transitTrip.update({ where: { id: tripId }, data });
        if (data.departureAt) {
            await _rescheduleTripBookingsTx(tx, { tripId, departureAt: data.departureAt });
        }
        // Loaded parcels are on the way once the coach has left.
        const parcels = await require('./businessOS/cargoService').alongWithTrip(tx, { trip: updated, event: tap.event, at, actorUserId });
        return { trip: updated, replayed: false, event: tap.event, notice, parcels };
    });
};

const _clock = (d) => (d ? new Date(d).toISOString().slice(11, 16) : null);

/** The passenger message for a notice. Ghana keeps GMT all year. Pure. */
const noticeText = (trip, notice) => {
    const route = `${trip.origin} to ${trip.destination}`;
    switch (notice.event) {
        case 'BOARDING':
            return { title: 'Boarding now', body: `${route}: boarding has started at ${trip.origin}. Have your boarding pass ready.` };
        case 'DEPARTED':
            return { title: 'Your coach has left', body: `${route} left at ${_clock(trip.metadata && trip.metadata.departedAt) || 'now'} (GMT).` };
        case 'ARRIVED':
            return { title: 'Arrived', body: `${route} has arrived at ${trip.destination}. Thank you for travelling.` };
        case 'DELAYED': {
            const when = notice.onRoad
                ? (notice.expectedArrivalAt ? ` Now expected at ${trip.destination} about ${_clock(notice.expectedArrivalAt)} (GMT).` : '')
                : (notice.expectedDepartureAt ? ` Now leaving about ${_clock(notice.expectedDepartureAt)} (GMT).` : '');
            return {
                title: `Running ${notice.minutes} min late`,
                body: `${route} is running ${notice.minutes} minutes late: ${notice.reason}.${when}`,
            };
        }
        default:
            return { title: 'Trip update', body: route };
    }
};

/** After the commit: tells every passenger with a live booking. Never throws. */
const tellPassengers = async (prisma, result, { notify } = {}) => {
    if (!result || !result.notice) return { told: 0, failed: 0, bySms: 0, notReached: 0 };
    const { title, body } = noticeText(result.trip, result.notice);
    if (result.parcels && result.parcels.length) {
        await require('./businessOS/cargoService').tellParcels(notify, result.parcels, result.notice.event === 'DEPARTED' ? 'IN_TRANSIT' : 'ARRIVED');
    }
    const { notifyTripPassengers } = require('./transitPassengerNotice');
    return notifyTripPassengers(prisma, {
        tripId: result.trip.id,
        title,
        bodyFor: () => body,
        action: `TRANSIT_TRIP_${result.notice.event}`,
        extra: {
            status: result.trip.status,
            ...(result.notice.reason ? { reason: result.notice.reason } : {}),
            ...(result.notice.minutes ? { minutes: result.notice.minutes } : {}),
            ...(result.notice.expectedDepartureAt ? { expectedDepartureAt: result.notice.expectedDepartureAt } : {}),
            ...(result.notice.expectedArrivalAt ? { expectedArrivalAt: result.notice.expectedArrivalAt } : {}),
        },
        notify,
    });
};


/**
 * Where a trip is, for its passengers (My trips): the status, the times the
 * crew tapped, and a delay while it still matters (before arrival). Pure.
 */
const journeyOf = (trip) => {
    if (!trip) return null;
    const meta = _meta(trip.metadata);
    const d = _meta(meta.delay);
    const live = ['DELAYED', 'BOARDING', 'DEPARTED'].includes(trip.status);
    return {
        tripId: trip.id,
        status: trip.status,
        origin: trip.origin?.trim() || null,
        destination: trip.destination?.trim() || null,
        departureAt: trip.departureAt ? new Date(trip.departureAt).toISOString() : null,
        arrivalAt: trip.arrivalAt ? new Date(trip.arrivalAt).toISOString() : null,
        boardingAt: meta.boardingAt || null,
        departedAt: meta.departedAt || null,
        arrivedAt: meta.arrivedAt || null,
        delay: live && d.minutes ? {
            minutes: d.minutes,
            reason: d.reason || null,
            onRoad: d.onRoad === true,
            expectedDepartureAt: d.expectedDepartureAt || null,
            expectedArrivalAt: d.expectedArrivalAt || null,
        } : null,
    };
};

module.exports = {
    applyTripStatus, tellPassengers, noticeText, parseTap, journeyOf, rideTimings, EVENTS, FROM,
    ARRIVAL_MIN_MINUTES_DEFAULT, SETTLE_DELAY_MINUTES_DEFAULT,
};
