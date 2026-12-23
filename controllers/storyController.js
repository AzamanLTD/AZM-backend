const logger = require('../src/config/logger');
const { uploadToCloudinary } = require('../services/cloudinaryService');
const { resolveBusinessActor } = require('../services/businessActor');
const { BUSINESS_HEADER } = require('../services/businessSelection');
const { storyMediaFrom } = require('../services/storyMedia');

// Publishing a story in a business's name is publishing its marketing.
const STORY_WORK = ['marketing.publish'];

// May the caller publish for exactly this business? Its owner may, and so may
// its ACTIVE staff holding marketing.publish. The story names the business, so
// that one is checked, not the caller's default one. An admin looking in on a
// business is not included: the story would carry the admin's own account.
const mayPublishFor = async (req, businessProfileId) => {
    if (typeof businessProfileId !== 'string') return false;
    const prisma = req.prisma || req.app.get('prisma');
    const actor = await resolveBusinessActor(prisma, {
        user: req.user,
        method: req.method,
        headers: { [BUSINESS_HEADER]: businessProfileId },
    }, { anyOf: STORY_WORK });
    return Boolean(actor && actor.businessProfileId === businessProfileId);
};

exports.createStory = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        // Share a public marketplace product to the author's own story: no
        // media upload, the product's public photo becomes the story media.
        // Public-product validation lives in the service; a bad/private
        // product is a 400, never a server error.
        if (!req.file && req.body && req.body.productId) {
            try {
                const story = await storyService.createFromProduct({
                    authorId: req.user.id,
                    productId: req.body.productId,
                    caption: req.body.caption,
                });
                return res.status(201).json({ success: true, story });
            } catch (err) {
                if (err.code !== 'PRODUCT_STORY_UNAVAILABLE') throw err;
                return res.status(400).json({ success: false, message: err.message });
            }
        }
        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        // Both checks come before the upload, so a refused story leaves no
        // file behind. An unknown business gets the same answer as one the
        // caller has no right to.
        const linkedBizId = req.body.linkedBizId || null;
        if (linkedBizId && !(await mayPublishFor(req, linkedBizId))) {
            return res.status(403).json({ success: false, message: 'You do not have permission to post stories for this business.' });
        }
        const media = storyMediaFrom(req.file);
        if (!media) {
            return res.status(415).json({ success: false, message: 'Choose a photo (JPEG, PNG, WebP, GIF or HEIC) or a video (MP4, MOV or WebM).' });
        }
        const mediaType = media.mimetype.startsWith('video/') ? 'VIDEO' : 'IMAGE';

        // Use cloudinaryService directly instead of app.get('_uploadChatMediaUrl')
        const uploadResult = await uploadToCloudinary(media, 'stories');
        const mediaUrl = uploadResult.url;

        const story = await storyService.create({
            authorId: req.user.id, mediaUrl, mediaType,
            caption: req.body.caption, linkedBizId,
            durationSeconds: parseInt(req.body.durationSeconds, 10) || undefined,
        });
        res.status(201).json({ success: true, story });
    } catch (err) {
        logger.error({ err: err }, '[createStory]');
        res.status(500).json({ success: false, message: 'Could not confirm story publication.' });
    }
};
 
exports.getFeed = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        const groups = await storyService.getFeed(req.user.id);
        res.json({ success: true, groups });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
 
exports.markViewed = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        await storyService.markViewed(req.params.id, req.user.id);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
 
exports.boostStory = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        const amount = parseInt(req.body.amount, 10);
        const story = await storyService.boost(req.params.id, req.user.id, amount);
        res.json({ success: true, story });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
};
 
exports.deleteStory = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        await storyService.remove(req.params.id, req.user.id);
        res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
};
