// routes/adminWarRoomRoutes.js
// =============================================================================
// /api/admin/war-room/alerts (adminOnly)
// =============================================================================

const logger = require('../src/config/logger');
const express = require('express');
const ctrl = require('../controllers/susu/adminWarRoomController');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');

const router = express.Router();

router.get('/alerts', protect, adminOnly, requireEffectivePermission('susu.health', 'susu.oversee'), ctrl.listAlerts);
router.post('/alerts/:id/acknowledge', protect, adminOnly, requireEffectivePermission('susu.oversee'), ctrl.acknowledgeAlert);

module.exports = router;
