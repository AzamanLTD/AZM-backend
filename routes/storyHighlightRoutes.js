// routes/storyHighlightRoutes.js
// Routes for story highlights, close friends, and story analytics

const express = require('express');
const router = express.Router();
require('../middleware/wholeNumberParams').wholeNumberParams(router, 'id', 'itemId', 'friendId', 'storyId', 'userId');
const { protect } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/storyHighlightController');

// Highlights keep a story's pictures for good, and Azaman no longer offers them
// (owner, 26 Dec 2026). Nothing new can be kept; what a person kept before can
// still be read and removed. STORY_HIGHLIGHTS=on opens them again.
const highlightsOpen = (_req, res, next) => (process.env.STORY_HIGHLIGHTS === 'on' ? next() : res.status(410).json({
  success: false, code: 'HIGHLIGHTS_CLOSED', message: 'Highlights are no longer offered. A story ends after its time.',
}));

// ── Highlights ───────────────────────────────────────────────────────────────────
router.post   ('/highlights',           protect, highlightsOpen, ctrl.createHighlight);
router.get    ('/highlights',           protect, ctrl.listHighlights);
router.get    ('/highlights/:id',       protect, ctrl.getHighlight);
router.delete ('/highlights/:id',       protect, ctrl.deleteHighlight);
router.post   ('/highlights/:id/items',  protect, highlightsOpen, ctrl.addItem);
router.delete ('/highlights/:id/items/:itemId', protect, ctrl.removeItem);

// ── Close Friends ───────────────────────────────────────────────────────────────
router.get    ('/close-friends',                 protect, ctrl.listCloseFriends);
router.post   ('/close-friends',                 protect, ctrl.addCloseFriend);
router.delete ('/close-friends/:friendId',        protect, ctrl.removeCloseFriend);

// ── Story Analytics ──────────────────────────────────────────────────────────────
router.get    ('/analytics/:storyId',            protect, ctrl.getStoryAnalytics);
router.get    ('/analytics/business/:businessId', protect, ctrl.getBusinessAnalytics);

module.exports = router;
