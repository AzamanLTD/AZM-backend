const logger = require('../src/config/logger');
const { createAdPost, removeAdPost, getActiveAds, getFeedAds } = require('../services/businessAdService');
const { kybGate } = require('../middleware/kybGateMiddleware');
const { AdPostError } = require('../services/marketplace/adPostService');

// Posting an ad is publishing marketing for the business.
const AD_WORK = ['marketing.publish'];

// POST /api/ad-posts. The business is the one the caller acts for
// (services/businessActor: the owner, staff holding marketing.publish, or an
// admin looking in on it). It was taken from the request body, so anyone
// could post an ad as any business. A body that names another business is
// refused.
exports.create = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: AD_WORK });
        if (!actor) {
            return res.status(403).json({ success: false, message: 'You do not have permission to post ads for a business.' });
        }
        const named = req.body && req.body.businessProfileId;
        if (named && String(named) !== actor.businessProfileId) {
            return res.status(403).json({ success: false, message: 'You can only post ads for the business you act for.' });
        }
        const result = await createAdPost(prisma, {
            businessProfileId: actor.businessProfileId,
            userId: req.user.id,
            templateType: req.body.templateType,
            title: req.body.title,
            bodyText: req.body.bodyText,
            mediaUrl: req.body.mediaUrl,
            ctaLabel: req.body.ctaLabel,
            ctaTarget: req.body.ctaTarget,
            durationHours: req.body.durationHours,
        });
        res.status(201).json(result);
    } catch (err) {
        // A refusal the business can fix carries its own status and code;
        // nothing was written. Anything else is ours: the transaction rolled
        // back, so nothing was saved, and the internal message stays here.
        if (err instanceof AdPostError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, 'Ad post creation failed');
        res.status(500).json({ success: false, code: 'AD_POST_FAILED', message: 'The ad could not be posted. Nothing was saved.' });
    }
};

// DELETE /api/ad-posts/:id. Who may post an ad may take it down: only the owner
// could, so staff who posted a mistake had to leave it up for a day.
exports.remove = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: AD_WORK });
        if (!actor) {
            return res.status(403).json({ success: false, message: 'You do not have permission to remove ads for a business.' });
        }
        res.json(await removeAdPost(prisma, { adPostId: req.params.id, businessProfileId: actor.businessProfileId }));
    } catch (err) {
        if (err instanceof AdPostError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, 'Ad post removal failed');
        res.status(500).json({ success: false, code: 'AD_POST_FAILED', message: 'The ad could not be removed. It is still up.' });
    }
};

exports.active = async (req, res) => {
    try {
        const ads = await getActiveAds(req.prisma, {
            businessProfileId: req.params.businessProfileId,
            limit: req.query.limit
        });
        res.json({ success: true, ads });
    } catch (err) {
        logger.error({ err }, 'Active ads could not be read');
        res.status(500).json({ success: false, message: 'The ads could not be read. Try again.' });
    }
};

exports.feed = async (req, res) => {
    try {
        const result = await getFeedAds(req.prisma, {
            customerId: req.user.id,
            limit: req.query.limit,
            offset: req.query.offset
        });
        res.json({ success: true, ...result });
    } catch (err) {
        logger.error({ err }, 'The ad feed could not be read');
        res.status(500).json({ success: false, message: 'The ads could not be read. Try again.' });
    }
};
