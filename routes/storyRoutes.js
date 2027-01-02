const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
require('../middleware/wholeNumberParams').wholeNumberParams(router, 'userId');
require('../middleware/wholeNumberParams').wholeNumberParams(router, 'id', { status: 400, code: 'INVALID_STORY', message: 'This story does not exist.' });
const multer = require('multer');
const { protect } = require('../middleware/authMiddleware');
const storyController = require('../controllers/storyController');
 
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
 
router.post('/',              protect, upload.single('file'), storyController.createStory);
router.get('/feed',           protect, storyController.getFeed);
router.get('/selling',        protect, storyController.getSelling);
router.put('/from/:userId/mute', protect, storyController.muteAuthor);
router.get('/events/discovery', protect, storyController.eventDiscovery);
router.put('/:id/like', protect, require('../middleware/banGuardMiddleware').checkBan, storyController.eventLike);
router.get('/events/manage', protect, storyController.manageEvents);
router.get('/events/attendance', protect, storyController.eventAttendance);
router.post('/:id/entry-pass', protect, storyController.eventPass);
router.post('/:id/admit', protect, storyController.admitGuest);
router.put('/:id/schedule', protect, storyController.manageEvents);
router.get('/:id/rsvp', protect, storyController.eventResponse);
router.put('/:id/rsvp', protect, storyController.eventResponse);
router.post('/:id/view',      protect, storyController.markViewed);
router.get('/:id/reply-context', protect, storyController.replyContext);
router.post('/:id/reply',     protect, storyController.replyToStory);
router.get('/:id/action',     protect, storyController.getAction);
router.get('/:id/viewers',    protect, storyController.getViewers);
router.post('/:id/boost',     protect, storyController.boostStory);
router.delete('/:id',         protect, storyController.deleteStory);
 
module.exports = router;
