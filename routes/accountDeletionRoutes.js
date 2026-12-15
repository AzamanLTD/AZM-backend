// routes/accountDeletionRoutes.js
// =============================================================================
// Account deletion. Two routers (src/routes/index.js mounts them):
//
//   router       at /api/users/me, the person's own side
//     POST /deletion-request          ask; refuses with a blockers list when money
//                                     or an open order, booking or payout stands
//                                     in the way. Re-auth and 2FA required.
//     GET  /deletion-request          status (?blockers=1 adds the live list)
//     POST /deletion-request/cancel   cancel during the grace period
//     POST /deletion-request/acknowledge-forfeit   agree again after earning more points
//
//   adminRouter  at /api/account-deletions
//     GET  /admin/requests            list (users.view)
//     GET  /admin/requests/:id        one, with live blockers (users.view)
//     GET  /admin/inbound-funds       money held for an erased account (users.view)
//     POST /admin/inbound-funds/:id/resolve   record a manual refund or a dismissal, once (platform.settings, 2FA)
//     GET|PUT /admin/settings         the switch (platform.settings); real erasure needs two admins
// =============================================================================
const express = require('express');
const router = express.Router();
const adminRouter = express.Router();
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
const { requireDeletionReauth } = require('../middleware/requireDeletionReauth');
const { require2FA } = require('../middleware/require2FA');
const { accountDeletionLimiter } = require('../middleware/rateLimitMiddleware');
const ctrl = require('../controllers/accountDeletionController');

router.get ('/deletion-request',        protect, ctrl.status);
router.post('/deletion-request',        protect, accountDeletionLimiter, ctrl.gate, requireDeletionReauth(), ctrl.create);
router.post('/deletion-request/cancel', protect, ctrl.cancel);
// Points or credit earned after the first agreement need a fresh one before the erasure can run.
router.post('/deletion-request/acknowledge-forfeit', protect, ctrl.acknowledgeForfeit);

adminRouter.get('/admin/requests',     protect, adminOnly, requireEffectivePermission('users.view'), ctrl.adminList);
adminRouter.get('/admin/requests/:id', protect, adminOnly, requireEffectivePermission('users.view'), ctrl.adminGet);
adminRouter.get('/admin/settings',     protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminGetSettings);
adminRouter.get('/admin/inbound-funds', protect, adminOnly, requireEffectivePermission('users.view'), ctrl.adminInboundFunds);
// Records that a held amount was refunded by hand or dismissed. It moves no money, but it closes a money record, so it needs the admin's own fresh code.
adminRouter.post('/admin/inbound-funds/:id/resolve', protect, adminOnly, requireEffectivePermission('platform.settings'), require2FA(), ctrl.adminResolveFund);
// The switch decides whether accounts are erased: it needs the admin's own fresh password or code, as the fee and money settings do.
adminRouter.put('/admin/settings',     protect, adminOnly, requireEffectivePermission('platform.settings'), require2FA(), ctrl.adminUpdateSettings);

module.exports = router;
module.exports.adminRouter = adminRouter;
