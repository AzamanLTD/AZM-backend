// routes/blockRoutes.js — mounted at /api/blocks
const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/blockController');

const router = express.Router();

// `protect`, not `protectActive`: a restricted account may still protect itself.
router.get('/', protect, ctrl.list);
router.post('/', protect, ctrl.block);
router.delete('/:userId', protect, ctrl.unblock);

module.exports = router;
