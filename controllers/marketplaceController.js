// controllers/marketplaceController.js
// =============================================================================
// AZAMAN — MARKETPLACE OVERFLOW CONTROLLER (2026-07-02)
//
// New endpoints for the marketplace overhaul:
//   - QR check-in (generate + verify + AZM-ID search)
//   - Transit trip listing + seat availability + seat booking
//   - Review → Story promotion
//   - No-show penalty setting (business portal)
// =============================================================================

// ── QR CHECK-IN ──────────────────────────────────────────────────────────────

// GET /api/marketplace/reservations/:id/checkin-qr
const logger = require('../src/config/logger');
exports.generateCheckInQR = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const qrSvc = require('../services/qrCheckInService');
        const result = await qrSvc.generateCheckInToken(prisma, {
            reservationId: req.params.id,
            customerId: req.user.id,
        });
        // Attach business name for display
        const reservation = await prisma.reservation.findUnique({
            where: { id: req.params.id },
            include: { businessProfile: { select: { businessName: true, isTesting: true, logoUrl: true } } }
        });
        result.businessName = reservation?.businessProfile?.businessName;
        result.businessLogoUrl = reservation?.businessProfile?.logoUrl;
        Object.assign(result, testingTag(reservation?.businessProfile));
        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        if (err && err.code && String(err.code).startsWith('QR_SIGNING_KEY')) {
            logger.error({ code: err.code }, '[generateCheckInQR] signing key unavailable');
            return res.status(503).json({ success: false, code: err.code, message: 'QR check-in is temporarily unavailable.' });
        }
        return res.status(400).json({ success: false, message: err.message });
    }
};

/**
 * Which business the caller checks guests in for (services/businessActor):
 * the owner's, the employer of ACTIVE staff whose role grants
 * reservations.manage (front desk), or the business an admin looks in on.
 * Returns { businessProfileId, transit }, or null for anyone else (refused
 * before anything is checked in). The check-in authority compares the
 * reservation's or booking's business with businessProfileId. It used to be
 * given the owner's user id and compare owners, so front-desk staff of one
 * of an owner's businesses checked in guests of the owner's other
 * businesses.
 *
 * transit: the caller may also see the passenger's transit bookings in an
 * AZM-ID search (the owner, or staff with a transit manifest right);
 * front-desk staff with only reservations.manage or
 * hotel.front_desk.manage see the reservations.
 */
const _checkInActor = async (prisma, req, { passengerLookup = false } = {}) => {
    const { resolveBusinessActor, hasPermission } = require('../services/businessActor');
    const desk = ['reservations.manage', 'hotel.front_desk.manage'];
    const anyOf = passengerLookup ? [...desk, 'transit.manifests.manage'] : desk;
    const actor = await resolveBusinessActor(prisma, req, { anyOf });
    if (!actor) return null;
    if (!hasPermission(actor.permissions, desk)) {
        if (!passengerLookup || !hasPermission(actor.permissions, ['transit.manifests.manage'])) return null;
        return { businessProfileId: actor.businessProfileId, transit: true, transitOnly: true };
    }
    return {
        businessProfileId: actor.businessProfileId,
        transit: hasPermission(actor.permissions, ['transit.manifests.view', 'transit.manifests.manage']),
    };
};
const _notCheckingIn = (res) => res.status(403).json({
    success: false,
    code: 'NOT_PERMITTED',
    message: 'Only the business, or its front-desk staff, can check guests in.',
});
const _notBoarding = (res) => res.status(403).json({
    success: false,
    code: 'NOT_PERMITTED',
    message: 'Only the business, or its staff with the right, can board passengers.',
});
exports._checkInActor = _checkInActor;
exports._notCheckingIn = _notCheckingIn;

// POST /api/marketplace/business/checkin — business scans QR or searches by AZM-ID
exports.businessCheckIn = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const qrSvc = require('../services/qrCheckInService');
        const { token, azamanId, reservationId } = req.body;
        if (!token && !azamanId && !reservationId) {
            return res.status(400).json({ success: false, message: 'Provide token, azamanId, or reservationId.' });
        }
        // A manifest manager can look up a booked passenger but cannot
        // check in a guest or query the general customer directory.
        const actor = await _checkInActor(prisma, req, {
            passengerLookup: Boolean(azamanId && !token && !reservationId),
        });
        if (!actor) return _notCheckingIn(res);
        if (actor.transitOnly) {
            const boarding = require('../services/transitBoardingService');
            const result = await boarding.searchManifestByAzamanId(prisma, {
                businessProfileId: actor.businessProfileId, azamanId,
            });
            if (!result) return res.status(404).json({ success: false, message: 'No matching passenger at this business.' });
            return res.status(200).json({ success: true, ...result });
        }

        if (token) {
            // QR scan path.
            const result = await qrSvc.verifyAndCheckIn(prisma, {
                token, businessProfileId: actor.businessProfileId,
            });
            return res.status(200).json(result);
        } else if (azamanId) {
            // Manual AZM-ID search path: reservations, and the passenger's
            // transit bookings with what staff need for an ID check.
            const boarding = require('../services/transitBoardingService');
            const found = await qrSvc.searchByAzamanId(prisma, {
                azamanId: boarding.normalizeAzamanId(azamanId), businessProfileId: actor.businessProfileId,
            });
            const result = actor.transit
                ? await boarding.enrichAzamanIdSearch(prisma, { businessProfileId: actor.businessProfileId, result: found })
                : found;
            return res.status(200).json({ success: true, ...result });
        } else {
            // By reservation id. A stay paid in the app checks in only by
            // the guest's QR.
            const { isPaidReservation, qrCheckInRequiredError } = require('../services/stayPaymentService');
            if (await isPaidReservation(prisma, reservationId)) {
                const e = qrCheckInRequiredError();
                return res.status(e.httpStatus).json({ success: false, code: e.code, message: e.message });
            }
            // Direct compatibility path delegates to the exact same atomic
            // authority as QR and /api/reservations/:id/checkin.
            const { checkInReservation } = require('../services/reservationLifecycleService');
            const reservation = await checkInReservation(prisma, {
                reservationId,
                businessProfileId: actor.businessProfileId,
            });
            return res.status(200).json({ success: true, reservation });
        }
    } catch (err) {
        // 503 signing key, 409 booking-state refusals, 500 our faults, else 400.
        const { status, body } = require('../utils/checkInErrors').checkInErrorResponse(err, logger, 'businessCheckIn');
        return res.status(status).json(body);
    }
};

// ── TRANSIT TRIPS + SEAT BOOKING ─────────────────────────────────────────────

const { operatorSelect, tripBranding } = require('../services/transitSearchService');
const { testingTag } = require('../services/testingBusiness');
const transitTripInclude = {
    vehicle: { select: { id: true, type: true, make: true, model: true, imageUrl: true, color: true, driverName: true, driverPhotoUrl: true } },
    businessProfile: { select: operatorSelect },
    _count: { select: { bookings: true } },
};

function publicTransitTrip(trip) {
    const fares = require('../services/transitFares');
    const cedi = fares.ghsOrNull(trip.fareGhs);
    const { operator, vehicle } = tripBranding(trip);
    // Older clients read businessProfile. Never serialize the settings used to build the livery.
    const businessProfile = operator && { id: operator.id, businessName: operator.name, logoUrl: operator.logoUrl, ...testingTag(operator) };
    return {
        ...trip, metadata: undefined, businessProfile, operator,
        vehicle: vehicle && {
            ...vehicle, id: trip.vehicle.id, driverName: trip.vehicle.driverName, driverPhotoUrl: trip.vehicle.driverPhotoUrl,
        },
        fareGhs: cedi ? cedi.toFixed(2) : null, fare: fares.fareSummary(trip),
    };
}

// GET /api/marketplace/transit/trips — list trips for a business
exports.listTransitTrips = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { businessProfileId, status } = req.query;
        const where = {};
        if (businessProfileId) where.businessProfileId = businessProfileId;
        if (status) where.status = status;
        else where.status = { notIn: ['CANCELLED', 'COMPLETED'] };

        const trips = await prisma.transitTrip.findMany({
            where,
            orderBy: { departureAt: 'asc' },
            take: 50,
            include: transitTripInclude,
        });
        return res.status(200).json({ success: true, trips: trips.map(publicTransitTrip) });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/marketplace/transit/trips/:id — one trip, for the seat screen and
// the receipt (the app used to download every trip to find one). Public
// fields only; the cedi fare as an exact 2-decimal string.
exports.getTransitTrip = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const trip = await prisma.transitTrip.findUnique({
            where: { id: String(req.params.id) },
            include: transitTripInclude,
        });
        if (!trip) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Trip not found.' });
        return res.status(200).json({ success: true, trip: publicTransitTrip(trip) });
    } catch (err) {
        logger.error({ err }, '[getTransitTrip]');
        return res.status(500).json({ success: false, message: 'Could not load the trip.' });
    }
};

// ── Ride search (R1) ─────────────────────────────────────────────────────────
// GET /api/marketplace/transit/search?from=&to=&date=YYYY-MM-DD[&businessProfileId=]
// GET /api/marketplace/transit/search/days?from=&to=&start=&days=14[&businessProfileId=]
// (businessProfileId: one operator's departures, for its own page in the app)
// GET /api/marketplace/transit/places?q=
const _searchError = (res, err) => {
    if (err && err.httpStatus && err.code) {
        return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err }, '[transitSearch]');
    return res.status(500).json({ success: false, message: 'Could not search departures.' });
};
exports.searchTransitDepartures = async (req, res) => {
    try {
        const svc = require('../services/transitSearchService');
        const out = await svc.search(req.app.get('prisma'), { from: req.query.from, to: req.query.to, date: req.query.date, businessProfileId: req.query.businessProfileId || null });
        return res.status(200).json({ success: true, ...out });
    } catch (err) { return _searchError(res, err); }
};
exports.transitSearchDays = async (req, res) => {
    try {
        const svc = require('../services/transitSearchService');
        const out = await svc.days(req.app.get('prisma'), { from: req.query.from, to: req.query.to, start: req.query.start, days: req.query.days, businessProfileId: req.query.businessProfileId || null });
        return res.status(200).json({ success: true, ...out });
    } catch (err) { return _searchError(res, err); }
};
exports.transitPlaces = async (req, res) => {
    try {
        const svc = require('../services/transitSearchService');
        const out = await svc.places(req.app.get('prisma'), { q: req.query.q });
        return res.status(200).json({ success: true, ...out });
    } catch (err) { return _searchError(res, err); }
};

// ── Seat holds while paying (R2) ─────────────────────────────────────────────
// POST /api/marketplace/transit/trips/:id/holds { seatIds } → { hold }
// DELETE /api/marketplace/transit/holds/:holdId
exports.holdTripSeats = async (req, res) => {
    try {
        const holds = require('../services/transitSeatHoldService');
        const hold = await holds.holdSeats(req.app.get('prisma'), {
            tripId: req.params.id, customerId: req.user.id, seatIds: req.body && req.body.seatIds,
        });
        return res.status(201).json({ success: true, hold });
    } catch (err) {
        if (err && err.httpStatus && err.code) {
            return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message, ...(err.seats ? { seats: err.seats } : {}) });
        }
        logger.error({ err }, '[holdTripSeats]');
        return res.status(500).json({ success: false, message: 'Could not hold the seats.' });
    }
};
exports.releaseTripSeatHold = async (req, res) => {
    try {
        const holds = require('../services/transitSeatHoldService');
        const out = await holds.releaseHold(req.app.get('prisma'), { holdId: req.params.holdId, customerId: req.user.id });
        return res.status(200).json({ success: true, ...out });
    } catch (err) {
        return res.status(err.httpStatus || 500).json({ success: false, code: err.code, message: err.message });
    }
};

// GET /api/marketplace/transit/trips/:id/seats — seat availability for a trip
exports.getTripSeats = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const transitSvc = require('../services/transitBookingService');
        const result = await transitSvc.getTripSeatAvailability(prisma, { tripId: req.params.id, viewerId: req.user ? req.user.id : null });
        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// POST /api/marketplace/transit/trips/:id/book — book seats on a trip
exports.bookTripSeats = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const transitSvc = require('../services/transitBookingService');
        const { seatIds, passengerNames, customerNote, payWith, expectedTotalUsdc, expectedTotalGhs, holdId } = req.body;

        const result = await transitSvc.bookSeats(prisma, {
            tripId: req.params.id,
            customerId: req.user.id,
            seatIds,
            passengerNames,
            customerNote,
            payWith: payWith || null,
            expectedTotalUsdc: expectedTotalUsdc ?? null,
            expectedTotalGhs: expectedTotalGhs ?? null,
            holdId: holdId || null,
            businessProfileId: req.body.businessProfileId,
            // §r42 wired claim (2026-10-01): present only when the caller sent
            // an Idempotency-Key (idempotency authority mounted on the route).
            // The service commits this exact row to COMMITTED INSIDE the
            // booking $transaction — booking and identity commit atomically,
            // closing the crash-after-commit window; a rolled-back transaction
            // leaves no replayable phantom identity.
            financialOperation: res.locals?.financialOperation || null,
        });
        res.status(201).json(result);
        // Reserved, not paid: the operator is told (best effort, never throws).
        if (!result.payment) {
            await require('../services/transitReservationService').tellOperatorReserved(prisma, {
                bookingId: result.booking.id,
                notify: req.app.get('notificationService') || null,
                io: req.app.get('socketio') || null,
            });
        }
        return undefined;
    } catch (err) {
        // Domain refusals (thrown before or inside the booking transaction,
        // which then rolled back) are 4xx with their code, so the RELEASE
        // policy frees the key for a corrected retry. A short balance is 402
        // so the app can offer a top-up. bookSeats swallows its post-commit
        // work, so a committed booking never reaches this branch.
        const status = (err.code === 'INSUFFICIENT_BALANCE' || err.code === 'GHS_INSUFFICIENT_BALANCE') ? 402
            : (err.code === 'NATIVE_GHS_PURCHASE_DISABLED' ? 503 : (err.httpStatus || 400));
        return res.status(status).json({
            success: false,
            // Our own codes reach the app; Prisma's (P2002 …) stay internal.
            ...(typeof err.code === 'string' && !/^P\d{4}$/.test(err.code) ? { code: err.code } : {}),
            message: err.message,
            ...(err.kycLimit ? err.kycLimit : {}),
        });
    }
};

// GET /api/marketplace/transit/trips/:id/quote?seats=1A,1B — read-only quote
// for wallet pay: fare, booking fee, total, the payer's available balance.
exports.quoteTripSeats = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const transitSvc = require('../services/transitBookingService');
        const seatIds = String(req.query.seats || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        const result = await transitSvc.quoteSeats(prisma, {
            tripId: req.params.id,
            customerId: req.user.id,
            seatIds,
        });
        return res.status(200).json(result);
    } catch (err) {
        return res.status(err.httpStatus || 400).json({ success: false, code: err.code, message: err.message });
    }
};

// POST /api/marketplace/transit/bookings/:id/checkin — transit check-in
// The owner, or staff with transit.manifests.manage (as for boarding), for
// the business they act for; the booking must be that business's own.
exports.transitCheckIn = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: ['transit.manifests.manage'] });
        if (!actor) return _notBoarding(res);
        const qrSvc = require('../services/qrCheckInService');
        const result = await qrSvc.transitCheckIn(prisma, {
            bookingId: req.params.id,
            businessProfileId: actor.businessProfileId,
        });
        return res.status(200).json(result);
    } catch (err) {
        return res.status(err.httpStatus || 400).json({ success: false, code: err.code, message: err.message });
    }
};

// DELETE /api/marketplace/transit/bookings/:id — cancel transit booking
exports.cancelTransitBooking = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const transitSvc = require('../services/transitBookingService');
        let owed = null;
        const result = await transitSvc.cancelTransitBooking(prisma, {
            bookingId: req.params.id,
            cancelledBy: req.user.id,
            onOwed: (told) => { owed = told; },
        });
        if (owed) await require('../services/outsidePayments').announce(req.app, owed).catch((err) => logger.warn({ err }, '[transit] refund notice failed'));
        const paidDirectly = result.givenUp ? await require('../services/transitReservationService').tellOperatorGivenUp(req.app, result) : null;
        // Azaman holds none of what was paid directly: the two settle it.
        return res.status(200).json({ ...result, paidDirectly });
    } catch (err) {
        if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        logger.error({ err: err.message, bookingId: req.params.id }, '[transit] cancelling a booking failed');
        return res.status(500).json({ success: false, message: 'Your seat was not given up. Try again.' });
    }
};

// ── REVIEW → STORY ───────────────────────────────────────────────────────────

// POST /api/marketplace/reviews/:id/share-story — promote review to story
exports.promoteReviewToStory = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const reviewSvc = require('../services/reviewStoryService');
        const result = await reviewSvc.promoteReviewToStory(prisma, {
            reviewId: req.params.id,
            userId: req.user.id,
        });
        return res.status(201).json(result);
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// GET /api/marketplace/business/:id/stories — business stories (viral loop)
exports.getBusinessStories = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const prisma = req.app.get('prisma');
    try {
        const reviewSvc = require('../services/reviewStoryService');
        const stories = await reviewSvc.getBusinessStories(prisma, { businessProfileId: req.params.id, viewerId: req.user.id });
        return res.status(200).json({ success: true, stories });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// ── NO-SHOW PENALTY SETTING (business portal) ────────────────────────────────

// PATCH /api/marketplace/business/penalty-policy — set no-show penalty for a reservation or transit booking
exports.setPenaltyPolicy = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { reservationId, transitBookingId, noShowPenaltyPct, noShowPenaltyUsdc } = req.body;

        if (!reservationId && !transitBookingId) {
            return res.status(400).json({ success: false, message: 'reservationId or transitBookingId is required.' });
        }
        if (noShowPenaltyPct == null && noShowPenaltyUsdc == null) {
            return res.status(400).json({ success: false, message: 'noShowPenaltyPct or noShowPenaltyUsdc is required.' });
        }

        // Enforce platform cap
        const { MAX_PENALTY_PCT } = require('../services/bookingEscrowService');
        if (noShowPenaltyPct != null && Number(noShowPenaltyPct) > MAX_PENALTY_PCT) {
            return res.status(400).json({ success: false, message: `Penalty cannot exceed ${MAX_PENALTY_PCT * 100}% of the deposit.` });
        }

        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['settings.manage']);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        if (reservationId) {
            const r = await prisma.reservation.findUnique({ where: { id: reservationId } });
            if (!r || r.businessProfileId !== profile.id)
                return res.status(403).json({ success: false, message: 'Not your reservation.' });
            // A stay already paid in the app keeps the terms it was paid under.
            const { isPaidReservation } = require('../services/stayPaymentService');
            if (await isPaidReservation(prisma, reservationId)) {
                return res.status(409).json({
                    success: false,
                    code: 'PENALTY_LOCKED',
                    message: 'This stay is already paid; its no-show terms cannot change.',
                });
            }

            const updated = await prisma.reservation.update({
                where: { id: reservationId },
                data: { noShowPenaltyPct: noShowPenaltyPct || null, noShowPenaltyUsdc: noShowPenaltyUsdc || null }
            });
            return res.status(200).json({ success: true, reservation: updated });
        } else {
            const b = await prisma.transitBooking.findUnique({ where: { id: transitBookingId } });
            if (!b || b.businessProfileId !== profile.id)
                return res.status(403).json({ success: false, message: 'Not your booking.' });

            // A paid booking's no-show terms are fixed when it is paid. Setting
            // a penalty afterwards would let the operator collect the fare by
            // marking a no-show, without the passenger's QR boarding.
            const { isPaidTransitBooking } = require('../services/qrCheckInService');
            if (await isPaidTransitBooking(prisma, b)) {
                return res.status(409).json({
                    success: false,
                    code: 'PENALTY_LOCKED',
                    message: 'A paid booking\'s no-show terms cannot be changed.',
                });
            }
            // The flat penalty is capped like the percentage.
            if (noShowPenaltyUsdc != null
                && (Number(noShowPenaltyUsdc) < 0 || Number(noShowPenaltyUsdc) > MAX_PENALTY_PCT * Number(b.amountUsdc))) {
                return res.status(400).json({
                    success: false,
                    message: `Penalty cannot exceed ${MAX_PENALTY_PCT * 100}% of the fare.`,
                });
            }

            const updated = await prisma.transitBooking.update({
                where: { id: transitBookingId },
                data: { noShowPenaltyPct: noShowPenaltyPct || null, noShowPenaltyUsdc: noShowPenaltyUsdc || null }
            });
            return res.status(200).json({ success: true, transitBooking: updated });
        }
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/marketplace/transit/parcels and /:id — parcels the signed-in person
// sent or is to receive (services/businessOS/cargoService).
const parcelAnswer = (read) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        return res.json({ success: true, ...await read(req.app.get('prisma'), req) });
    } catch (err) {
        if (err.statusCode && err.code) return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
        return res.status(500).json({ success: false, message: 'Could not open your parcels. Try again.' });
    }
};
const parcelRequests = require('../services/businessOS/parcelRequests');
exports.requestParcel = parcelAnswer(async (db, req) => ({ request: await parcelRequests.create(db, req.user.id, req.body || {}, req.app) }));
exports.parcelRequests = parcelAnswer((db, req) => parcelRequests.mine(db, req.user.id, req.query.cursor));
exports.parcelRequest = parcelAnswer(async (db, req) => ({ request: await parcelRequests.myRequest(db, req.user.id, req.params.id) }));
exports.cancelParcelRequest = parcelAnswer(async (db, req) => ({ request: await parcelRequests.cancel(db, req.user.id, req.params.id, req.app) }));
exports.myParcels = parcelAnswer((db, req) => require('../services/businessOS/cargoService').myParcels(db, {
    userId: req.user.id, cursor: req.query.cursor,
}));
exports.myParcel = parcelAnswer(async (db, req) => ({ parcel: await require('../services/businessOS/cargoService').myParcel(db, { userId: req.user.id, parcelId: req.params.id }) }));

// ── TRANSIT TRIP MANAGEMENT (business portal) ────────────────────────────────

// POST /api/marketplace/business/trips — create a scheduled trip
exports.createTransitTrip = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.trips.manage']);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const { vehicleId, routeName, origin, destination, departureAt, arrivalAt, fareUsdc, fareGhs, tierFaresGhs } = req.body;
        // Cedi first: a new trip is priced in cedis (fareGhs). A USDC-only
        // fare (fareUsdc) is still accepted from older portal builds.
        if (!vehicleId || !routeName || !origin || !destination || !departureAt || (fareGhs == null && !fareUsdc)) {
            return res.status(400).json({ success: false, message: 'Missing required fields.' });
        }
        const fares = require('../services/transitFares');
        let cediFare = null;
        let cediTiers = null;
        try {
            cediFare = fareGhs != null ? fares.parseFareGhs(fareGhs) : null;
            cediTiers = tierFaresGhs != null ? fares.parseTierFaresGhs(tierFaresGhs) : null;
        } catch (e) {
            return res.status(400).json({ success: false, code: e.code, message: e.message });
        }
        const departure = new Date(departureAt);
        if (Number.isNaN(departure.getTime())) {
            return res.status(400).json({ success: false, code: 'DEPARTURE_INVALID', message: 'departureAt is not a valid date.' });
        }
        if (departure.getTime() < Date.now() - DEPARTURE_EDIT_SKEW_MS) {
            return res.status(400).json({ success: false, code: 'DEPARTURE_IN_PAST', message: 'A trip cannot leave in the past.' });
        }

        const arrival = arrivalAt ? new Date(arrivalAt) : null;
        if (arrival && Number.isNaN(arrival.getTime())) {
            return res.status(400).json({ success: false, code: 'ARRIVAL_INVALID', message: 'arrivalAt is not a valid date.' });
        }
        // Seats from the seat map, and no vehicle that is off the road or
        // already on another trip then (services/businessOS/rideTripService).
        let trip;
        try {
            trip = await require('../services/businessOS/rideTripService').createTrip(prisma, {
                businessProfileId: profile.id, vehicleId,
                data: {
                    routeName, origin, destination,
                    departureAt: departure,
                    arrivalAt: arrival,
                    fareUsdc: fareUsdc ? parseFloat(fareUsdc) : 0,
                    fareGhs: cediFare,
                    ...(cediTiers && Object.keys(cediTiers).length ? { metadata: { tierFaresGhs: cediTiers } } : {}),
                },
            });
        } catch (e) {
            if (e.code === 'VEHICLE_NOT_FOUND') return res.status(403).json({ success: false, message: 'Vehicle not found for this business.' });
            if (e.code && e.httpStatus) return res.status(e.httpStatus).json({ success: false, code: e.code, message: e.message, ...(e.detail || {}) });
            throw e;
        }
        return res.status(201).json({ success: true, trip });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/marketplace/business/trips — list the CALLING business's own trips
// (distinct from listTransitTrips above, which is the customer-facing browse
// endpoint and requires an explicit businessProfileId query param — this one
// scopes automatically to the authenticated business owner).
exports.listMyTransitTrips = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.trips.view', 'transit.trips.manage']);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        // Upcoming trips first: SCHEDULED or BOARDING and departing from now
        // on, soonest first; then every other trip, most recent departure
        // first. The list was every trip by departure, oldest first, cut at
        // 100: once a business had run 100 trips, its upcoming ones never
        // appeared. ?status= narrows both parts; ?limit= (1-100, default
        // 100) and ?cursor= (nextCursor of the previous page) page through.
        //
        // The upcoming/past boundary ("now") is fixed by the first page and
        // carried in the cursor, so every page splits the trips at the same
        // instant. It was taken afresh on each page: a trip that departed
        // between two page loads was listed as upcoming on one page and
        // again as past on a later one. (A cursor without it, from before,
        // pages from the time of the request.)
        const status = req.query.status ? String(req.query.status) : null;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 100);
        let cursor = null;
        if (req.query.cursor) {
            try {
                cursor = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
            } catch (_) { cursor = null; }
            if (!cursor || !['upcoming', 'past'].includes(cursor.part) || !cursor.id || Number.isNaN(Date.parse(cursor.at))
                || (cursor.now !== undefined && Number.isNaN(Date.parse(cursor.now)))) {
                return res.status(400).json({ success: false, message: 'Invalid cursor.' });
            }
        }
        const now = cursor && cursor.now !== undefined ? new Date(cursor.now) : new Date();
        const UPCOMING = ['SCHEDULED', 'BOARDING', 'DELAYED'];
        const include = {
            vehicle: { select: { id: true, type: true, make: true, model: true, imageUrl: true, licensePlate: true, capacity: true, driverName: true, driverPhotoUrl: true } },
            _count: { select: { bookings: true, seats: true } }
        };
        const after = (dir) => (cursor ? [{ OR: [
            { departureAt: { [dir]: new Date(cursor.at) } },
            { departureAt: new Date(cursor.at), id: { [dir]: cursor.id } },
        ] }] : []);

        const found = [];
        const upcomingStatuses = status ? (UPCOMING.includes(status) ? [status] : []) : UPCOMING;
        if (upcomingStatuses.length && (!cursor || cursor.part === 'upcoming')) {
            const rows = await prisma.transitTrip.findMany({
                where: { AND: [
                    { businessProfileId: profile.id, status: { in: upcomingStatuses }, departureAt: { gte: now } },
                    ...after('gt'),
                ] },
                orderBy: [{ departureAt: 'asc' }, { id: 'asc' }],
                take: limit + 1,
                include,
            });
            rows.forEach((trip) => found.push({ part: 'upcoming', trip }));
        }
        if (found.length <= limit) {
            const rows = await prisma.transitTrip.findMany({
                where: { AND: [
                    { businessProfileId: profile.id, ...(status ? { status } : {}) },
                    { NOT: { AND: [{ status: { in: UPCOMING } }, { departureAt: { gte: now } }] } },
                    ...(cursor && cursor.part === 'past' ? after('lt') : []),
                ] },
                orderBy: [{ departureAt: 'desc' }, { id: 'desc' }],
                take: limit + 1 - found.length,
                include,
            });
            rows.forEach((trip) => found.push({ part: 'past', trip }));
        }

        const page = found.slice(0, limit);
        const hasMore = found.length > limit;
        const last = page[page.length - 1];
        const nextCursor = hasMore && last
            ? Buffer.from(JSON.stringify({
                part: last.part,
                at: new Date(last.trip.departureAt).toISOString(),
                id: last.trip.id,
                now: now.toISOString(),
            }), 'utf8').toString('base64url')
            : null;
        return res.status(200).json({ success: true, trips: page.map((p) => p.trip), hasMore, nextCursor });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// PATCH /api/marketplace/business/trips/:id — update a trip's schedule/fare/status.
// vehicleId is intentionally immutable after creation (the seat map + any
// existing bookings are keyed off the original vehicle's layout).
// A departure edit may be up to this far in the past (clock skew, a form
// opened a minute before departure), never more.
const DEPARTURE_EDIT_SKEW_MS = 5 * 60 * 1000;

// Passengers and staff watching a trip (room transit_trip_<id>,
// src/sockets/liveChannels.js) see its status and times change live.
const emitTripUpdated = (trip) => {
    if (!trip?.id) return;
    require('../src/sockets/liveChannels').emitTrip(trip.id, {
        tripId: trip.id, status: trip.status, departureAt: trip.departureAt, arrivalAt: trip.arrivalAt || null,
    });
};

exports.updateTransitTrip = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { id } = req.params;
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.trips.manage']);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const trip = await prisma.transitTrip.findUnique({ where: { id } });
        if (!trip) return res.status(404).json({ success: false, message: 'Trip not found.' });
        if (trip.businessProfileId !== profile.id)
            return res.status(403).json({ success: false, message: 'This trip does not belong to your business.' });

        const { routeName, origin, destination, departureAt, arrivalAt, fareUsdc, fareGhs, tierFaresGhs, status } = req.body;
        // Cancelling a trip refunds its paid bookings: route it through the
        // canonical cancellation (never a bare status write, which stranded
        // every funded escrow on a CANCELLED trip).
        const normalizedStatus = status !== undefined ? String(status).trim().toUpperCase() : undefined;
        const cancelling = normalizedStatus === 'CANCELLED';
        const data = {};
        if (routeName !== undefined) data.routeName = routeName;
        if (origin !== undefined) data.origin = origin;
        if (destination !== undefined) data.destination = destination;
        if (departureAt !== undefined) data.departureAt = new Date(departureAt);
        if (arrivalAt !== undefined) data.arrivalAt = arrivalAt ? new Date(arrivalAt) : null;
        if (fareUsdc !== undefined) data.fareUsdc = parseFloat(fareUsdc);
        // Cedi fares: a fare change applies to seats booked from now on; a
        // booked seat keeps the price it was charged.
        let tierFares;
        if (fareGhs !== undefined || tierFaresGhs !== undefined) {
            const fares = require('../services/transitFares');
            try {
                if (fareGhs !== undefined) data.fareGhs = fares.parseFareGhs(fareGhs);
                if (tierFaresGhs !== undefined) tierFares = fares.parseTierFaresGhs(tierFaresGhs) || {};
            } catch (e) {
                return res.status(400).json({ success: false, code: e.code, message: e.message });
            }
        }
        // Boarding, a delay, departure and arrival go through the crew taps
        // (services/transitTripStatusService): they follow the trip's order
        // and every passenger is told. Any other status is not set by hand.
        let statusTap = null;
        if (normalizedStatus !== undefined && !cancelling && normalizedStatus !== trip.status) {
            const { EVENTS } = require('../services/transitTripStatusService');
            if (!EVENTS.includes(normalizedStatus)) {
                return res.status(400).json({
                    success: false,
                    code: 'STATUS_INVALID',
                    message: `A trip's status is changed by cancelling it or by ${EVENTS.join(', ').toLowerCase()}.`,
                });
            }
            statusTap = { status: normalizedStatus, reason: req.body.reason, minutes: req.body.minutes, eventId: req.body.eventId };
            // The portal's older "Mark delayed" sends only a new arrival: the
            // delay is how much later that is than the arrival on the
            // timetable, and the tap moves the arrival itself.
            if (normalizedStatus === 'DELAYED' && statusTap.minutes == null && data.arrivalAt && trip.arrivalAt) {
                const late = Math.round((data.arrivalAt.getTime() - new Date(trip.arrivalAt).getTime()) / 60000);
                if (!(late > 0)) {
                    return res.status(400).json({ success: false, code: 'DELAY_MINUTES_INVALID', message: 'The new arrival must be later than the one on the timetable.' });
                }
                statusTap.minutes = late;
                if (!statusTap.reason) statusTap.reason = 'Running late';
                delete data.arrivalAt;
            }
        }

        for (const [key, code] of [['departureAt', 'DEPARTURE_INVALID'], ['arrivalAt', 'ARRIVAL_INVALID']]) {
            if (data[key] && Number.isNaN(data[key].getTime())) {
                return res.status(400).json({ success: false, code, message: `${key} is not a valid date.` });
            }
        }

        // A changed departure moves boarding windows, no-show sweeps and
        // payout holds. The trip, its bookings and its crew change together
        // (services/businessOS/rideTripService.changeTrip).
        const rideTrips = require('../services/businessOS/rideTripService');
        let updated = trip;
        let moved = null;
        if (Object.keys(data).length > 0 || tierFares !== undefined) {
            try {
                ({ trip: updated, moved } = await rideTrips.changeTrip(prisma, { businessProfileId: profile.id, tripId: id, data, tierFaresGhs: tierFares }));
            } catch (e) {
                if (e.code && e.httpStatus) return res.status(e.httpStatus).json({ success: false, code: e.code, message: e.message, ...(e.detail || {}) });
                throw e;
            }
        }
        // Every passenger and the crew hear the old and the new time, once. A
        // delay or a cancellation in the same request says it in its own notice.
        if (moved && !cancelling && !(statusTap && statusTap.status === 'DELAYED')) {
            moved = await rideTrips.tellMoved(req.app, { trip: updated, moved, actorUserId: userId });
        }
        if (statusTap) {
            const { applyTripStatus, tellPassengers } = require('../services/transitTripStatusService');
            let applied;
            try {
                applied = await applyTripStatus(prisma, { tripId: id, businessProfileId: profile.id, body: statusTap, actorUserId: userId });
            } catch (e) {
                if (e && e.code && e.httpStatus) {
                    return res.status(e.httpStatus).json({ success: false, code: e.code, message: e.message, trip: updated });
                }
                throw e;
            }
            updated = applied.trip;
            try {
                await tellPassengers(prisma, applied, { notify: req.app.get('notificationService') });
            } catch (_) { /* best effort: the change has committed */ }
        }
        if (cancelling) {
            const { cancelTripWithRefunds } = require('../services/transitTripCancellationService');
            const result = await cancelTripWithRefunds(prisma, { tripId: id, businessProfileId: profile.id, actorUserId: userId, app: req.app });
            updated = await prisma.transitTrip.findUnique({ where: { id } });
            if (!result.cancelled || result.summary.failed > 0) {
                return res.status(409).json({
                    success: false,
                    code: 'TRIP_CANCELLATION_INCOMPLETE',
                    message: 'Some bookings could not be refunded yet. Retry is safe: unresolved bookings are reprocessed.',
                    trip: updated,
                    summary: result.summary,
                });
            }
            emitTripUpdated(updated);
            const { counterCash, counterBuyersTold, parcels } = result;
            return res.status(200).json({ success: true, trip: updated, summary: result.summary, counterCash, counterBuyersTold, parcels });
        }
        emitTripUpdated(updated);
        return res.status(200).json({ success: true, trip: updated, moved });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// DELETE /api/marketplace/business/trips/:id — remove a trip that has no bookings.
// Trips with existing bookings must be cancelled (status=CANCELLED) instead of
// deleted, so paying customers' bookings/escrow are never silently destroyed.
exports.deleteTransitTrip = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { id } = req.params;
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.trips.manage']);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const trip = await prisma.transitTrip.findUnique({
            where: { id },
            include: { _count: { select: { seats: true } } }
        });
        if (!trip) return res.status(404).json({ success: false, message: 'Trip not found.' });
        if (trip.businessProfileId !== profile.id)
            return res.status(403).json({ success: false, message: 'This trip does not belong to your business.' });
        if (trip._count.seats > 0) {
            return res.status(400).json({ success: false, message: 'This trip has existing bookings — cancel it instead of deleting.' });
        }

        // Deleting the trip would delete its parcels with it.
        if (await prisma.cargoParcel.count({ where: { transitTripId: id } }) > 0) {
            return res.status(409).json({ success: false, code: 'TRIP_HAS_PARCELS', message: 'There are parcels on this trip. Move them to another trip, or cancel this one instead.' });
        }

        await prisma.transitTrip.delete({ where: { id } });
        return res.status(200).json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// POST /api/marketplace/business/seat-map — create or update a vehicle's seat map
exports.setSeatMap = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.fleet.manage']);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const { vehicleId, layout, rows, cols, expectedUpdatedAt } = req.body;
        if (!vehicleId || !layout || !rows || !cols) {
            return res.status(400).json({ success: false, message: 'vehicleId, layout, rows, cols are required.' });
        }

        const vehicle = await prisma.transitVehicle.findUnique({ where: { id: vehicleId } });
        if (!vehicle || vehicle.businessProfileId !== profile.id)
            return res.status(403).json({ success: false, message: 'Vehicle not found for this business.' });

        // Same save as PUT /api/marketplace-seat-map/:tripId.
        const { saveVehicleSeatMap } = require('../services/transitSeatLayout');
        const { seatMap } = await saveVehicleSeatMap(prisma, { vehicleId, layout, rows, cols, expectedUpdatedAt });
        return res.status(200).json({ success: true, seatMap });
    } catch (err) {
        if (err && ['SEAT_MAP_INVALID', 'SEAT_MAP_BOOKED_SEATS', 'SEAT_MAP_CHANGED'].includes(err.code)) {
            return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message, ...(err.detail || {}) });
        }
        return res.status(500).json({ success: false, message: err.message });
    }
};


// ── generateTransitCheckInQR ──────────────────────────────────────────────
exports.generateTransitCheckInQR = async (req, res) => {
    const prisma = req.prisma || req.app.get('prisma');
    try {
        const { bookingId } = req.params;
        const { generateTransitCheckInToken } = require('../services/qrCheckInService');
        const result = await generateTransitCheckInToken(prisma, {
            bookingId, customerId: req.user.id
        });
        res.json({ success: true, ...result });
    } catch (err) {
        if (err && err.code && String(err.code).startsWith('QR_SIGNING_KEY')) {
            logger.error({ code: err.code }, '[generateTransitCheckInQR] signing key unavailable');
            return res.status(503).json({ success: false, code: err.code, message: 'QR check-in is temporarily unavailable.' });
        }
        logger.error({ err: err }, '[generateTransitCheckInQR]');
        res.status(400).json({ success: false, message: err.message });
    }
};

// ── transitBoarding ────────────────────────────────────────────────────────
// verifyTransitTokenAndBoard did not exist on the service, so this handler
// threw a TypeError on every scan. It now verifies the signed token.
exports.transitBoarding = async (req, res) => {
    const prisma = req.prisma || req.app.get('prisma');
    try {
        const token = req.body.token || req.body.code;
        // The owner, or staff with transit.manifests.manage (drivers,
        // conductors), board for the business they act for, and only its
        // own bookings (compared by business, not by owner).
        const { resolveBusinessActor } = require('../services/businessActor');
        const boardingActor = await resolveBusinessActor(prisma, req, { anyOf: ['transit.manifests.manage'] });
        if (!boardingActor) return _notBoarding(res);
        const { verifyTransitTokenAndBoard } = require('../services/qrCheckInService');
        // scannedAt: a pass scanned offline and sent later is judged at the
        // time it was scanned (qrCheckInService scanTimeOf bounds it).
        const result = await verifyTransitTokenAndBoard(prisma, {
            token, businessProfileId: boardingActor.businessProfileId, scannedAt: req.body.scannedAt,
        });
        res.json(result);
    } catch (err) {
        if (err && err.code && String(err.code).startsWith('QR_SIGNING_KEY')) {
            logger.error({ code: err.code }, '[transitBoarding] signing key unavailable');
            return res.status(503).json({ success: false, code: err.code, message: 'QR check-in is temporarily unavailable.' });
        }
        logger.error({ err: err }, '[transitBoarding]');
        res.status(400).json({ success: false, code: err.code, message: err.message });
    }
};

// ── getCustomerTrustScore ──────────────────────────────────────────────────
exports.getCustomerTrustScore = async (req, res) => {
    try {
        const { azamanId } = req.params;
        const prisma = req.prisma || req.app.get('prisma');
        const customer = await prisma.user.findFirst({
            where: { azamanId },
            select: { id: true }
        });
        if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
        // Who may see it: the customer, an admin, or a business the customer
        // has dealt with (a reservation, a trip, an order). Anyone else reads
        // it as not found, so an AZM-ID cannot be probed. (Any signed-in user
        // could read any customer's score.)
        const isSelf = customer.id === req.user.id;
        const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
        if (!isSelf && !isAdmin) {
            const { resolveBusinessActor } = require('../services/businessActor');
            const actor = await resolveBusinessActor(prisma, req);
            const where = actor ? { businessProfileId: actor.businessProfileId, customerId: customer.id } : null;
            const dealt = where ? (await Promise.all([
                prisma.reservation.count({ where }),
                prisma.transitBooking.count({ where }),
                prisma.businessOrder.count({ where }),
            ])).some((n) => n > 0) : false;
            if (!dealt) return res.status(404).json({ success: false, message: 'Customer not found.' });
        }

        const { getTrustScore } = require('../services/customerTrustScoreService');
        const score = await getTrustScore(prisma, customer.id);
        res.json({ success: true, ...score });
    } catch (err) {
        logger.error({ err: err }, '[getCustomerTrustScore]');
        res.status(500).json({ success: false, message: err.message });
    }
};
