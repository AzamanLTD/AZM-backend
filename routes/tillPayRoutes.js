// routes/tillPayRoutes.js
// =============================================================================
// Azaman pay by QR at the till — the customer's side. Mounted at /api/till-pay
// (src/routes/index.js). The till shows `azaman-till:v1:<token>`; the app reads
// the sale with the token and pays it from the customer's cedi wallet
// (services/businessOS/tillQrSaleService).
//
// Paying carries the same protections as funding a cedi store escrow
// (routes/escrowRoutes.js POST /fund), which is the money path it uses:
// protectActive, KYC (pay), and the second factor — require2FA (totpToken or
// password in the body) while step-up is not enforced, or the action-bound
// grant (header x-step-up-grant, actionType TILL_PAY) spent inside the payment
// transaction when it is. Never both.
//
// Paying twice is impossible without an Idempotency-Key: the sale is claimed
// WAITING -> PAID inside the payment transaction, so a retry after a commit is
// refused with TILL_SALE_ALREADY_PAID (paidByYou: true) and charges nothing.
// =============================================================================
'use strict';

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requireKyc } = require('../middleware/requireKyc');
const { require2FA } = require('../middleware/require2FA');
const {
    requireActionStepUp, whenStepUpEnforced, exclusiveSecondFactor,
    requireConsumedStepUp, isStepUpRejection, respondStepUpRejected,
} = require('../middleware/requireActionStepUp');
const { TillQrSaleService, applyTillQrErrorResponse } = require('../services/businessOS/tillQrSaleService');

const prismaOf = (req) => req.app.get('prisma');

const tillPayStepUp = whenStepUpEnforced(requireActionStepUp({
    actionType: 'TILL_PAY',
    routeScope: 'POST /api/till-pay/:token/pay',
    currency: () => 'GHS',
    amount: () => null, // the amount is the sale's, bound through the path
    resource: () => null,
}));

router.use(protect, protectActive);

// GET /api/till-pay/:token — the sale the customer scanned:
//   { success, sale: { storeName, storeId, orderRef, lines, amountGhs, taxGhs,
//     feeGhs, payGhs, status, expiresAt } }
// 404 TILL_SALE_NOT_FOUND; 410 TILL_SALE_EXPIRED.
router.get('/:token', async (req, res) => {
    try {
        res.json({ success: true, ...(await new TillQrSaleService(prismaOf(req)).readForCustomer({ token: req.params.token })) });
    } catch (err) {
        applyTillQrErrorResponse(res, err);
    }
});

// POST /api/till-pay/:token/pay { totpToken? | password? } — pay from the cedi
// wallet, in one transaction: second factor, claim, stock, order, escrow
// funded, the store's books. { success, sale: { status: 'PAID', ... }, order: { id, orderRef, escrowId } }
router.post('/:token/pay', requireKyc('pay'), exclusiveSecondFactor(require2FA), tillPayStepUp, async (req, res) => {
    try {
        const result = await new TillQrSaleService(prismaOf(req)).pay({
            token: req.params.token,
            payerId: req.user.id,
            authorize: (tx) => requireConsumedStepUp(tx, req),
        });
        res.json({ success: true, ...result });
    } catch (err) {
        if (isStepUpRejection(err)) return respondStepUpRejected(res, err);
        return applyTillQrErrorResponse(res, err);
    }
});

module.exports = router;
