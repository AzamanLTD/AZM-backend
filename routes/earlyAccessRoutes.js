// routes/earlyAccessRoutes.js
// =============================================================================
// Early-access sign-up. Mounted at /api/early-access (src/routes/index.js); the
// public launch-edition read is routes/configRoutes.js, at /api/config.
//
//   POST /                          signed in or not; an anonymous caller gives
//                                   an email or a phone. Asking twice is the
//                                   same as asking once.
//   GET  /mine                      the features the signed-in user joined
//   DELETE /:feature                leave a list
//   GET  /admin/summary             counts per feature (platform.settings)
//   GET|PUT /admin/launch-edition   the launch-edition setting (platform.settings)
// =============================================================================
const express = require('express');
const router = express.Router();
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { optionalAuth } = require('../middleware/optionalAuth');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
const { earlyAccessLimiter } = require('../middleware/rateLimitMiddleware');
const ctrl = require('../controllers/earlyAccessController');

router.get   ('/admin/summary',         protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminSummary);
router.get   ('/admin/launch-edition',  protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminGetLaunchEdition);
router.put   ('/admin/launch-edition',  protect, adminOnly, requireEffectivePermission('platform.settings'), ctrl.adminUpdateLaunchEdition);

router.get   ('/mine',                  protect, ctrl.mine);
router.post  ('/',                      earlyAccessLimiter, optionalAuth, ctrl.join);
router.delete('/:feature',              protect, ctrl.leave);

module.exports = router;
