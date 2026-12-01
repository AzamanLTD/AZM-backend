'use strict';

const express = require('express');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
const { getPlatformStats } = require('../controllers/adminStatsController');

const router = express.Router();

router.use(protect);
router.use(adminOnly);
// This router is mounted ahead of the legacy admin router, so it answers
// GET /api/admin/stats; it checked only the token's ADMIN claim, unlike the
// legacy route it replaces (reports.view). It now needs reports.view too,
// resolved from the admin's authoritative role. The payload is unchanged.
router.get('/stats', requireEffectivePermission('reports.view'), getPlatformStats);

module.exports = router;
