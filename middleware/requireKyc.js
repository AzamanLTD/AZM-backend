// middleware/requireKyc.js
// =============================================================================
// KYC enforcement at the FINANCIAL ACTION BOUNDARY.
//
// P9 of the card-identity program: identity verification is deferred until a
// user actually tries to move money. Until this middleware existed, NOTHING in
// the backend read `User.kycStatus` — GET /api/kyc/status and the Dojah flow
// were reachable and correct, but no financial route consulted the result, so
// an unverified account could withdraw, trade, join a susu and send P2P money
// exactly like a verified one. The screens in the app were, in the precise
// sense, decorative.
//
// WHY THE DB AND NOT THE TOKEN: `protect` sets `req.user` to the decoded JWT
// claims. A verification performed after the token was minted would not appear
// there until the token was refreshed, so a just-verified user would be refused
// and a just-revoked one would still pass. The verdict has to come from the row.
//
// FAIL CLOSED: if the lookup fails we return 503 rather than letting the
// action through, matching `protect`'s live-user lookup.
//
// SCOPE IS CONFIGURATION, NOT CODE: the set of gated actions comes from
// `KYC_GATED_ACTIONS` (comma separated, case-insensitive). The default is
// `withdraw` — the one action that is unambiguously outgoing cash — so
// deploying this does not silently change trading, susu or P2P behaviour.
// Widening the scope to `withdraw,trade,susu,p2p` is an env change that needs
// no redeploy of new code, and is reversible the same way.
//
// Usage:
//   router.post('/fiat', protect, requireKyc('withdraw'), ...);
//
// Placement matters: mount this AFTER `protect` (it needs req.user) and BEFORE
// `require2FA()` and `idempotency()`, so a refused request never consumes an
// idempotency key and never asks the user for a 2FA code it cannot honour.
// =============================================================================

const logger = require('../src/config/logger');
const kycLimit = require('../services/kycLimitService');

// The BASELINE the product requires: identity is not demanded at first login,
// but it IS required the moment a user starts a money-moving action - funding
// included, not only withdrawal. An env override may ADD action names; it can
// never remove one from this set (see gatedActions), so an unset or partial
// KYC_GATED_ACTIONS cannot silently under-enforce the policy.
// 'pay' covers direct customer payments that are neither P2P nor susu:
// escrow funding, business invoice payment and dine-in tab settlement.
const REQUIRED_GATED_ACTIONS = ['withdraw', 'deposit', 'p2p', 'trade', 'susu', 'pay'];
const DEFAULT_GATED_ACTIONS = REQUIRED_GATED_ACTIONS.join(',');

/**
 * The gated action names, parsed per call so a changed env var takes effect
 * without a process restart dance in tests.
 * @returns {Set<string>}
 */
function gatedActions() {
    const raw = process.env.KYC_GATED_ACTIONS;
    const configured = (typeof raw === 'string' && raw.trim().length > 0)
        ? raw.split(',').map((a) => a.trim().toLowerCase()).filter((a) => a.length > 0)
        : [];
    // UNION, never replacement: the required baseline always holds, so an env
    // value can add coverage but cannot weaken what the product requires.
    return new Set([...REQUIRED_GATED_ACTIONS, ...configured]);
}

/**
 * Honest, status-specific copy. The client is expected to route on `code` and
 * `kycStatus`; the message exists so an API consumer that only reads
 * `message` still tells the user the truth.
 */
function refusalFor(kycStatus, action) {
    switch (kycStatus) {
        case 'PENDING':
            return {
                message:
                    'Your identity check is still under review. We will unlock '
                    + `${action} as soon as it clears.`,
                code: 'KYC_PENDING',
                retryable: false,
            };
        case 'REJECTED':
            return {
                message:
                    'Your identity check was rejected. Resubmit your documents '
                    + `in the app to unlock ${action}.`,
                code: 'KYC_REJECTED',
                retryable: false,
            };
        case 'VERIFIED':
            // Unreachable: VERIFIED never reaches refusalFor.
            return { message: 'Identity verified.', code: 'KYC_VERIFIED', retryable: false };
        case 'UNVERIFIED':
        default:
            return {
                message: `Verify your identity to ${action}. It takes a few minutes.`,
                code: 'KYC_REQUIRED',
                retryable: false,
            };
    }
}

/**
 * True when this request carries an Idempotency-Key that already has a claim
 * for the same user and endpoint. The idempotency middleware runs after this
 * gate and never executes a request whose claim exists, so letting it through
 * moves no money. Any read failure answers false (the cap is then checked).
 */
async function claimAlreadyHeld(req) {
    try {
        const key = req.headers && req.headers['idempotency-key'];
        const prisma = req.app && req.app.get('prisma');
        if (!key || !prisma || !prisma.financialOperation || typeof prisma.financialOperation.findUnique !== 'function') return false;
        const { endpointOf } = require('./idempotency');
        const existing = await prisma.financialOperation.findUnique({
            where: { userId_endpoint_key: { userId: req.user.id, endpoint: endpointOf(req), key } },
            select: { id: true },
        });
        return Boolean(existing);
    } catch (err) {
        logger.warn({ err: err && err.message }, '[requireKyc] idempotency peek failed; checking the cap');
        return false;
    }
}

/**
 * @param {string} action - the gated action this route performs, e.g. 'withdraw'
 * @param {object} [opts]
 * @param {object} [opts.limit] - LIMIT-BASED KYC (owner decision, 14 Dec 2026).
 *   Present only on the cedi routes the owner opened to unverified accounts:
 *   an UNVERIFIED or PENDING account is let through while it stays inside the
 *   admin-set caps (services/kycLimitService), instead of being refused.
 *     kind     'pay' | 'deposit'  which running total the request adds to
 *     resolve  async (req, prisma) => { currency, amountGhs } | null
 *              The cedi amount as the SERVER knows it (a stored order or
 *              escrow row; for a deposit, the amount being asked for). null
 *              amountGhs = not known before the transaction, so only "some
 *              room left" is checked here and the transaction checks the
 *              exact figure. A currency other than 'GHS', or null, keeps the
 *              route's hard KYC refusal: USDC is never opened by a cap.
 *   Without opts.limit the route is hard-gated exactly as before.
 */
function requireKyc(action, opts = {}) {
    const limitOpts = opts && opts.limit ? opts.limit : null;
    const actionName = String(action || '').toLowerCase();

    return async function kycGate(req, res, next) {
        if (!gatedActions().has(actionName)) {
            // Not in the configured scope: behave exactly as before.
            return next();
        }

        if (!req.user || !req.user.id) {
            return res.status(401).json({
                success: false,
                message: 'Not authorized: User not authenticated.',
            });
        }

        let liveUser;
        try {
            const prisma = req.app.get('prisma');
            liveUser = await prisma.user.findUnique({
                where: { id: req.user.id },
                select: { kycStatus: true, role: true, isDeleted: true },
            });
        } catch (err) {
            logger.error({ err }, '[requireKyc] identity lookup failed');
            return res.status(503).json({
                success: false,
                message: 'Identity check unavailable. Try again.',
            });
        }

        if (!liveUser || liveUser.isDeleted) {
            return res.status(401).json({
                success: false,
                message: 'Not authorized: User no longer exists.',
                code: 'USER_GONE',
            });
        }

        // Operators must be able to run support and refund paths even when a
        // user's documents are outstanding; admin authority is audited
        // elsewhere, and this middleware is not an authorisation boundary.
        if (liveUser.role === 'ADMIN') {
            return next();
        }

        const status = liveUser.kycStatus || 'UNVERIFIED';
        if (status === 'VERIFIED') {
            return next();
        }

        if (limitOpts && kycLimit.LIMITED_STATUSES.includes(status)) {
            // A retry of a request whose claim is already stored is never
            // executed again (the stored answer is replayed, or it is refused
            // 409), so the cap must not refuse it first: the first call's own
            // spend is already in the used total, and a payment that landed
            // exactly on the cap would otherwise answer "over the limit" to its
            // own retry. (Keep the word that route-order pins search for out of
            // this function: they locate the replay layer by its name.)
            if (await claimAlreadyHeld(req)) return next();
            let target = null;
            try {
                target = await limitOpts.resolve(req, req.app.get('prisma'));
            } catch (err) {
                logger.error({ err }, '[requireKyc] limit target lookup failed');
                return res.status(503).json({
                    success: false,
                    message: 'Identity check unavailable. Try again.',
                });
            }
            if (target && target.currency === 'GHS') {
                try {
                    await kycLimit.checkLimit(req.app.get('prisma'), {
                        userId: req.user.id,
                        kind: limitOpts.kind,
                        amountGhs: target.amountGhs === undefined ? null : target.amountGhs,
                        kycStatus: status,
                    });
                    return next();
                } catch (err) {
                    if (err instanceof kycLimit.KycLimitError) {
                        logger.info(
                            { userId: req.user.id, action: actionName, code: err.code },
                            '[requireKyc] refused: outside the unverified limit',
                        );
                        return res.status(err.httpStatus).json({
                            ...kycLimit.refusalBody(err),
                            requiredFor: actionName,
                        });
                    }
                    logger.error({ err }, '[requireKyc] limit check failed');
                    return res.status(503).json({
                        success: false,
                        message: 'Identity check unavailable. Try again.',
                    });
                }
            }
        }

        const refusal = refusalFor(status, actionName);
        logger.info(
            { userId: req.user.id, action: actionName, kycStatus: status },
            '[requireKyc] refused — identity not verified',
        );
        return res.status(403).json({
            success: false,
            message: refusal.message,
            code: refusal.code,
            kycStatus: status,
            requiredFor: actionName,
            retryable: refusal.retryable,
        });
    };
}

module.exports = { requireKyc, gatedActions, DEFAULT_GATED_ACTIONS, REQUIRED_GATED_ACTIONS };
