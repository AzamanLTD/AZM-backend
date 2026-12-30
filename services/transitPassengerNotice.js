// services/transitPassengerNotice.js
// =============================================================================
// Telling every passenger of a trip something (a coach change, boarding,
// a delay, departure, arrival).
//
// One in-app notification per passenger (customer) with a live booking on the
// trip, plus a real-time event to them and to the trip's live channel. Called
// after the change it describes has committed: a notice can never announce a
// change that rolled back. Best effort per passenger: one failure is logged
// and the rest are still told; the result says how many were told.
//
// A ticket sold at the station counter to someone without the app has no
// account (customerId NULL): when the admin switch for counter SMS is on and
// the business's SMS channel is connected, the notice is queued as an SMS to
// the buyer's phone (transitCounterSaleService.queueSms, no provider is
// called here); otherwise that passenger is counted as not reached.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const LIVE_BOOKING_STATUSES = ['PENDING', 'CONFIRMED', 'IN_PROGRESS'];
const REASSIGNMENT_TITLE = 'Your coach has changed';

/**
 * @param {object} args
 * @param {string} args.tripId
 * @param {string} args.title
 * @param {(booking) => string} args.bodyFor  the message for one booking
 * @param {string} args.action  actionPayload.action / type (e.g. TRANSIT_TRIP_REASSIGNED)
 * @param {object} [args.extra] more actionPayload fields
 * @param {string[]} [args.bookingIds] only these bookings (default: every live booking)
 * @param {object} [args.notify] the app's NotificationService: when given, each
 *        passenger is told through it (stored, live, and a phone push when the
 *        app is closed); without it the notice is stored and sent live only
 * @returns {Promise<{ told: number, failed: number, bySms: number, notReached: number }>}
 */
const notifyTripPassengers = async (prisma, { tripId, title, bodyFor, action, extra = {}, bookingIds = null, notify = null }) => {
    const bookings = await prisma.transitBooking.findMany({
        where: {
            tripId,
            status: { in: LIVE_BOOKING_STATUSES },
            ...(bookingIds ? { id: { in: bookingIds } } : {}),
        },
        select: { id: true, customerId: true, bookingRef: true, businessProfileId: true, metadata: true, seats: { select: { seatId: true } } },
    });
    let told = 0;
    let failed = 0;
    let bySms = 0;
    let notReached = 0;
    for (const b of bookings) {
        try {
            if (b.customerId == null) {
                const meta = b.metadata && typeof b.metadata === 'object' ? b.metadata : {};
                const phone = meta.buyer && typeof meta.buyer === 'object' ? meta.buyer.phone : null;
                const { queueSms, SMS_NOTICE_EVENT } = require('./transitCounterSaleService');
                const sms = await queueSms(prisma, {
                    businessProfileId: b.businessProfileId,
                    phone,
                    message: `${String(title)}: ${String(bodyFor(b))}`,
                    eventType: SMS_NOTICE_EVENT,
                });
                if (sms.status === 'QUEUED') bySms++;
                else notReached++;
                continue;
            }
            if (notify && typeof notify.sendNotification === 'function') {
                await notify.sendNotification({
                    userId: b.customerId,
                    title: String(title).slice(0, 200),
                    body: String(bodyFor(b)).slice(0, 1000),
                    category: 'GENERAL',
                    actionPayload: { route: '/marketplace/transit/my-trips', action, type: action, bookingId: b.id, tripId, ...extra },
                });
                if (global._io) {
                    global._io.to(`user_${b.customerId}`).emit('transit_trip_notice', { action, bookingId: b.id, tripId, title, ...extra });
                }
                told++;
                continue;
            }
            await prisma.notification.create({
                data: {
                    userId: b.customerId,
                    category: 'GENERAL',
                    title: String(title).slice(0, 200),
                    body: String(bodyFor(b)).slice(0, 1000),
                    actionPayload: { action, type: action, bookingId: b.id, tripId, ...extra },
                },
            });
            if (global._io) {
                global._io.to(`user_${b.customerId}`).emit('transit_trip_notice', { action, bookingId: b.id, tripId, title, ...extra });
            }
            told++;
        } catch (err) {
            failed++;
            logger.warn({ err: err.message, bookingId: b.id, tripId }, '[transitPassengerNotice] could not tell a passenger');
        }
    }
    try {
        require('../src/sockets/liveChannels').emitTrip(tripId, { tripId, notice: action, ...extra });
    } catch (_) { /* the live channel is best effort */ }
    return { told, failed, bySms, notReached };
};

/**
 * What a passenger is told when their coach is changed. A ticket bought at
 * the counter has no app booking to cancel and no fee to give back, so its
 * buyer is sent to the counter instead.
 */
const reassignedBody = (b, { trip, plate = '', when, moved = null }) => {
    const moves = Array.isArray(moved) ? moved : moved ? [moved] : [];
    const counter = b.customerId == null;
    let seatLine = '';
    if (moves.length === 1) seatLine = ` Your seat is now ${moves[0].to} (was ${moves[0].from}).`;
    if (moves.length > 1) seatLine = ` Your seats changed from ${moves.map(({ from, to }) => `${from} to ${to}`).join(', ')}.`;
    const line = `${trip.origin} to ${trip.destination}: you now travel on another coach${plate}, leaving at ${when} (GMT).${seatLine}`;
    const advice = counter
        ? 'Your ticket stays valid. If this no longer suits you, see the counter before departure.'
        : 'If this no longer suits you, cancel in the app before departure and you get everything back, fee included.';
    const message = `${line} ${advice}`;
    // SMS has 500 characters including the title. Drop long terminal names
    // before the channel could cut a seat assignment in half.
    const limit = counter ? 500 - REASSIGNMENT_TITLE.length - 2 : 1000;
    if (message.length <= limit) return message;
    const compact = `Departure at ${when} GMT.${seatLine} ${counter ? 'See the counter before departure.' : advice}`;
    if (compact.length <= limit) return compact;
    const check = counter ? 'Ask at the counter for your seats.' : 'Open My trips to check your seats.';
    return `Departure at ${when} GMT. ${check} ${advice}`;
};

module.exports = { notifyTripPassengers, reassignedBody, REASSIGNMENT_TITLE, LIVE_BOOKING_STATUSES };
