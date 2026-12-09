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
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const LIVE_BOOKING_STATUSES = ['PENDING', 'CONFIRMED', 'IN_PROGRESS'];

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
 * @returns {Promise<{ told: number, failed: number }>}
 */
const notifyTripPassengers = async (prisma, { tripId, title, bodyFor, action, extra = {}, bookingIds = null, notify = null }) => {
    const bookings = await prisma.transitBooking.findMany({
        where: {
            tripId,
            status: { in: LIVE_BOOKING_STATUSES },
            ...(bookingIds ? { id: { in: bookingIds } } : {}),
        },
        select: { id: true, customerId: true, bookingRef: true, seats: { select: { seatId: true } } },
    });
    let told = 0;
    let failed = 0;
    for (const b of bookings) {
        try {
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
    return { told, failed };
};

module.exports = { notifyTripPassengers, LIVE_BOOKING_STATUSES };
