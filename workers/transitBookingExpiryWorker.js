// workers/transitBookingExpiryWorker.js
// =============================================================================
// AZAMAN — TRANSIT BOOKING EXPIRY WORKER (Phase 5.2)
//
// Cancels PENDING transit bookings (trip seat bookings) that were not paid or
// confirmed by the time the passenger was given (TransitBooking.expiresAt:
// services/transitReservationService), and frees the seats for others. A
// booking without that time is judged by ride.seatHoldMinutes from its
// creation. Passengers are reminded once before their seats go. Runs every 5
// minutes.
//
// Pattern follows escrowExpiryWorker: constructor deps + start()/stop() + _tick.
// =============================================================================

const logger = require('../src/config/logger');

const FIVE_MIN_MS = 5 * 60 * 1000;
const settings = require('../services/orderExpirySettingsService');
const reservations = require('../services/transitReservationService');
const { keepsBooking } = require('../services/outsidePayments/record');
const { released } = require('../services/outsidePayments/history');
// The candidate scan uses the smallest allowed hold; a booking with no
// expiresAt is then judged against its own business's window.
const MIN_HOLD_MS = settings.WINDOWS['ride.seatHoldMinutes'].min * 60 * 1000;

class TransitBookingExpiryWorker {
    constructor(prisma, io, notificationService, { intervalMs = FIVE_MIN_MS } = {}) {
        this.prisma = prisma;
        this.io = io || null;
        this.notificationService = notificationService || null;
        this.intervalMs = intervalMs;
        this._timer = null;
        this._running = false;
    }

    start() {
        if (this._timer) return;
        logger.info({ intervalMs: this.intervalMs }, '[TransitBookingExpiryWorker] started');
        this._timer = setInterval(() => this._tick().catch(err => {
            logger.error({ err }, '[TransitBookingExpiryWorker] tick error');
        }), this.intervalMs);
        // Don't block process exit
        this._timer.unref();
    }

    stop() {
        if (!this._timer) return;
        clearInterval(this._timer);
        this._timer = null;
        logger.info('[TransitBookingExpiryWorker] stopped');
    }

    async _tick() {
        if (this._running) return;
        this._running = true;
        try {
            const now = Date.now();
            const cutoff = new Date(now - MIN_HOLD_MS);
            await reservations.warnBeforeRelease(this.prisma, { notify: this.notificationService, now })
                .catch((err) => logger.error({ err }, '[TransitBookingExpiryWorker] reminders failed'));
            const graceMin = await settings.resolveMinutes(this.prisma, 'momo.promptMinutes');

            // Find PENDING transit bookings that may be past their seat hold
            const staleBookings = await this.prisma.transitBooking.findMany({
                where: {
                    status: 'PENDING',
                    createdAt: { lt: cutoff },
                    OR: [{ expiresAt: null }, { expiresAt: { lte: new Date(now) } }],
                },
                include: {
                    seats: true,
                    businessProfile: { select: { id: true, businessName: true, userId: true } },
                },
            });

            if (staleBookings.length === 0) return;

            logger.info({ count: staleBookings.length }, '[TransitBookingExpiryWorker] expiring stale bookings');

            const { cancelTransitBooking } = require('../services/transitBookingService');
            for (const booking of staleBookings) {
                try {
                    // The time the passenger was given (else the seat hold from
                    // creation), plus the MoMo prompt grace: a payment approved
                    // in the last seconds is allowed to land first.
                    const holdMin = booking.expiresAt ? null
                        : await settings.resolveMinutes(this.prisma, 'ride.seatHoldMinutes', booking.businessProfileId);
                    const heldTo = booking.expiresAt ? new Date(booking.expiresAt).getTime()
                        : new Date(booking.createdAt).getTime() + holdMin * 60 * 1000;
                    if (heldTo + graceMin * 60 * 1000 > now) continue;
                    const noteText = holdMin == null ? 'Payment not completed in time' : `Payment not completed within ${holdMin} minutes`;
                    // r28: route expiry through the canonical cancellation
                    // service — one transaction claims the booking, releases
                    // its seat assignments AND restores trip.availableSeats
                    // (the old inline code deleted seat rows but never
                    // restored capacity, permanently leaking seats), and
                    // resolves any escrow through the canonical economics.
                    // PENDING bookings are unpaid, so no money can move; a
                    // racing confirmation simply makes the claim lose.
                    // PENDING only: a booking paid since the read above is
                    // CONFIRMED and must not be cancelled (and refunded) out
                    // from under the passenger who just paid.
                    const result = await cancelTransitBooking(this.prisma, {
                        bookingId: booking.id,
                        cancelledBy: booking.customerId,
                        note: noteText,
                        onlyFromStatuses: ['PENDING'],
                        cancelReason: 'UNPAID_TIMEOUT',
                        // The passenger says they paid the operator: asked
                        // under the claim, so a proof sent just now counts.
                        beforeCommit: async (tx) => {
                            if (await keepsBooking(tx, 'SEAT', booking.id, now)) {
                                throw Object.assign(new Error('A payment is being checked.'), { code: 'NOT_CANCELLABLE' });
                            }
                            if (!booking.escrowId) await released(tx, { kind: 'SEAT', id: booking.id, business: booking.businessProfileId, reason: 'UNPAID_TIMEOUT' });
                        },
                    });
                    if (result && result.alreadyCancelled) continue;

                    logger.info({ bookingId: booking.id, bookingRef: booking.bookingRef },
                        '[TransitBookingExpiryWorker] expired pending booking');

                    // Notify customer via socket
                    if (this.io && booking.customerId) {
                        this.io.to(`user_${booking.customerId}`).emit('transit_booking_expired', {
                            bookingId: booking.id,
                            bookingRef: booking.bookingRef,
                            reason: 'UNPAID_TIMEOUT',
                        });
                    }

                    // Push notification
                    if (this.notificationService && booking.customerId) {
                        try {
                            await this.notificationService.sendNotification({
                                userId: booking.customerId,
                                title: 'Seat released',
                                body: `We released your seat on booking ${booking.bookingRef} because the operator did not confirm it in time. You were not charged in Azaman. If you already paid the operator, contact them.`,
                                category: 'GENERAL',
                                actionPayload: {
                                    type: 'BOOKING_RELEASED', bookingId: booking.id, bookingRef: booking.bookingRef,
                                    reason: 'UNPAID_TIMEOUT', ...reservations.PASSENGER_LINK,
                                },
                            });
                            if (booking.businessProfile?.userId) {
                                await this.notificationService.sendNotification({
                                    userId: booking.businessProfile.userId,
                                    title: 'Seat released',
                                    body: `Booking ${booking.bookingRef} was released because no payment was confirmed in time. The seat is free again.`,
                                    category: 'GENERAL',
                                    actionPayload: {
                                        type: 'BOOKING_RELEASED', bookingId: booking.id, bookingRef: booking.bookingRef,
                                        reason: 'UNPAID_TIMEOUT', route: '/business/notifications', action: 'VIEW_BUSINESS_ORDER',
                                    },
                                });
                            }
                        } catch (notifErr) {
                            logger.warn({ err: notifErr }, '[TransitBookingExpiryWorker] notification send failed');
                        }
                    }
                } catch (err) {
                    // Paid (or otherwise moved on) since the read: nothing to
                    // expire. Not an error.
                    if (err && err.code === 'NOT_CANCELLABLE') {
                        logger.info({ bookingId: booking.id },
                            '[TransitBookingExpiryWorker] booking left PENDING before expiry; skipped');
                        continue;
                    }
                    logger.error({ err, bookingId: booking.id },
                        '[TransitBookingExpiryWorker] failed to expire booking');
                }
            }
        } finally {
            this._running = false;
        }
    }
}

module.exports = TransitBookingExpiryWorker;
