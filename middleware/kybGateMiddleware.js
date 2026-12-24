// middleware/kybGateMiddleware.js
// =============================================================================
// AZAMAN — KYB GATE MIDDLEWARE (2026-07-03)
// Blocks marketplace activity for unverified businesses.
// A business with kybStatus !== 'VERIFIED' cannot:
//   - Post ads
//   - Receive bookings/reservations
//   - Create dine-in tabs
//   - Post showcase media
//
// This is a HARD 403 block, not a cosmetic badge.
// =============================================================================

const logger = require('../src/config/logger');
const { resolveBusinessContext } = require('./requirePermission');
const { requestedBusinessIdOf } = require('../services/businessSelection');
const { isClearedToTrade } = require('../services/testingBusiness');

const kybGate = async (req, res, next) => {
    try {
        // Skip if no authenticated user (let auth middleware handle that)
        if (!req.user || !req.user.id) return next();

        // Reuse the request-scoped Prisma client when available so the gate
        // participates in the same DB lifecycle as the rest of the request.
        const prisma = req.app.get('prisma');
        if (!prisma) {
            logger.error('[kybGate] Prisma client unavailable. Failing closed.');
            return res.status(503).json({
                success: false,
                message: 'Business verification is temporarily unavailable. Please try again.',
                code: 'KYB_GATE_UNAVAILABLE',
            });
        }

        // The business the caller acts for, resolved by the one resolver
        // requirePermission and services/businessActor use (so it is the
        // business the handler then acts for): an admin looking in
        // (req.adminBusinessScope) acts for the business looked at, an owner
        // for their own, staff for their employer (ACTIVE employment). The
        // check below is about that business, whoever the caller is. Before,
        // only the caller's own business or employment was checked; an admin
        // has neither, so the gate let them through to act for an unverified
        // or suspended business.
        const context = await resolveBusinessContext(prisma, req.user, {
            adminScoped: Boolean(req.adminBusinessScope),
            adminScopedBusinessId: (req.adminBusinessScope && req.adminBusinessScope.businessProfileId) || null,
            requestedBusinessId: req.adminBusinessScope ? null : requestedBusinessIdOf(req),
        });
        const business = context && context.businessProfileId
            ? await prisma.businessProfile.findFirst({
                where: { id: context.businessProfileId },
                select: { id: true, kybStatus: true, isSuspended: true, isTesting: true },
            })
            : null;

        // Not acting for any business — skip (the handler decides)
        if (!business) return next();

        // If suspended, block everything
        if (business.isSuspended) {
            return res.status(403).json({
                success: false,
                message: 'Your business is suspended. Contact support.',
                code: 'BUSINESS_SUSPENDED',
            });
        }

        // If KYB not verified, block marketplace activity. Azaman's own testing
        // businesses are never verified and work without it.
        if (!isClearedToTrade(business)) {
            return res.status(403).json({
                success: false,
                message: 'KYB verification required before posting on the marketplace.',
                code: 'KYB_REQUIRED',
                kybStatus: business.kybStatus,
            });
        }

        // Attach business profile to request for downstream use
        req.businessProfile = business;
        next();
    } catch (err) {
        logger.error({ err }, '[kybGate] Business verification lookup failed; failing closed.');
        return res.status(503).json({
            success: false,
            message: 'Business verification is temporarily unavailable. Please try again.',
            code: 'KYB_GATE_UNAVAILABLE',
        });
    }
};

module.exports = { kybGate };
