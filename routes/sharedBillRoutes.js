// routes/sharedBillRoutes.js
// =============================================================================
// Shared bills and "pay for me" — mounted at /api/shared-bills
// (src/routes/index.js). Every route refuses with SHARED_BILLS_DISABLED while
// GlobalSettings.sharedBillsEnabled is off.
//
// The three routes that move money (paying my part of a bill, paying the
// rest of it, and a friend paying a part sent to them) carry the same protections as paying a tab:
// KYC (pay), a second factor, and the Idempotency-Key authority. Its claim is
// committed inside the payment transaction (services/sharedBillService
// payShare), so a refusal provably wrote nothing and releases the key.
// The financial rate limiter covers those two routes only
// (SHARED_BILL_MONEY_ROUTES); the bill screen's reads do not use it up.
//
// Splitting: nobody has to. Each person's part is what they ordered unless
// someone at the table says who had a line (PUT .../lines/:itemId) or the
// host splits the whole bill evenly or into set amounts (PUT .../split).
// =============================================================================
'use strict';

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { requireKyc } = require('../middleware/requireKyc');
const kycTargets = require('../middleware/kycLimitTargets');
const { require2FA } = require('../middleware/require2FA');
const { idempotency } = require('../middleware/idempotency');
const ctrl = require('../controllers/sharedBillController');

// The claim is released on a refusal (nothing was written) and on a 5xx
// (the transaction rolled back with it); evidence in
// src/idempotency/releaseEvidence.js.
const payGates = [protect, requireKyc('pay', { limit: { kind: 'pay', resolve: kycTargets.cediPaymentTarget } }), require2FA()];

// A restaurant table's bill (subject DINE_IN_TAB).
router.get('/dine-in/:tabId', protect, ctrl.getDineInBill);
router.put('/dine-in/:tabId/split', protect, ctrl.setDineInSplit);
router.put('/dine-in/:tabId/lines/:itemId', protect, ctrl.setLineSplit);
router.post('/dine-in/:tabId/pay', ...payGates, idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true }), ctrl.payMyShare);
router.post('/dine-in/:tabId/pay-rest', ...payGates, idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true }), ctrl.payRest);
router.post('/dine-in/:tabId/ask-friend', protect, ctrl.askFriend);
router.delete('/dine-in/:tabId/guests/:userId', protect, ctrl.removeGuest);

// "Pay for me" cards in chat, whatever the bill.
router.get('/requests/:requestId', protect, ctrl.getRequest);
router.post('/requests/:requestId/pay', ...payGates, idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true }), ctrl.payRequest);
router.post('/requests/:requestId/decline', protect, ctrl.declineRequest);
router.post('/requests/:requestId/cancel', protect, ctrl.cancelRequest);

// Receipts: the payer, the person paid for, and the bill's owner.
router.get('/payments/:paymentId/receipt', protect, ctrl.getReceipt);

module.exports = router;
