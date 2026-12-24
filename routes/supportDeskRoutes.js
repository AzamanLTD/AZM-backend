// routes/supportDeskRoutes.js — mounted at /api/support-desk
//
// The only routes a support person's sign-in reaches (services/support/access).
// Choosing support people and their shifts is for admins: routes/adminRoutes.js.
const express = require('express');
const { protectWith } = require('../middleware/authMiddleware');
const { SUPPORT_SCOPE, deskOnly } = require('../services/support/access');
const ctrl = require('../controllers/supportDeskController');

const router = express.Router();
router.use(protectWith({ allowScope: SUPPORT_SCOPE }), deskOnly);

router.get('/me', ctrl.me);
router.put('/me/on', ctrl.setOn);
router.get('/people', ctrl.people);
router.get('/conversations', ctrl.list);
router.get('/conversations/:id', ctrl.read);
router.post('/conversations/:id/replies', ctrl.answer);
router.post('/conversations/:id/notes', ctrl.note);
router.post('/conversations/:id/hand-over', ctrl.handOver);
router.patch('/conversations/:id/status', ctrl.changeStatus);

module.exports = router;
