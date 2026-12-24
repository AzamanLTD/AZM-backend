// routes/supportRoutes.js — mounted at /api/support
const express = require('express');
const { protectWith } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/supportController');

const router = express.Router();

// A suspended person may still write to Azaman, about the suspension or
// anything else. Every route here reaches their own conversations only.
router.use(protectWith({ allowSuspended: true }));

router.get('/', ctrl.list);
router.post('/', ctrl.open);
router.get('/:id', ctrl.read);
router.post('/:id/messages', ctrl.write);

module.exports = router;
