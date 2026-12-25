// services/bookingExpiryService.js
// =============================================================================
// Automatic release of Stay requests that nobody paid for or accepted in time
// (17 Dec 2026). The Ride seat hold is released by workers/transitBookingExpiryWorker.
//
// A PENDING stay is either
//   - waiting for the hotel to accept it (no escrow, or a funded escrow): window
//     stay.merchantAcceptMinutes, reason NOT_ACCEPTED_TIMEOUT, and a funded
//     escrow is refunded through the same path as a cancellation; or
//   - waiting for the guest to pay (escrow still DRAFT): window
//     stay.unpaidHoldMinutes plus the MoMo prompt grace, reason UNPAID_TIMEOUT.
// Only HOSPITALITY businesses are swept. Every release is the lifecycle
// service's conditional claim, so a stay confirmed or paid first is left alone
// and a second run does nothing.
// =============================================================================

const logger = require('../src/config/logger');
const settings = require('./orderExpirySettingsService');
const lifecycle = require('./reservationLifecycleService');

const BATCH = 200;

const COPY = Object.freeze({
    UNPAID_TIMEOUT: (ref) => ({
        title: 'Booking released',
        body: `We released your booking ${ref} because it was not paid in time. You have not been charged.`,
    }),
    NOT_ACCEPTED_TIMEOUT: (ref) => ({
        title: 'Booking released',
        body: `We released your booking ${ref} because the hotel did not accept it in time. Any payment has been returned to you.`,
    }),
});

/** The hotel answered with other dates and the guest did not: neither side is told the hotel was silent. */
const OFFER_UNANSWERED = Object.freeze({
    guest: (ref) => ({ title: 'Booking released', body: `We released your booking ${ref} because the other dates were not answered in time. You can ask again.` }),
    hotel: (ref) => `Booking ${ref} was released: the guest did not answer the other dates in time.`,
});

async function notifyStay(notificationService, reservation, ownerId, reason) {
    if (!notificationService) return;
    const unansweredOffer = reason === 'NOT_ACCEPTED_TIMEOUT' && Boolean(reservation.proposedStartDatetime);
    const payload = {
        type: 'BOOKING_RELEASED', bookingId: reservation.id, bookingRef: reservation.reservationRef,
        reason, route: '/my-bookings',
    };
    try {
        await notificationService.sendNotification({
            userId: reservation.customerId,
            ...(unansweredOffer ? OFFER_UNANSWERED.guest : COPY[reason])(reservation.reservationRef),
            category: 'GENERAL', actionPayload: payload,
        });
    } catch (err) {
        logger.warn({ err, reservationId: reservation.id }, '[bookingExpiry] customer notification failed');
    }
    if (ownerId) {
        try {
            await notificationService.sendNotification({
                userId: ownerId, title: 'Booking released',
                body: unansweredOffer ? OFFER_UNANSWERED.hotel(reservation.reservationRef)
                    : `Booking ${reservation.reservationRef} was released automatically (${reason === 'UNPAID_TIMEOUT' ? 'not paid in time' : 'not accepted in time'}).`,
                category: 'GENERAL', actionPayload: { ...payload, route: '/business/reservations' },
            });
        } catch (err) {
            logger.warn({ err, reservationId: reservation.id }, '[bookingExpiry] business notification failed');
        }
    }
}

/**
 * When a stay request asked at `since` runs out of time: the hotel's window
 * after that, and for a day stay never later than its last hour.
 */
function answerWindowEnds({ since, minutes, dayStay = false, endDatetime = null }) {
    const window = new Date(since).getTime() + minutes * 60 * 1000;
    return new Date(dayStay && endDatetime ? Math.min(window, new Date(endDatetime).getTime()) : window);
}

/** Deadline for a new stay request, for stamping expiresAt at creation. */
async function stayAcceptDeadline(prisma, { businessProfileId, createdAt = new Date(), dayStay = false, endDatetime = null }) {
    try {
        const minutes = await settings.resolveMinutes(prisma, 'stay.merchantAcceptMinutes', businessProfileId);
        return answerWindowEnds({ since: createdAt, minutes, dayStay, endDatetime });
    } catch (err) {
        logger.warn({ err }, '[bookingExpiry] could not compute a stay deadline');
        return null;
    }
}

async function sweepPendingStays(prisma, { notificationService = null, now = new Date() } = {}) {
    const graceMin = await settings.resolveMinutes(prisma, 'momo.promptMinutes');
    const earliest = Math.min(settings.WINDOWS['stay.unpaidHoldMinutes'].min, settings.WINDOWS['stay.merchantAcceptMinutes'].min) * 60 * 1000;
    const rows = await prisma.reservation.findMany({
        where: {
            status: 'PENDING',
            OR: [{ createdAt: { lt: new Date(now.getTime() - earliest) } }, { dayStay: true, endDatetime: { lte: now } }],
            businessProfile: { category: 'HOSPITALITY' },
        },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
        select: {
            id: true, reservationRef: true, customerId: true, createdAt: true, expiresAt: true, businessProfileId: true, proposedStartDatetime: true,
            dayStay: true, endDatetime: true,
            escrow: { select: { id: true, status: true } },
            businessProfile: { select: { id: true, userId: true } },
        },
    });

    const result = { scanned: rows.length, released: 0, skipped: 0, errors: 0 };
    for (const r of rows) {
        try {
            const unpaid = r.escrow?.status === 'DRAFT';
            const reason = unpaid ? 'UNPAID_TIMEOUT' : 'NOT_ACCEPTED_TIMEOUT';
            const key = unpaid ? 'stay.unpaidHoldMinutes' : 'stay.merchantAcceptMinutes';
            const minutes = await settings.resolveMinutes(prisma, key, r.businessProfileId) + (unpaid ? graceMin : 0);
            // The window is counted from creation; a stamped expiresAt can only
            // hold a request longer (a business-specific deadline), never shorten it.
            const over = answerWindowEnds({ since: r.createdAt, minutes, dayStay: r.dayStay, endDatetime: r.endDatetime }) <= now;
            const stamped = !unpaid && r.expiresAt ? r.expiresAt.getTime() > now.getTime() : false;
            if (!over || stamped) { result.skipped += 1; continue; }
            // A request whose day is over is closed however new it is.
            const cutoff = r.dayStay && r.endDatetime <= now ? now : new Date(now.getTime() - minutes * 60 * 1000);

            await lifecycle.expirePendingReservation(prisma, { reservationId: r.id, reason, cutoff, asOf: now });
            result.released += 1;
            logger.info({ reservationId: r.id, reason }, '[bookingExpiry] stay released');
            await notifyStay(notificationService, r, r.businessProfile?.userId, reason);
        } catch (err) {
            if (['RESERVATION_NOT_CANCELLABLE', 'RESERVATION_STATE_CONFLICT', 'ESCROW_STATE_CONFLICT', 'ESCROW_IN_DISPUTE'].includes(err.code)) {
                result.skipped += 1; continue;
            }
            result.errors += 1;
            logger.error({ err, reservationId: r.id }, '[bookingExpiry] failed to release stay');
        }
    }
    return result;
}

module.exports = { sweepPendingStays, stayAcceptDeadline, answerWindowEnds, COPY };
