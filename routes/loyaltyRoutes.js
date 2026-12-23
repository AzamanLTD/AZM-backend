// routes/loyaltyRoutes.js
const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/loyaltyController');
const { requireLoyaltyStaff, PROGRAM_RIGHTS, STAMP_RIGHTS } = require('../middleware/loyaltyBusinessAccess');

// ── Business side ───────────────────────────────────────────────────────────────
// Changing a business's programmes, or stamping one of its cards, needs the
// owner of the business in the URL, or its ACTIVE staff holding the right
// (an admin looking in on that business is answered as everywhere else).
// Listing stays open to any signed-in user (customers browse a store's
// programmes); inactive programmes are shown only to the same staff.
router.post   ('/business/:businessId/programs',             protect, requireLoyaltyStaff(PROGRAM_RIGHTS), ctrl.createProgram);
router.get    ('/business/:businessId/programs',             protect, ctrl.listPrograms);
router.patch  ('/business/:businessId/programs/:programId',  protect, requireLoyaltyStaff(PROGRAM_RIGHTS), ctrl.updateProgram);
router.delete ('/business/:businessId/programs/:programId',  protect, requireLoyaltyStaff(PROGRAM_RIGHTS), ctrl.deleteProgram);
router.post   ('/business/:businessId/programs/:programId/stamp', protect, requireLoyaltyStaff(STAMP_RIGHTS), ctrl.addStamp);

// ── Customer side ───────────────────────────────────────────────────────────────
// Always the caller's own card: the user comes from the session, never the request.
router.get    ('/me/cards',                    protect, ctrl.getMyCards);
router.get    ('/me/programs/:programId/card', protect, ctrl.getMyCard);
router.post   ('/me/programs/:programId/redeem', protect, ctrl.redeemReward);

module.exports = router;
