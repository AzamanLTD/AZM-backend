// routes/escrowRoutes.js
// =============================================================================
// AZAMAN — SMART ESCROW ROUTES (2026-06-14)
// Mounted at /api/escrow. Financial actions use protectActive (ban guard);
// pure reads/term edits use protect.
// =============================================================================

const { requireActionStepUp, whenStepUpEnforced, exclusiveSecondFactor } = require('../middleware/requireActionStepUp');
const logger = require('../src/config/logger');
const { requireKyc } = require('../middleware/requireKyc');
const kycTargets = require('../middleware/kycLimitTargets');
const router = require('express').Router();
const ctrl = require('../controllers/escrowController');
const { protect } = require('../middleware/authMiddleware');
const { idempotency } = require('../middleware/idempotency');
const { require2FA } = require('../middleware/require2FA');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { validate } = require('../middleware/validate');
const { fundEscrowSchema, raiseDisputeSchema } = require('../services/validation/financialSchemas');

router.get('/ticket/:ticketId', protect, ctrl.getEscrowForTicket);
router.get('/dispute/:disputeId', protect, ctrl.getDispute);
// §r42.1 wired: the claim commits INSIDE the funding $transaction, so an
// IN_PROGRESS claim after a 4xx is durable proof of rollback — the key is
// safely releasable (releaseOn4xx). 5xx stays RETAIN (default): a post-
// commit failure must never re-arm a funded escrow.
// §WP-H G — idempotency BEFORE the action-bound gate (a committed retry
// replays without a new grant), the grant spent INSIDE the economic
// transaction by the controller, and require2FA / the grant exclusive.
// The grant names the escrow's own money: 'GHS' for a cedi escrow, 'USDC' for
// every other (unchanged). Read before the gate by escrowCurrencyForStepUp; a
// failed or missing read keeps 'USDC' — the label only binds the grant, and
// the service re-reads the escrow and refuses anything it should not fund.
const escrowCurrencyForStepUp = async (req, _res, next) => {
    try {
        const escrowId = req.body && req.body.escrowId;
        const prisma = req.app && typeof req.app.get === 'function' ? req.app.get('prisma') : null;
        if (escrowId && typeof escrowId === 'string' && prisma && prisma.smartEscrow) {
            const row = await prisma.smartEscrow.findUnique({ where: { id: escrowId }, select: { currency: true } });
            if (row && row.currency === 'GHS') req.escrowCurrency = 'GHS';
        }
    } catch (err) {
        logger.warn({ err: err && err.message }, '[escrowRoutes] escrow currency read for the step-up label failed; labelled USDC');
    }
    next();
};
const escrowFundStepUp = whenStepUpEnforced(requireActionStepUp({
    actionType: 'ESCROW_FUND',
    routeScope: 'POST /api/escrow/fund',
    currency: (req) => req.escrowCurrency || 'USDC',
    amount: () => null, // the amount is the escrow row's, bound through the resource
    resource: (req) => (req.body && req.body.escrowId) || null,
}));
// Satisfaction can release the principal to the payee, so it now carries a
// second factor in both enforcement modes (it previously had none).
const escrowSatisfyStepUp = whenStepUpEnforced(requireActionStepUp({
    actionType: 'ESCROW_RELEASE',
    routeScope: 'POST /api/escrow/satisfy',
    currency: () => 'USDC',
    amount: () => null,
    resource: (req) => (req.body && req.body.escrowId) || null,
}));
router.post('/fund', protectActive, requireKyc('pay', { limit: { kind: 'pay', resolve: kycTargets.escrowFundTarget } }), exclusiveSecondFactor(require2FA), idempotency({ releaseOn4xx: true }), escrowCurrencyForStepUp, escrowFundStepUp, validate(fundEscrowSchema), ctrl.fundEscrow);
router.post('/satisfy', protectActive, exclusiveSecondFactor(require2FA), idempotency(), escrowSatisfyStepUp, ctrl.markSatisfied);
router.post('/dispute', protectActive, idempotency(), validate(raiseDisputeSchema), ctrl.raiseDispute);
router.post('/update-terms', protect, ctrl.updateTerms);
router.post('/cancel', protectActive, idempotency(), ctrl.cancelEscrow);

module.exports = router;
