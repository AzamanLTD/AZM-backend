// routes/storeRewardsRoutes.js
// =============================================================================
// Store rewards (phase A). Mounted at /api/store-rewards.
//
//   Business side   /business/:businessId/...   the caller must act for THAT
//                   business (owner, ACTIVE staff holding the right, or an admin
//                   looking in), through the same check the loyalty routes use.
//   Customer side   /me/...                      always the caller's own data. GET
//                   /me/grants/:grantId/quote?orderId= prices a voucher against
//                   the caller's own unpaid cedi order (a quote: it reserves and
//                   writes nothing). POST /me/grants/:grantId/apply {orderId}
//                   with an Idempotency-Key applies it: the server reserves the
//                   voucher and takes the discount off the order total before
//                   payment; DELETE the same path lets it go while unpaid. The
//                   order being paid uses it up; the till can also use it up.
//   Admin side      /admin/...                   an admin with platform.settings.
//
// Rights reuse the existing keys (the delegation model has no rewards key
// yet): setting the program up is promotions work; redeeming at the till is
// open to whoever takes orders, as stamping a loyalty card is.
// =============================================================================
const express = require('express');
const router = express.Router();
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
const { requireLoyaltyStaff } = require('../middleware/loyaltyBusinessAccess');
const ctrl = require('../controllers/storeRewardsController');

const MANAGE_RIGHTS = ['marketing.promotions.manage'];
const VIEW_RIGHTS = ['marketing.view', 'marketing.promotions.manage'];
const REDEEM_RIGHTS = ['marketing.promotions.manage', 'orders.manage'];

// ── Business side ───────────────────────────────────────────────────────────
router.get   ('/business/:businessId/program',                   protect, requireLoyaltyStaff(VIEW_RIGHTS),   ctrl.getProgram);
router.put   ('/business/:businessId/program',                   protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.saveProgram);
router.post  ('/business/:businessId/rewards',                   protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.createReward);
router.patch ('/business/:businessId/rewards/:rewardId',         protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.updateReward);
router.delete('/business/:businessId/rewards/:rewardId',         protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.archiveReward);
router.post  ('/business/:businessId/rules',                     protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.createRule);
router.patch ('/business/:businessId/rules/:ruleId',             protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.updateRule);
router.delete('/business/:businessId/rules/:ruleId',             protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.archiveRule);
router.post  ('/business/:businessId/redeem',                    protect, requireLoyaltyStaff(REDEEM_RIGHTS), ctrl.redeem);
router.get   ('/business/:businessId/grants',                    protect, requireLoyaltyStaff(VIEW_RIGHTS),   ctrl.listBusinessGrants);
router.post  ('/business/:businessId/grants/:grantId/revoke',    protect, requireLoyaltyStaff(MANAGE_RIGHTS), ctrl.revokeBusinessGrant);
router.get   ('/business/:businessId/customers',                 protect, requireLoyaltyStaff(VIEW_RIGHTS),   ctrl.listCustomers);
router.get   ('/business/:businessId/orders/:orderId/reward',    protect, requireLoyaltyStaff(REDEEM_RIGHTS), ctrl.businessOrderReward);

// ── Customer side ───────────────────────────────────────────────────────────
router.get   ('/me/stores',                       protect, ctrl.myStores);
router.get   ('/me/stores/:businessId/progress',  protect, ctrl.myProgress);
router.get   ('/me/stores/:businessId/draw',      protect, ctrl.myDraw);
router.get   ('/me/grants',                       protect, ctrl.myGrants);
router.post  ('/me/grants/:grantId/code',         protect, ctrl.myGrantCode);
router.get   ('/me/grants/:grantId/quote',        protect, ctrl.myGrantQuote);
router.post  ('/me/grants/:grantId/apply',        protect, ctrl.myGrantApply);
router.delete('/me/grants/:grantId/apply',        protect, ctrl.myGrantRelease);
router.get   ('/me/preferences',                  protect, ctrl.getPreferences);
router.put   ('/me/preferences',                  protect, ctrl.savePreferences);

// ── Admin side ──────────────────────────────────────────────────────────────
router.get   ('/admin/limits',                    protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminGetLimits);
router.put   ('/admin/limits',                    protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminUpdateLimits);
router.get   ('/admin/draws',                     protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminListDraws);
router.post  ('/admin/draws',                     protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminRunDraw);
router.post  ('/admin/grants/:grantId/revoke',    protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminRevokeGrant);

module.exports = router;
