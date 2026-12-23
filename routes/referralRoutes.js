'use strict';
// Mounted at /api/referrals (src/routes/index.js).
const express = require('express');
const router = express.Router();
const referralController = require('../controllers/referralController');
const authMiddleware = require('../middleware/authMiddleware.js');
const { referralAttemptLimiter } = require('../middleware/rateLimitMiddleware');

router.post('/apply', authMiddleware.protect, referralAttemptLimiter, referralController.applyCode);

module.exports = router;
