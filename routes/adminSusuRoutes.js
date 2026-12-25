// routes/adminSusuRoutes.js
// =============================================================================
// /api/admin/susu — Admin Portal Susu monitoring + operator actions
// (Phase 5 / Workstream E). Every route names the right it needs: a member's
// full ID number and a frozen Susu's money are not for every administrator.
//
//   GET  /api/admin/susu                  → list all Susus (paginated)
//   GET  /api/admin/susu/members/:userId  → member detail (idNumber decrypted)
//                                            + strike/default history
//   GET  /api/admin/susu/:id              → single Susu drill-down
//   POST /api/admin/susu/:id/resolve      → RESUME | REFUND_AND_CLOSE a
//                                            FROZEN_DISPUTE Susu
// =============================================================================

const logger = require('../src/config/logger');
const express = require('express');
const ctrl = require('../controllers/susu/adminSusuMonitorController');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');

const router = express.Router();
router.use(protect);
router.use(adminOnly);

router.get('/', requireEffectivePermission('susu.health', 'susu.oversee'), ctrl.listSusus);
// Static segment before the :id catch-all so it isn't shadowed.
router.get('/members/:userId', requireEffectivePermission('susu.oversee', 'users.kyc_approve'), ctrl.getMemberDetail);
router.get('/:id', requireEffectivePermission('susu.health', 'susu.oversee'), ctrl.getSusuDetail);
router.post('/:id/resolve', requireEffectivePermission('susu.oversee'), ctrl.resolveSusu);

module.exports = router;
