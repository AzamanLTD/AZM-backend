// routes/contentReportRoutes.js — mounted at /api/reports
const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/contentReportController');

const router = express.Router();

// `protect`, not `protectActive`: a restricted account may still report.
router.post('/', protect, ctrl.create);

module.exports = router;
