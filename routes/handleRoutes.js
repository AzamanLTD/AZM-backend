'use strict';
// Mounted at /api/handles (src/routes/index.js) behind the handle limiter.
const express = require('express');
const router = express.Router();
const handleController = require('../controllers/handleController');
const { handleCheckLimiter, handleHoldLimiter } = require('../middleware/rateLimitMiddleware');

router.get('/check', handleCheckLimiter, handleController.checkHandle);
router.post('/hold', handleHoldLimiter, handleController.holdHandle);

module.exports = router;
