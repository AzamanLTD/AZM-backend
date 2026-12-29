const logger = require('../src/config/logger');
const { testingOwnerId } = require('../services/businessActor');
const { newBillNumber } = require('../services/billNumber');
// controllers/transitController.js
// =============================================================================
// AZAMAN — TRANSIT BOOKING CONTROLLER (B-11, 2026-06-28)
//
// Handles ride-hailing / delivery booking lifecycle: create, list, get,
// cancel, complete. All endpoints are authenticated.
//
// Routes (mounted at /api/transit):
//   POST   /api/transit/bookings          — create a booking
//   GET    /api/transit/bookings          — list caller's bookings
//   GET    /api/transit/bookings/:id      — booking detail
//   PATCH  /api/transit/bookings/:id/status — update status (cancel/complete)
//   GET    /api/transit/trips/:id/manifest — who is on the trip (operator)
//   POST   /api/transit/bookings/:id/board-by-id — board after an ID check
//   POST   /api/transit/bookings/:id/boarding/confirm — passenger: "That was me"
//   POST   /api/transit/bookings/:id/boarding/report  — passenger: "Not me"
//   GET/PUT /api/transit/boarding-policy — owner: allow ID checks, or QR only
// =============================================================================

const VALID_TRANSITIONS = {
    PENDING:      ['CONFIRMED', 'CANCELLED'],
    // r27: CONFIRMED -> NO_SHOW is business-authoritative only (the 403
    // authority gate above rejects customers before this table is consulted);
    // a funded escrow is split through the canonical worker economics.
    CONFIRMED:    ['IN_PROGRESS', 'CANCELLED', 'NO_SHOW'],
    // r28: IN_PROGRESS is NOT cancellable — this unifies the two
    // contradictory contracts (this table admitted IN_PROGRESS -> CANCELLED
    // while the canonical service only cancels PENDING/CONFIRMED). A ride
    // that already started resolves through completion or dispute, never
    // through cancellation, so a funded escrow can never be dropped out
    // of its real settlement path by a late cancel.
    IN_PROGRESS:  ['COMPLETED'],
    COMPLETED:    [],
    CANCELLED:    [],
    NO_SHOW:      [],
};

// Booking metadata only the server writes: boarding and payout, the counter
// sale, and what the operator recorded about a reservation.
const SERVER_METADATA = [
    'boarding', 'payout', 'reassigned', 'channel', 'paidBy', 'soldBy', 'soldAt', 'buyer', 'ticket',
    'confirmed', 'directPayment', 'releaseWarnedAt',
];

function _isValidTransition(current, next) {
    const allowed = VALID_TRANSITIONS[current];
    return allowed && allowed.includes(next);
}

// POST /api/transit/bookings
exports.createBooking = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const {
            businessProfileId, vehicleId, pickupAddress, dropoffAddress,
            pickupLatitude, pickupLongitude, dropoffLatitude, dropoffLongitude,
            scheduledAt, amountUsdc, customerNote, metadata
        } = req.body;

        if (!businessProfileId || !pickupAddress || !dropoffAddress || amountUsdc == null) {
            return res.status(400).json({
                success: false,
                message: 'businessProfileId, pickupAddress, dropoffAddress, and amountUsdc are required.'
            });
        }

        const bizProfile = await prisma.businessProfile.findUnique({
            where: { id: businessProfileId },
            select: { id: true, isSuspended: true }
        });
        if (!bizProfile) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }
        if (bizProfile.isSuspended) {
            return res.status(403).json({ success: false, message: 'Business is suspended.' });
        }

        if (vehicleId) {
            const vehicle = await prisma.transitVehicle.findUnique({
                where: { id: vehicleId },
                select: { id: true, businessProfileId: true, isActive: true }
            });
            if (!vehicle || vehicle.businessProfileId !== businessProfileId) {
                return res.status(400).json({ success: false, message: 'Vehicle not found for this business.' });
            }
            if (!vehicle.isActive) {
                return res.status(409).json({ success: false, message: 'Vehicle is not active.' });
            }
        }

        const bookingRef = await newBillNumber((ref) => prisma.transitBooking.findUnique({ where: { bookingRef: ref }, select: { id: true } }));

        const booking = await prisma.transitBooking.create({
            data: {
                businessProfileId,
                vehicleId: vehicleId || null,
                customerId: userId,
                status: 'PENDING',
                pickupAddress,
                dropoffAddress,
                pickupLatitude: pickupLatitude ? parseFloat(pickupLatitude) : null,
                pickupLongitude: pickupLongitude ? parseFloat(pickupLongitude) : null,
                dropoffLatitude: dropoffLatitude ? parseFloat(dropoffLatitude) : null,
                dropoffLongitude: dropoffLongitude ? parseFloat(dropoffLongitude) : null,
                scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
                amountUsdc: parseFloat(amountUsdc),
                customerNote: customerNote || null,
                bookingRef,
                // A client never writes how a booking was sold, paid or boarded.
                metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata)
                    ? Object.fromEntries(Object.entries(metadata).filter(([k]) => !SERVER_METADATA.includes(k)))
                    : null
            },
            include: {
                vehicle: true,
                businessProfile: {
                    select: { id: true, businessName: true, isTesting: true, logoUrl: true }
                }
            }
        });

        return res.status(201).json({ success: true, booking });
    } catch (err) {
        logger.error({ err: err }, '[transit.createBooking] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/transit/bookings
exports.listBookings = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { status, role, cursor } = req.query;
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);

        const where = {};
        if (role === 'business') {
            // The owner, or staff with a trips or manifest right.
            const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.trips.view', 'transit.trips.manage', 'transit.manifests.view', 'transit.manifests.manage'], { id: true });
            if (profile) where.businessProfileId = profile.id;
            else return res.status(200).json({ success: true, bookings: [], hasMore: false });
        } else {
            where.customerId = userId;
        }
        if (status) where.status = String(status).toUpperCase();

        const bookings = await prisma.transitBooking.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: limit + 1,
            include: {
                vehicle: { select: { id: true, type: true, make: true, model: true, licensePlate: true, driverName: true, driverPhone: true } },
                businessProfile: { select: { id: true, businessName: true, isTesting: true, logoUrl: true } }
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
        });

        const hasMore = bookings.length > limit;
        const slice = hasMore ? bookings.slice(0, limit) : bookings;
        const nextCursor = hasMore ? slice[slice.length - 1].id : null;

        // Where each fare is: HELD, PAID_OUT, REFUNDED, REPORTED or UNPAID.
        const escrowIds = slice.map(b => b.escrowId).filter(Boolean);
        if (escrowIds.length > 0) {
            const { paymentOf } = require('../services/transitBoardingService');
            const escrows = await prisma.smartEscrow.findMany({
                where: { id: { in: escrowIds } },
                select: { id: true, status: true },
            });
            const statusOf = new Map(escrows.map(e => [e.id, e.status]));
            slice.forEach((b) => { b.payment = paymentOf(b.escrowId ? statusOf.get(b.escrowId) : null); });
        } else {
            slice.forEach((b) => { b.payment = 'UNPAID'; });
        }
        // Paid to the operator, not in Azaman, because the operator said so.
        const { directPaymentOf } = require('../services/transitReservationService');
        slice.forEach((b) => { if (!b.escrowId && directPaymentOf(b)) b.payment = 'PAID_DIRECT'; });

        // Where each coach is (My trips): status, the crew's taps and a live
        // delay, from the trip itself (transitTripStatusService.journeyOf).
        const tripIds = [...new Set(slice.map(b => b.tripId).filter(Boolean))];
        if (tripIds.length > 0) {
            const { journeyOf } = require('../services/transitTripStatusService');
            const trips = await prisma.transitTrip.findMany({
                where: { id: { in: tripIds } },
                select: { id: true, status: true, origin: true, destination: true, departureAt: true, arrivalAt: true, metadata: true },
            });
            const tripOf = new Map(trips.map(t => [t.id, t]));
            slice.forEach((b) => { b.journey = b.tripId ? journeyOf(tripOf.get(b.tripId)) : null; });
        }

        return res.status(200).json({ success: true, bookings: slice, hasMore, nextCursor });
    } catch (err) {
        logger.error({ err: err }, '[transit.listBookings] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/transit/bookings/:id
exports.getBooking = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { id } = req.params;

        const booking = await prisma.transitBooking.findUnique({
            where: { id },
            include: {
                vehicle: true,
                businessProfile: { select: { id: true, userId: true, businessName: true, isTesting: true, logoUrl: true, phoneNumber: true } }
            }
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: 'Booking not found.' });
        }

        const isCustomer = booking.customerId === userId;
        const isOwner = await _ownsBooking(prisma, req, booking);
        if (!isCustomer && !isOwner) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        return res.status(200).json({ success: true, booking });
    } catch (err) {
        logger.error({ err: err }, '[transit.getBooking] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// The operator's owner, or an admin working as the owner of one of Azaman's own
// testing businesses.
async function _ownsBooking(prisma, req, booking) {
    if (booking.businessProfile.userId === req.user.id) return true;
    return (await testingOwnerId(prisma, req, booking.businessProfile.id)) !== null;
}

// PATCH /api/transit/bookings/:id/status
exports.updateBookingStatus = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const userId = req.user.id;
        const { id } = req.params;
        const { status, driverNote } = req.body;

        if (!status) {
            return res.status(400).json({ success: false, message: 'status is required.' });
        }

        const nextStatus = String(status).toUpperCase();
        const booking = await prisma.transitBooking.findUnique({
            where: { id },
            include: { businessProfile: { select: { id: true, userId: true } } }
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: 'Booking not found.' });
        }

        const isCustomer = booking.customerId === userId;
        const isOwner = await _ownsBooking(prisma, req, booking);
        if (!isCustomer && !isOwner) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        // r27/P0-B: NO_SHOW is business/operator/worker-authoritative. A
        // customer may only CANCEL their own booking (per the existing
        // cancellation contract). Customer-set NO_SHOW used to remove a
        // CONFIRMED booking from the no-show worker's candidate set BEFORE
        // the worker could execute the penalty/refund economics.
        if (!isOwner && nextStatus !== 'CANCELLED') {
            return res.status(403).json({ success: false, message: 'Only the business can update to this status.' });
        }
        if (!_isValidTransition(booking.status, nextStatus)) {
            return res.status(409).json({
                success: false,
                message: `Cannot transition from ${booking.status} to ${nextStatus}.`
            });
        }

        // Keeping a seat reservation: one conditional, audited change, never a
        // booking released in between, and never recorded as paid from here
        // (POST /api/business-os/transit/reservations/:id/confirm records that).
        if (nextStatus === 'CONFIRMED' && booking.tripId && !booking.escrowId) {
            const reservations = require('../services/transitReservationService');
            try {
                const kept = await reservations.confirmReservation(prisma, {
                    bookingId: booking.id, businessProfileId: booking.businessProfileId,
                    actorUserId: userId, actorName: req.user.username || null, paid: false, ipAddress: req.ip || null,
                });
                const updated = await prisma.transitBooking.findUnique({
                    where: { id: booking.id },
                    include: {
                        vehicle: { select: { id: true, type: true, make: true, model: true, licensePlate: true, driverName: true } },
                        businessProfile: { select: { id: true, businessName: true, isTesting: true } },
                    },
                });
                if (io) io.to(`user_${booking.customerId}`).emit('transit_booking_update', updated);
                res.status(200).json({ success: true, booking: updated });
                if (kept.confirmed) {
                    await reservations.tellPassengerConfirmed(prisma, {
                        bookingId: booking.id, notify: req.app.get('notificationService') || null, paidDirect: false,
                    });
                }
                return undefined;
            } catch (err) {
                if (!err.httpStatus) throw err;
                return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
            }
        }

        // A paid passenger is a no-show only once the boarding window has
        // closed (penalty split or refund alike): before that they can still
        // board with a valid code.
        if (nextStatus === 'NO_SHOW') {
            const { isPaidTransitBooking } = require('../services/qrCheckInService');
            if (await isPaidTransitBooking(prisma, booking)) {
                const { assertNoShowWindowClosed } = require('../services/transitBookingService');
                try {
                    await assertNoShowWindowClosed(prisma, booking);
                } catch (err) {
                    return res.status(err.httpStatus || 409).json({ success: false, code: err.code, message: err.message });
                }
            }
        }

        // A paid booking boards only by the passenger's QR or an ID check
        // (that boarding is what releases the fare at completion), never by
        // a status write.
        if (nextStatus === 'IN_PROGRESS') {
            const { isPaidTransitBooking } = require('../services/qrCheckInService');
            if (await isPaidTransitBooking(prisma, booking)) {
                return res.status(409).json({
                    success: false,
                    code: 'QR_BOARDING_REQUIRED',
                    message: 'This booking is paid. Board it by scanning the passenger\'s boarding QR, or by an ID check.',
                });
            }
        }

        // r28 / P0-C: CANCELLED is delegated to the canonical transactional
        // cancellation service — booking claim, seat release, capacity
        // restore, escrow refund, ledger and TransactionHistory all commit
        // together, or nothing does. This controller never mutates a booking
        // to CANCELLED directly (the old direct update refunded nothing,
        // freed no seats and restored no capacity while reporting success).
        if (nextStatus === 'CANCELLED') {
            const { cancelTransitBooking } = require('../services/transitBookingService');
            let owed = null;
            try {
                const result = await cancelTransitBooking(prisma, {
                    bookingId: booking.id,
                    cancelledBy: userId,
                    note: driverNote,
                    onOwed: (told) => { owed = told; },
                });
                if (owed) await require('../services/outsidePayments').announce(req.app, owed).catch((err) => logger.warn({ err }, '[transit] refund notice failed'));
                if (io) {
                    io.to(`user_${booking.customerId}`).emit('transit_booking_update', result.booking);
                    if (booking.businessProfile.userId !== booking.customerId) {
                        io.to(`user_${booking.businessProfile.userId}`).emit('transit_booking_update', result.booking);
                    }
                }
                res.status(200).json({
                    success: true,
                    booking: result.booking,
                    refund: result.refund,
                    alreadyCancelled: result.alreadyCancelled,
                });
                if (result.givenUp) await require('../services/transitReservationService').tellOperatorGivenUp(req.app, result);
                // The operator let an unpaid reservation go: tell the passenger.
                if (isOwner && !isCustomer && booking.status === 'PENDING' && !result.alreadyCancelled) {
                    await require('../services/transitReservationService').tellPassengerDeclined(prisma, {
                        bookingId: booking.id, notify: req.app.get('notificationService') || null,
                    });
                }
                return undefined;
            } catch (err) {
                if (err.httpStatus) {
                    return res.status(err.httpStatus).json({ success: false, message: err.message });
                }
                // Refund/ledger failure: the whole operation rolled back —
                // never a false success. Surface the honest error.
                logger.error({ err: err.message }, '[transit.updateBookingStatus] canonical cancellation failed');
                return res.status(500).json({ success: false, message: 'Cancellation failed and was fully rolled back; no state changed. Retry is safe.' });
            }
        }

        // r27: business-initiated NO_SHOW must not diverge economically from
        // the worker's canonical path — a plain status flip here would leave a
        // funded escrow stranded outside every sweep's candidate set. Route
        // it through the same penalty/refund split the worker performs.
        if (nextStatus === 'NO_SHOW' && booking.escrowId) {
            const { splitReleaseFundedEscrow } = require('../services/bookingEscrowService');
            const escrow = await prisma.smartEscrow.findUnique({ where: { id: booking.escrowId } });
            const claimable = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];
            if (escrow && claimable.includes(escrow.status)) {
                const penaltyPct = booking.noShowPenaltyPct ? Number(booking.noShowPenaltyPct) : null;
                const penaltyFlat = booking.noShowPenaltyUsdc ? Number(booking.noShowPenaltyUsdc) : null;
                if (penaltyPct || penaltyFlat) {
                    await splitReleaseFundedEscrow(prisma, {
                        escrowId: booking.escrowId,
                        penaltyPct,
                        penaltyFlatUsdc: penaltyFlat,
                        reason: 'Business-initiated transit no-show',
                        bookingType: 'TRANSIT',
                        bookingId: booking.id,
                    });
                    // splitReleaseFundedEscrow atomically moved the booking to
                    // NO_SHOW with the penalty applied — re-read and return.
                    const splitUpdated = await prisma.transitBooking.findUnique({
                        where: { id: booking.id },
                        include: {
                            vehicle: { select: { id: true, type: true, make: true, model: true, licensePlate: true, driverName: true } },
                            businessProfile: { select: { id: true, businessName: true, isTesting: true } }
                        }
                    });
                    if (io) {
                        io.to(`user_${booking.customerId}`).emit('transit_booking_update', splitUpdated);
                        if (booking.businessProfile.userId !== booking.customerId) {
                            io.to(`user_${booking.businessProfile.userId}`).emit('transit_booking_update', splitUpdated);
                        }
                    }
                    return res.status(200).json({ success: true, booking: splitUpdated });
                }
                // No penalty set: the passenger is refunded in full, with the
                // NO_SHOW claim, in one transaction (a bare status flip left
                // the fare locked until the 30-day expiry refund).
                const { noShowTransitBookingWithRefund } = require('../services/transitBookingService');
                try {
                    const result = await noShowTransitBookingWithRefund(prisma, {
                        bookingId: booking.id,
                        driverNote: driverNote || null,
                    });
                    if (io) {
                        io.to(`user_${booking.customerId}`).emit('transit_booking_update', result.booking);
                        if (booking.businessProfile.userId !== booking.customerId) {
                            io.to(`user_${booking.businessProfile.userId}`).emit('transit_booking_update', result.booking);
                        }
                    }
                    return res.status(200).json({ success: true, booking: result.booking, refund: result.refund });
                } catch (err) {
                    if (err.httpStatus) {
                        return res.status(err.httpStatus).json({ success: false, message: err.message });
                    }
                    logger.error({ err: err.message }, '[transit.updateBookingStatus] no-show refund failed');
                    return res.status(500).json({ success: false, message: 'No-show failed and was fully rolled back; no state changed. Retry is safe.' });
                }
            }
        }

        // COMPLETED releases a wallet-paid fare to the operator in the same
        // transaction as the status claim (completeTransitBooking). Without
        // it the fare stayed locked in escrow and the expiry worker refunded
        // the passenger 30 days later: a completed trip the operator was
        // never paid for.
        if (nextStatus === 'COMPLETED') {
            const { completeTransitBooking } = require('../services/transitBookingService');
            try {
                const result = await completeTransitBooking(prisma, { bookingId: booking.id });
                if (io) {
                    io.to(`user_${booking.customerId}`).emit('transit_booking_update', result.booking);
                    if (booking.businessProfile.userId !== booking.customerId) {
                        io.to(`user_${booking.businessProfile.userId}`).emit('transit_booking_update', result.booking);
                    }
                }
                return res.status(200).json({
                    success: true,
                    booking: result.booking,
                    release: result.release,
                    escrowNotReleased: result.escrowNotReleased,
                    alreadyCompleted: result.alreadyCompleted,
                });
            } catch (err) {
                if (err.httpStatus) {
                    return res.status(err.httpStatus).json({ success: false, message: err.message });
                }
                logger.error({ err: err.message }, '[transit.updateBookingStatus] completion failed');
                return res.status(500).json({ success: false, message: 'Completion failed and was fully rolled back; no state changed. Retry is safe.' });
            }
        }

        const updateData = { status: nextStatus };
        if (nextStatus === 'CONFIRMED' && !booking.pickupTime) {
            updateData.pickupTime = new Date();
        }
        if (nextStatus === 'NO_SHOW') {
            updateData.driverNote = driverNote || null;
        }

        const updated = await prisma.transitBooking.update({
            // Only from the status it was judged in: a booking released, cancelled
            // or paid in between keeps that change.
            where: { id, status: booking.status },
            data: updateData,
            include: {
                vehicle: { select: { id: true, type: true, make: true, model: true, licensePlate: true, driverName: true } },
                businessProfile: { select: { id: true, businessName: true, isTesting: true } }
            }
        }).catch((err) => {
            if (err && err.code === 'P2025') return null;
            throw err;
        });
        if (!updated) {
            return res.status(409).json({ success: false, code: 'BOOKING_CHANGED', message: 'This booking just changed. Reload and try again.' });
        }

        // Real-time notification to both parties
        if (io) {
            io.to(`user_${booking.customerId}`).emit('transit_booking_update', updated);
            if (booking.businessProfile.userId !== booking.customerId) {
                io.to(`user_${booking.businessProfile.userId}`).emit('transit_booking_update', updated);
            }
        }

        return res.status(200).json({ success: true, booking: updated });
    } catch (err) {
        logger.error({ err: err }, '[transit.updateBookingStatus] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/transit/bookings/:id/checkin-qr
// The service contract is (prisma, { bookingId, customerId }). The previous
// call passed (bookingId, userId) and therefore threw "bookingId is required"
// on every request: this route could never issue a QR.
exports.generateTransitCheckInQR = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const bookingId = req.params.id;
        const svc = require('../services/qrCheckInService');

        const booking = await prisma.transitBooking.findUnique({ where: { id: bookingId } });
        if (!booking) {
            return res.status(404).json({ success: false, message: 'Booking not found.' });
        }
        if (booking.customerId !== userId) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }
        if (booking.status !== 'CONFIRMED') {
            // A QR only exists to claim the CONFIRMED -> IN_PROGRESS transition,
            // so issuing one for any other state would be a dead code.
            return res.status(409).json({
                success: false,
                message: `Booking must be CONFIRMED to generate QR (current: ${booking.status}).`,
            });
        }

        const tokenData = await svc.generateTransitCheckInToken(prisma, { bookingId, customerId: userId });
        return res.status(200).json({ success: true, ...tokenData });
    } catch (err) {
        if (err && err.code && String(err.code).startsWith('QR_SIGNING_KEY')) {
            // Fail closed as an availability problem, not a client error, and
            // never echo the key or its value.
            logger.error({ code: err.code }, '[transit.generateTransitCheckInQR] signing key unavailable');
            return res.status(503).json({ success: false, code: err.code, message: 'QR check-in is temporarily unavailable.' });
        }
        logger.error({ err: err }, '[transit.generateTransitCheckInQR] error');
        return res.status(400).json({ success: false, message: err.message });
    }
};

// POST /api/transit/boarding
// The QR string is a SIGNED TOKEN, never a booking id. The previous call
// handed it to transitCheckIn as if it were one, so the signature, the
// expiry, the customer binding and the business binding were all bypassed.
exports.transitBoarding = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const token = req.body.token || req.body.code; // `code` kept for older clients
        if (!token) {
            return res.status(400).json({ success: false, message: 'QR code is required.' });
        }

        // The owner, or staff with transit.manifests.manage (drivers,
        // conductors), board for the business they act for, and only its
        // own bookings (compared by business, not by owner).
        const { resolveBusinessActor } = require('../services/businessActor');
        const boardingActor = await resolveBusinessActor(prisma, req, { anyOf: ['transit.manifests.manage'] });
        if (!boardingActor) return _notBoarding(res);
        const svc = require('../services/qrCheckInService');
        const result = await svc.verifyTransitTokenAndBoard(prisma, { token, businessProfileId: boardingActor.businessProfileId });
        return res.status(200).json(result);
    } catch (err) {
        if (err && err.code && String(err.code).startsWith('QR_SIGNING_KEY')) {
            logger.error({ code: err.code }, '[transit.transitBoarding] signing key unavailable');
            return res.status(503).json({ success: false, code: err.code, message: 'QR check-in is temporarily unavailable.' });
        }
        if (err && err.name === 'QrTokenError') {
            // A rejected token is a client problem; it must not surface as 500.
            // A token that was already consumed is a conflict, not a bad
            // request: the caller's QR was valid, the booking just moved on.
            const status = err.code === 'QR_TOKEN_ALREADY_USED' ? 409 : 400;
            return res.status(status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err: err }, '[transit.transitBoarding] error');
        return res.status(400).json({ success: false, message: err.message });
    }
};

// ── Boarding: manifest, ID check, the passenger's answer, policy ─────────────
// The business is the one the caller acts for (services/businessActor), and
// a trip, booking or policy is that business's own, compared by id. These
// handlers passed the owner's user id (or the caller's own), which matched
// every business of that owner: staff of one of an owner's businesses read
// and boarded passengers of the others, and the policy was always read from
// and written to the owner's oldest business.
const _notBoarding = (res) => res.status(403).json({
    success: false,
    code: 'NOT_PERMITTED',
    message: 'Only the business, or its staff with the right, can board passengers.',
});
const _boardingFail = (res, err, tag) => {
    if (err && err.httpStatus) {
        return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err: err && err.message }, tag);
    return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
};

// GET /api/transit/trips/:id/manifest — the operator's passenger list, by seat.
// The owner, or staff with a transit manifest right (as on the business
// routes). Anyone else reads the trip as missing: no probing of trip ids.
exports.tripManifest = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: ['transit.manifests.view', 'transit.manifests.manage'] });
        if (!actor) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Trip not found.' });
        const { buildTripManifest } = require('../services/transitBoardingService');
        const manifest = await buildTripManifest(prisma, { tripId: req.params.id, businessProfileId: actor.businessProfileId });
        return res.status(200).json({ success: true, manifest });
    } catch (err) {
        return _boardingFail(res, err, '[transit.tripManifest] error');
    }
};

// POST /api/transit/bookings/:id/board-by-id  { azamanId }
// Staff checked the passenger's photo and ID against the booking.
exports.boardById = async (req, res) => {
    const prisma = req.app.get('prisma');
    let result;
    try {
        // The owner, or staff with transit.manifests.manage (drivers,
        // conductors), board for the business.
        const { resolveBusinessActor } = require('../services/businessActor');
        const boardingActor = await resolveBusinessActor(prisma, req, { anyOf: ['transit.manifests.manage'] });
        // Anyone else reads the booking as missing, as the service answers
        // for another business's booking.
        if (!boardingActor) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Booking not found.' });
        const { boardByIdCheck } = require('../services/transitBoardingService');
        result = await boardByIdCheck(prisma, {
            bookingId: req.params.id,
            businessProfileId: boardingActor.businessProfileId,
            actorUserId: req.user.id,
            azamanId: req.body && req.body.azamanId,
        });
    } catch (err) {
        return _boardingFail(res, err, '[transit.boardById] error');
    }
    await _noticeIdCheckBoarding(req.app, result);
    return res.status(200).json(result);
};

// Post-commit and best effort: the boarding stands either way. The passenger
// hears at once, so a boarding that was not them is reported before the held
// fare is released. Used by this route and the business routes' manifest.
const _noticeIdCheckBoarding = async (app, result) => {
    try {
        const io = app.get('socketio');
        if (io) io.to(`user_${result.booking.customerId}`).emit('transit_booking_update', result.booking);
        const notifier = app.get('notificationService');
        if (notifier && typeof notifier.sendNotification === 'function') {
            await notifier.sendNotification({
                userId: result.booking.customerId,
                title: 'You were boarded by ID check',
                body: `${result.businessName || 'Your operator'} checked your ID and boarded you. `
                    + 'Was this you? Confirm it or report it in Your trips.',
                category: 'GENERAL',
                actionPayload: { action: 'OPEN_TRANSIT_TRIPS', bookingId: result.booking.id },
            });
        }
    } catch (err) {
        // The trip's "Was this you?" card in the app (from the booking's
        // boarding record) still asks them; the push is the prompt.
        logger.error({ err: err && err.message, bookingId: result && result.booking && result.booking.id }, '[transit.boardById] passenger notice failed');
    }
};
exports._noticeIdCheckBoarding = _noticeIdCheckBoarding;

// POST /api/transit/bookings/:id/boarding/confirm — the passenger: "That was me".
exports.confirmBoarding = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { confirmIdCheckBoarding } = require('../services/transitBoardingService');
        const out = await confirmIdCheckBoarding(prisma, { bookingId: req.params.id, customerId: req.user.id });
        return res.status(200).json(out);
    } catch (err) {
        return _boardingFail(res, err, '[transit.confirmBoarding] error');
    }
};

// POST /api/transit/bookings/:id/boarding/report  { reason } — the passenger: "Not me".
exports.reportBoarding = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { reportIdCheckBoarding } = require('../services/transitBoardingService');
        const out = await reportIdCheckBoarding(prisma, {
            bookingId: req.params.id,
            customerId: req.user.id,
            reason: req.body && req.body.reason,
        });
        // The operator hears that the fare is held for review (best effort).
        if (!out.alreadyReported && out.operatorUserId) {
            try {
                const notifier = req.app.get('notificationService');
                if (notifier && typeof notifier.sendNotification === 'function') {
                    await notifier.sendNotification({
                        userId: out.operatorUserId,
                        title: 'A passenger reported a boarding',
                        body: `Booking ${out.bookingRef}: the passenger says they were not the one boarded. `
                            + 'The fare is held while Azaman reviews it.',
                        category: 'GENERAL',
                        actionPayload: { action: 'OPEN_DISPUTE', disputeId: out.disputeId },
                    });
                }
            } catch (err) {
                logger.warn({ err: err && err.message }, '[transit.reportBoarding] operator notice failed');
            }
        }
        const { operatorUserId, ...body } = out;
        return res.status(200).json(body);
    } catch (err) {
        return _boardingFail(res, err, '[transit.reportBoarding] error');
    }
};

// GET /api/transit/boarding-policy
exports.getBoardingPolicy = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { getTransitBoardingPolicy } = require('../services/transitBoardingService');
        // Anyone acting for the business reads it (staff need to know how to board).
        const actor = await require('../services/businessActor').resolveBusinessActor(prisma, req);
        if (!actor) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Business profile not found.' });
        const policy = await getTransitBoardingPolicy(prisma, { businessProfileId: actor.businessProfileId });
        return res.status(200).json({ success: true, policy });
    } catch (err) {
        return _boardingFail(res, err, '[transit.getBoardingPolicy] error');
    }
};

// PUT /api/transit/boarding-policy  { allowIdCheck: boolean }
exports.setBoardingPolicy = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { setTransitBoardingPolicy } = require('../services/transitBoardingService');
        // The owner, or a manager with settings.manage.
        const actor = await require('../services/businessActor').resolveBusinessActor(prisma, req, { anyOf: ['settings.manage'] });
        if (!actor) return res.status(403).json({ success: false, code: 'NOT_PERMITTED', message: 'Only the owner or a manager with settings rights can change this.' });
        const policy = await setTransitBoardingPolicy(prisma, {
            businessProfileId: actor.businessProfileId,
            allowIdCheck: req.body && req.body.allowIdCheck,
        });
        return res.status(200).json({ success: true, policy });
    } catch (err) {
        return _boardingFail(res, err, '[transit.setBoardingPolicy] error');
    }
};
