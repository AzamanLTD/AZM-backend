// routes/marketplaceRoutes.js
// =============================================================================
// AZAMAN — MARKETPLACE OVERHAUL ROUTES (2026-07-02)
// New endpoints for QR check-in, transit trips/seat booking, review→story,
// no-show penalty policy, and transit trip/seat-map management.
// =============================================================================

const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { seatHoldLimiter } = require('../middleware/rateLimitMiddleware');
const ctrl = require('../controllers/marketplaceController');
const hotelCtrl = require('../controllers/hotelMarketplaceController');
const { require2FA } = require('../middleware/require2FA');
const { checkBan } = require('../middleware/banGuardMiddleware');
const { requireKyc } = require('../middleware/requireKyc');
const kycTargets = require('../middleware/kycLimitTargets');

// Wallet pay at booking (payWith: 'WALLET') moves money, so it also needs an
// active (unbanned) account and the KYC 'pay' gate — the same gates as escrow
// funding. They run BEFORE require2FA so a refused request never spends the
// passenger's one-time code. A plain reservation (no payWith) is unchanged.
const whenPayingWithWallet = (mw) => (req, res, next) =>
    (req.body && req.body.payWith === 'WALLET' ? mw(req, res, next) : next());
// A paid booking must be reconcilable after a lost response, so wallet pay
// requires an Idempotency-Key (a plain reservation keeps the legacy opt-out).
// A reservation without payment moves no money, so it asks for no second
// factor (people who joined with Google or Apple have no password). A banned
// or closed account may not reserve. An older app build still sends the
// password or code it asked for: dropped here, never stored or fingerprinted.
const whenReserving = (mw) => (req, res, next) =>
    (req.body && req.body.payWith === 'WALLET' ? next() : mw(req, res, next));
const dropSecondFactor = (req, res, next) => {
    if (req.body) { delete req.body.password; delete req.body.totpToken; }
    next();
};
const requireIdempotencyKey = (req, res, next) => {
    // Exactly the header the idempotency middleware claims on: an
    // X-Idempotency-Key alone would pass a looser check and run unclaimed.
    const key = req.get('idempotency-key');
    if (key) return next();
    return res.status(400).json({
        success: false,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Paying requires an Idempotency-Key header.',
    });
};
const walletPayGates = [
    whenPayingWithWallet(checkBan),
    whenPayingWithWallet(requireKyc('pay', { limit: { kind: 'pay', resolve: kycTargets.cediPaymentTarget } })),
    whenPayingWithWallet(requireIdempotencyKey),
];
const { idempotency } = require('../middleware/idempotency');

// ── QR Check-in ──────────────────────────────────────────────────────────────
router.get('/reservations/:id/checkin-qr', protect, ctrl.generateCheckInQR);
router.post('/business/checkin', protect, ctrl.businessCheckIn);

// The business's own trip list must be registered before /business/:bizId,
// which takes any single segment: GET /business/trips was answered as
// bizId "trips" (404 "Business not found.") and never reached its handler.
router.get('/business/trips', protect, ctrl.listMyTransitTrips);

// ── Public category business detail ──────────────────────────────────────────
// Backwards-compatible marketplace contract consumed by the Flutter vertical
// experiences. Hotel detail includes the authoritative HotelRoom inventory.
router.get('/business/:bizId', hotelCtrl.getBusinessDetail);
// A stay paid from the wallet (payWith WALLET) passes the same gates as a
// paid transit booking, the second factor and the wired idempotency claim;
// a plain stay request is unchanged.
router.post('/business/:bizId/reservations', protect, ...walletPayGates, whenPayingWithWallet(require2FA()),
    whenPayingWithWallet(idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true, required: false })),
    hotelCtrl.createHotelReservation);
// Read-only: each room's exact total and availability for dates + guests.
router.get('/business/:bizId/stay-quote', hotelCtrl.getStayQuote);

// ── Transit Trips + Seat Booking ─────────────────────────────────────────────
router.get('/transit/trips', protect, ctrl.listTransitTrips);
// Ride search: departures between two places on a day, the date strip, the
// towns (R1). Seat holds while paying (R2).
router.get('/transit/search', protect, ctrl.searchTransitDepartures);
router.get('/transit/search/days', protect, ctrl.transitSearchDays);
router.get('/transit/places', protect, ctrl.transitPlaces);
const rideHistory = require('../controllers/rideSearchHistory');
router.get('/transit/recent', protect, rideHistory);
router.post('/transit/recent', protect, rideHistory);
router.delete('/transit/recent', protect, rideHistory);
// Rate-limited per person; fresh holds are also capped per trip
// (services/transitSeatHoldService).
router.post('/transit/trips/:id/holds', protect, seatHoldLimiter, ctrl.holdTripSeats);
router.delete('/transit/holds/:holdId', protect, ctrl.releaseTripSeatHold);
router.get('/transit/trips/:id/seats', protect, ctrl.getTripSeats);
router.get('/transit/trips/:id', protect, ctrl.getTransitTrip);
// §r42 WIRING (transit booking identity, 2026-10-01): the shared financial
// idempotency authority gives ONE logical seat-booking intent ONE durable
// identity per (user, endpoint, key) — claim-before-execute, exact replay of
// the committed booking, 409 on same-key/different-intent, exactly one
// booking under concurrency. Without it, a booking that committed while its
// HTTP response was lost turned the customer's same-seat retry into an
// indistinguishable 400 'Seats already booked' (their own committed seats
// vs another customer's) — the reconciliation gap found in the retail
// checkout deep-dive step 5.
//   - failurePolicy RELEASE + releaseOn4xx: the service commits the claim
//     INSIDE the booking $transaction (wired pattern, like convert), so an
//     IN_PROGRESS claim after the response PROVES the transaction rolled
//     back — the key is never poisoned by a failed attempt.
//   - required: false — evidence-named opt-out: legacy app builds (pre
//     identity wiring) send no key; the DB-level TransitBookingSeat
//     @@unique([tripId, seatId]) already prevents duplicate seat claims
//     structurally, so a keyless request keeps today's behavior (the
//     exposure is reconciliation UX only, not duplicate economics).
// payWith: 'WALLET' books AND pays in the one booking transaction (seats,
// booking escrow, wallet debit, ledger, CONFIRMED) — one second factor for
// the whole action. A refused payment (insufficient balance, KYC) rolls the
// seats back too, and the 4xx releases the key for a corrected retry.
// Without payWith the seats are only reserved: the passenger pays the operator
// directly and the operator confirms (services/transitReservationService).
router.post('/transit/trips/:id/book', protect, whenReserving(checkBan), whenReserving(dropSecondFactor), ...walletPayGates, whenPayingWithWallet(require2FA()), idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true, required: false }), ctrl.bookTripSeats);
// Read-only: what booking these seats with wallet pay would charge.
router.get('/transit/trips/:id/quote', protect, ctrl.quoteTripSeats);
router.post('/transit/bookings/:id/checkin', protect, ctrl.transitCheckIn);
router.delete('/transit/bookings/:id', protect, ctrl.cancelTransitBooking);
// Parcels sent by, or on their way to, the signed-in person.
router.post('/transit/parcel-requests', protect, ctrl.requestParcel);
router.get('/transit/parcel-requests', protect, ctrl.parcelRequests);
router.get('/transit/parcel-requests/:id', protect, ctrl.parcelRequest);
router.delete('/transit/parcel-requests/:id', protect, ctrl.cancelParcelRequest);
router.get('/transit/parcels', protect, ctrl.myParcels);
router.get('/transit/parcels/:id', protect, ctrl.myParcel);

// ── Review → Story ───────────────────────────────────────────────────────────
router.post('/reviews/:id/share-story', protect, ctrl.promoteReviewToStory);
router.get('/business/:id/stories', protect, ctrl.getBusinessStories);

// ── No-show Penalty Policy (business portal) ─────────────────────────────────
router.patch('/business/penalty-policy', protect, ctrl.setPenaltyPolicy);

// ── Transit Trip + Seat Map Management (business portal) ─────────────────────
// (GET /business/trips is registered above, before /business/:bizId.)
router.post('/business/trips', protect, ctrl.createTransitTrip);
router.patch('/business/trips/:id', protect, ctrl.updateTransitTrip);
router.delete('/business/trips/:id', protect, ctrl.deleteTransitTrip);
router.post('/business/seat-map', protect, ctrl.setSeatMap);

module.exports = router;

// ── Transit QR Check-in (NEW) ──────────────────────────────────────────────────
router.get('/transit/bookings/:id/checkin-qr', protect, ctrl.generateTransitCheckInQR);
router.post('/transit/boarding', protect, ctrl.transitBoarding);

// ── Customer Trust Score (NEW) ───────────────────────────────────────────────
router.get('/trust-score/:azamanId', protect, ctrl.getCustomerTrustScore);

// ── MISSING ROUTES (found by route-checker) ─────────────────────────────────
// These checkin endpoints are called by the frontend but had no backend route.

// POST /api/marketplace/checkin/verify — verify a QR token for check-in
router.post('/checkin/verify', protect, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const qrSvc = require('../services/qrCheckInService');
        const { token } = req.body;
        if (!token) return res.status(400).json({ success: false, message: 'Token required' });

        // The owner, or front-desk staff with reservations.manage, act for
        // the business (marketplaceController._checkInActor), and only its
        // own reservations check in (compared by business, not by owner).
        const actor = await ctrl._checkInActor(prisma, req);
        if (!actor) return ctrl._notCheckingIn(res);
        const result = await qrSvc.verifyAndCheckIn(prisma, {
            token, businessProfileId: actor.businessProfileId,
        });
        res.json(result);
    } catch (e) {
        const { status, body } = require('../utils/checkInErrors').checkInErrorResponse(e, logger, 'checkin/verify');
        res.status(status).json(body);
    }
});

// GET /api/marketplace/checkin/search — search customer by AZM ID for check-in
router.get('/checkin/search', protect, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const qrSvc = require('../services/qrCheckInService');
        const { azamanId } = req.query;
        if (!azamanId) return res.status(400).json({ success: false, message: 'azamanId required' });

        const boarding = require('../services/transitBoardingService');
        const actor = await ctrl._checkInActor(prisma, req);
        if (!actor) return ctrl._notCheckingIn(res);
        const found = await qrSvc.searchByAzamanId(prisma, {
            azamanId: boarding.normalizeAzamanId(String(azamanId)), businessProfileId: actor.businessProfileId,
        });
        // Transit bookings and ID details only for the owner or staff with a
        // transit manifest right.
        res.json(actor.transit
            ? await boarding.enrichAzamanIdSearch(prisma, { businessProfileId: actor.businessProfileId, result: found })
            : found);
    } catch (e) {
        const { status, body } = require('../utils/checkInErrors').checkInErrorResponse(e, logger, 'checkin/search');
        res.status(status).json(body);
    }
});

// POST /api/marketplace/checkin/direct — compatibility alias for the canonical
// business check-in path. The controller enforces business ownership and only
// permits the CONFIRMED → CHECKED_IN transition (and releases escrow safely).
router.post('/checkin/direct', protect, ctrl.businessCheckIn);
