const logger = require('../src/config/logger');
const { uploadToCloudinary } = require('../services/cloudinaryService');
const { resolveBusinessActor, testingOwnerId } = require('../services/businessActor');
const { BUSINESS_HEADER } = require('../services/businessSelection');
const { storyMediaFrom } = require('../services/storyMedia');
const { StoryError } = require('../services/storyError');
const { answerRefused } = require('../services/uploadCleaner');
const { MAX_ITEMS, parseOffers, checkOffers, withOffers } = require('../services/marketplace/storyItems');
const { sellingToday, requireRoom } = require('../services/storyDailyLimit');
const { isCannotContact, refuse } = require('../services/userBlockService');
const { readAudience, requireAudience, setMuted } = require('../services/storyAudience');

// Publishing a story in a business's name is publishing its marketing.
const STORY_WORK = ['marketing.publish'];

const prismaOf = (req) => req.prisma || req.app.get('prisma');

// What a business may still post today, or null when it cannot be read: the
// count is information here, and posting asks again.
const todayOf = async (req, businessProfileId) => {
    try {
        return await sellingToday(prismaOf(req), businessProfileId);
    } catch (err) {
        logger.error({ err }, '[storyController] the stories left today could not be read');
        return null;
    }
};

// The story is stored: what it sells is added when it can be read.
const answerPosted = async (req, res, story) => {
    const [posted] = await withOffers(prismaOf(req), [story]);
    const today = posted.offers?.length ? { today: await todayOf(req, story.businessProfileId) } : {};
    return res.status(201).json({ success: true, story: posted, ...today });
};

// May the caller publish for exactly this business? Its owner may, and so may
// its ACTIVE staff holding marketing.publish. The story names the business, so
// that one is checked, not the caller's default one. An admin looking in on a
// business is not included: the story would carry the admin's own account.
const mayPublishFor = async (req, businessProfileId) => {
    if (typeof businessProfileId !== 'string') return false;
    const prisma = prismaOf(req);
    // One of Azaman's testing businesses: the story carries the account that
    // owns it (authorFor), never the administrator's.
    if (await testingOwnerId(prisma, req, businessProfileId)) return true;
    const actor = await resolveBusinessActor(prisma, {
        user: req.user,
        method: req.method,
        headers: { [BUSINESS_HEADER]: businessProfileId },
    }, { anyOf: STORY_WORK });
    return Boolean(actor && actor.businessProfileId === businessProfileId);
};

const authorFor = async (req, businessProfileId) => (businessProfileId && await testingOwnerId(prismaOf(req), req, businessProfileId)) || req.user.id;

exports.createStory = async (req, res) => {
    const storyService = req.app.get('storyService');
    let uploaded = null;
    try {
        // Before the upload, so a refused story leaves no file behind.
        const audience = readAudience(req.body?.audience);
        await requireAudience(prismaOf(req), {
            authorId: req.user.id, audience, businessProfileId: req.body?.linkedBizId || null,
        });
        // Share a public marketplace product to the author's own story: no
        // media upload, the product's public photo becomes the story media.
        // Public-product validation lives in the service; a bad/private
        // product is a 400, never a server error.
        if (!req.file && req.body && req.body.productId && !req.body.offers) {
            if (req.body.eventStartsAt !== undefined || req.body.eventEndsAt !== undefined || req.body.eventLocation !== undefined || req.body.eventCapacity !== undefined) {
                throw new StoryError(400, 'EVENT_FORMAT', 'A personal product share cannot schedule a hotel event.');
            }
            try {
                const story = await storyService.createFromProduct({
                    authorId: req.user.id,
                    productId: req.body.productId,
                    caption: req.body.caption,
                    ...(audience ? { audience } : {}),
                });
                return res.status(201).json({ success: true, story });
            } catch (err) {
                if (err.code !== 'PRODUCT_STORY_UNAVAILABLE') throw err;
                return res.status(400).json({ success: false, message: err.message });
            }
        }
        // What a shop sells from the story. Its picture can be the story.
        const offers = parseOffers(req.body?.offers);
        if (!req.file && !offers) return res.status(400).json({ success: false, message: 'No file uploaded' });

        // Both checks come before the upload, so a refused story leaves no
        // file behind. An unknown business gets the same answer as one the
        // caller has no right to.
        const linkedBizId = req.body.linkedBizId || null;
        if (linkedBizId && !(await mayPublishFor(req, linkedBizId))) {
            return res.status(403).json({ success: false, message: 'You do not have permission to post stories for this business.' });
        }
        if (offers && !linkedBizId) {
            throw new StoryError(400, 'OFFERS_NEED_A_BUSINESS', 'Only a business can sell from a story.');
        }
        const event = await require('../services/stayEventDates').forPost(prismaOf(req), req.body, {
            linkedBizId, file: req.file, offers, audience,
        });
        const chosen = offers && await checkOffers(prismaOf(req), linkedBizId, offers, { picture: req.body.picture });
        if (offers) await requireRoom(prismaOf(req), linkedBizId);
        if (!req.file) {
            if (!chosen.picture) {
                throw new StoryError(400, 'OFFER_HAS_NO_PICTURE', 'What you chose has no picture. Add a photo to the story.');
            }
            return await answerPosted(req, res, await storyService.create({
                authorId: await authorFor(req, linkedBizId), mediaUrl: chosen.picture, mediaType: 'IMAGE',
                caption: req.body.caption, linkedBizId, offers,
            }));
        }
        const media = storyMediaFrom(req.file);
        if (!media) {
            return res.status(415).json({ success: false, message: 'Choose a photo (JPEG, PNG, WebP, GIF or HEIC) or a video (MP4, MOV or WebM).' });
        }
        const mediaType = media.mimetype.startsWith('video/') ? 'VIDEO' : 'IMAGE';

        // Use cloudinaryService directly instead of app.get('_uploadChatMediaUrl')
        const uploadResult = await uploadToCloudinary(media, 'stories');
        const mediaUrl = uploadResult.url;
        uploaded = mediaUrl;

        const story = await storyService.create({
            authorId: await authorFor(req, linkedBizId), mediaUrl, mediaType,
            caption: req.body.caption, linkedBizId, ...(event ? { event } : {}),
            durationSeconds: parseInt(req.body.durationSeconds, 10) || undefined, offers, ...(audience ? { audience } : {}),
        });
        await answerPosted(req, res, story);
    } catch (err) {
        if (err instanceof StoryError) {
            // Another phone took the last place while this photo was sent.
            if (uploaded) void storyService.discardUpload(uploaded);
            return answerError(res, err);
        }
        if (answerRefused(res, err)) return undefined;
        logger.error({ err: err }, '[createStory]');
        res.status(500).json({ success: false, message: 'Could not confirm story publication.' });
    }
};
 
// Can a shop put its items on a story here? An app or portal asks before it
// offers that: a server without this route would post the photo and drop the
// items without a word. With ?businessProfileId= it also answers `today`, how
// many such stories that business has left: { limit, used, left, opensAt }, or
// null when that is unknown.
exports.getSelling = async (req, res) => {
    const businessProfileId = req.query.businessProfileId;
    if (businessProfileId === undefined) return res.json({ success: true, maxItems: MAX_ITEMS });
    try {
        if (!(await mayPublishFor(req, businessProfileId))) {
            return res.status(403).json({ success: false, message: 'You do not have permission to post stories for this business.' });
        }
        return res.json({ success: true, maxItems: MAX_ITEMS, today: await todayOf(req, businessProfileId) });
    } catch (err) {
        logger.error({ err }, '[getSelling]');
        return res.status(500).json({ success: false, message: 'We could not load what you can post today. Try again.' });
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
 
// The viewer's own choice about one friend's stories; the friend is not told.
exports.muteAuthor = async (req, res) => {
    try {
        const { muted } = await setMuted(prismaOf(req), {
            viewerId: req.user.id, authorId: Number(req.params.userId), muted: req.body?.muted,
        });
        res.json({ success: true, muted });
    } catch (err) { answerError(res, err, 'muteAuthor', 'This was not saved. Try again.'); }
};

exports.boostStory = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        const amount = parseInt(req.body.amount, 10);
        const story = await storyService.boost(req.params.id, req.user.id, amount);
        res.json({ success: true, story });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
};
 
// A refusal is answered in its own words; anything else is logged, and no
// database text goes out.
const answerError = (res, err, where, message) => {
    if (err instanceof StoryError) {
        return res.status(err.status).json({
            success: false, code: err.code, message: err.message, ...(err.today ? { today: err.today } : {}),
        });
    }
    logger.error({ err }, `[${where}]`);
    return res.status(500).json({ success: false, message });
};

exports.deleteStory = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        const { alreadyGone } = await storyService.remove(req.params.id, (await testingOwnerId(prismaOf(req), req)) || req.user.id);
        res.json({ success: true, alreadyGone });
    } catch (err) { answerError(res, err, 'deleteStory', 'The story was not deleted. Try again.'); }
};

// A reply or quick reaction to a person's story: a message in their chat.
exports.replyContext = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const { replyContext } = require('../services/storyReplyService');
        const context = await replyContext(req.app.get('prisma'), {
            storyId: req.params.id, senderId: req.user.id,
        });
        res.status(200).json({ success: true, context });
    } catch (err) {
        if (isCannotContact(err)) return refuse(res);
        answerError(res, err, 'replyContext', 'We could not check this story. Try again.');
    }
};

exports.replyToStory = async (req, res) => {
    try {
        // Read here because it brings the push sender with it, which the other
        // story routes do not need.
        const { replyToStory } = require('../services/storyReplyService');
        const { text, reaction, localId } = req.body || {};
        const message = await replyToStory(req.app.get('prisma'), req.app.get('socketio'), {
            storyId: req.params.id, senderId: req.user.id, text, reaction, localId,
        });
        res.status(201).json({ success: true, message });
    } catch (err) {
        if (isCannotContact(err)) return refuse(res);
        answerError(res, err, 'replyToStory', 'Your reply was not sent. Try again.');
    }
};

// What the viewer can do from a shop's story: see storyActionService.
exports.getAction = async (req, res) => {
    try {
        const { storyAction } = require('../services/marketplace/storyActionService');
        const action = await storyAction(req.app.get('prisma'), { storyId: req.params.id, viewerId: req.user.id });
        res.json({ success: true, action });
    } catch (err) { answerError(res, err, 'getStoryAction', 'We could not load this shop. Try again.'); }
};

exports.getViewers = async (req, res) => {
    const storyService = req.app.get('storyService');
    try {
        res.json({ success: true, ...await storyService.viewers(req.params.id, req.user.id) });
    } catch (err) { answerError(res, err, 'getViewers', 'We could not load who has seen this. Try again.'); }
};

exports.eventDiscovery = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const events = await require('../services/stayEventLikes').discover(prismaOf(req), req.user.id);
        return res.json({ success: true, events });
    } catch (error) {
        logger.error({ code: error.code }, '[stories] event discovery unavailable');
        return res.status(500).json({ success: false, message: 'Events are unavailable right now.' });
    }
};

exports.eventLike = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const vote = await require('../services/stayEventLikes').like(prismaOf(req), req.params.id, req.user.id, req.body);
        return res.json({ success: true, ...vote });
    } catch (error) {
        if (error instanceof StoryError) {
            return res.status(error.status).json({ success: false, code: error.code, message: error.message });
        }
        logger.error({ code: error.code }, '[stories] event like unavailable');
        return res.status(500).json({ success: false, message: 'Check your like again.' });
    }
};

exports.eventResponse = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const response = await require('../services/stayEventRsvp').respond(
            prismaOf(req), req.params.id, req.user.id, req.method === 'PUT' ? req.body ?? null : undefined,
        );
        return res.json({ success: true, ...response });
    } catch (error) {
        if (error instanceof StoryError) {
            return res.status(error.status).json({ success: false, code: error.code, message: error.message });
        }
        logger.error({ code: error.code }, '[stories] event response unavailable');
        return res.status(500).json({ success: false, message: 'Check your event response again.' });
    }
};

// A QR can be used once. Never log the request body or database parameters.
const entryHandler = operation => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const result = await operation(prismaOf(req), req);
        return res.json({ success: true, ...result });
    } catch (error) {
        if (error instanceof StoryError) {
            const detail = error.code === 'EVENT_PERMISSION'
                ? { requiredPermission: require('../services/access/stayEventAccess').RIGHT } : {};
            return res.status(error.status).json({ success: false, code: error.code, message: error.message, ...detail });
        }
        logger.error({ code: error.code }, '[stories] event attendance unavailable');
        return res.status(500).json({ success: false, message: 'Could not confirm event attendance.' });
    }
};

const entry = require('../services/stayEventEntry');
exports.eventPass = entryHandler(entry.issue);
exports.admitGuest = entryHandler(entry.admit);
exports.eventAttendance = entryHandler(entry.report);

exports.manageEvents = async (req, res) => {
    const schedule = require('../services/stayEventSchedule');
    res.set('Cache-Control', 'private, no-store');
    try {
        if (req.method === 'GET') {
            return res.json({ success: true, events: await schedule.list(prismaOf(req), req) });
        }
        const { result, removed } = await schedule.change(prismaOf(req), req);
        if (removed) {
            const service = req.app.get('storyService');
            await service.announceRemoval(removed);
            void service.discardUpload(removed.mediaUrl);
        }
        return res.json({ success: true, ...result });
    } catch (err) {
        return answerError(res, err, 'manageEvents', 'Refresh the event list to check the current schedule.');
    }
};
