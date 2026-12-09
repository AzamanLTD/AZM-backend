// routes/devicePairingRoutes.js
// =============================================================================
// /api/devices: a staff phone paired to a portal session (plan A3).
//   Portal (devices.manage):  POST /pairings, GET /pairings, POST /pairings/:id/end
//   Phone (signed-in staff):  POST /pairings/claim, GET /pairings/me,
//                             POST /pairings/:id/leave, POST /pairings/:id/scan
// No route here moves value: a scan only reaches a portal page, which acts
// under its own user's rights.
// =============================================================================
'use strict';

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const ctrl = require('../controllers/devicePairingController');

const manage = requirePermission('devices.manage');

// The phone's routes come first so "/pairings/me" and "/pairings/claim" never
// read as an id.
router.post('/pairings/claim',     protectActive, ctrl.claim);
router.get('/pairings/me',         protect, ctrl.mine);
router.post('/pairings/:id/leave', protect, ctrl.endMine);
router.post('/pairings/:id/scan',  protectActive, ctrl.scan);

router.post('/pairings',           protect, manage, ctrl.start);
router.get('/pairings',            protect, manage, ctrl.list);
router.post('/pairings/:id/end',   protect, manage, ctrl.endByBusiness);

module.exports = router;
