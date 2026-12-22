const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');

// The legacy protocol has no backing store. Refuse it before parsing files.
router.post('/chunk', protect, (_req, res) => res.status(410).json({
    success: false, code: 'CHUNK_UPLOAD_UNAVAILABLE', message: 'Use the signed-in media upload.'
}));

module.exports = router;
