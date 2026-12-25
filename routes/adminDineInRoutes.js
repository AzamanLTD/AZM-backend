'use strict';

const express = require('express');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
const { getDineInOverview } = require('../controllers/adminDineInController');

const router = express.Router();

router.use(protect);
router.use(adminOnly);
router.get('/dine-in/overview', requireEffectivePermission('reports.view'), getDineInOverview);

module.exports = router;
