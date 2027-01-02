// routes/businessDirectMessageRoutes.js
// =============================================================================
// Legacy /api/direct-messages compatibility adapter (used by the Business
// Portal Messages page).
//
// r35/P0-P1: these routes previously trusted caller-supplied businessId and
// userId, letting any authenticated user enumerate another business's
// customer conversations, read arbitrary business/user threads, and create
// BusinessConversation rows under businesses they do not staff. The routes
// are now THIN adapters over the canonical BusinessDirectMessageService:
// authority is derived server-side (business context / conversation
// participation), and the request/response envelopes are preserved for the
// portal. No separate message-authority implementation lives here.
// =============================================================================
const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const refuseStickers = require('../middleware/refuseStickers');
const { resolveBusinessActor, ADMIN_LOOK_ONLY } = require('../services/businessActor');
const { BusinessDirectMessageService } = require('../services/businessOS/businessDirectMessageService');

const wrap = (handler) => async (req, res) => {
    try {
        await handler(req, res);
    } catch (err) {
        const ours = Number.isInteger(err.status);
        res.status(ours ? err.status : 400).json({ success: false, ...(ours && err.code ? { code: err.code } : {}), message: err.message });
    }
};

const getService = (req) => new BusinessDirectMessageService(
    req.app.get('prisma') || require('../prisma/client'),
    req.app.get('socketio') || null,
    req.app,
);

router.get('/my-inbox', protect, protectActive, wrap(async (req, res) => {
    const result = await getService(req).customerInbox({ user: req.user });
    res.json({ success: true, ...result });
}));

// How many messages of businesses the signed-in customer has not opened.
router.get('/my-unread', protect, protectActive, wrap(async (req, res) => {
    res.json({ success: true, ...(await getService(req).customerUnread({ user: req.user })) });
}));

// The signed-in customer has the chat with this business open.
router.post('/my-thread/read', protect, protectActive, wrap(async (req, res) => {
    const result = await getService(req).customerRead({
        user: req.user,
        businessId: req.body?.businessId,
        messageIds: req.body?.messageIds,
    });
    res.json({ success: true, ...result });
}));

router.post('/my-thread', protect, protectActive, refuseStickers, wrap(async (req, res) => {
    const { businessId, text } = req.body;
    const result = await getService(req).customerReply({ user: req.user, businessId, text });
    res.json({ success: true, ...result });
}));

// GET /api/direct-messages/business-inbox
// businessId is ADVISORY: the inbox is always the caller's server-resolved
// business. A mismatched advisory id is refused, never honored.
router.get('/business-inbox', protect, protectActive, wrap(async (req, res) => {
    const result = await getService(req).businessInbox({
        user: req.user,
        advisoryBusinessId: req.query.businessId ? String(req.query.businessId) : null,
        // r39/P1 — the VALIDATED admin scope (never the raw header).
        adminScope: req.adminBusinessScope ?? null,
    });
    res.json({ success: true, conversations: result.conversations });
}));

// GET /api/direct-messages/thread
// Authority: staff of the exact business, or a participant of the exact
// BusinessConversation. Caller-supplied ids are locators, never authority.
// ?limit=1..100 (the newest) and ?before=<createdAt> read a long chat in parts.
router.get('/thread', protect, protectActive, wrap(async (req, res) => {
    const result = await getService(req).thread({
        adminScope: req.adminBusinessScope ?? null,
        user: req.user,
        businessId: req.query.businessId,
        userId: req.query.userId,
        limit: req.query.limit,
        before: req.query.before,
    });
    res.json({ success: true, messages: result.messages, more: result.more });
}));

// POST /api/direct-messages/send
// Only business-side authority (owner / active employee of that exact
// business) may CREATE a conversation. Everyone else may only write into a
// conversation they already participate in.
router.post('/send', protect, protectActive, refuseStickers, wrap(async (req, res) => {
    const { businessId, userId, text, localId } = req.body;
    // An admin looking in reads a business's messages and never answers them;
    // in one of Azaman's own testing businesses the admin works as the owner.
    if (req.adminBusinessScope && !(await resolveBusinessActor(req.app.get('prisma'), req))) {
        return res.status(403).json({ success: false, code: 'ADMIN_IMPERSONATION_FORBIDDEN', message: ADMIN_LOOK_ONLY });
    }
    const result = await getService(req).send({
        adminScope: req.adminBusinessScope ?? null,
        user: req.user,
        businessId,
        userId,
        text,
        localId,
    });
    return res.json({ success: true, message: result.message });
}));

// No user-supplied price, role or message metadata can create an offer.
const cartRoute = (action) => wrap(async (req, res) => {
    try {
        const args = req.method === 'GET' ? req.query : req.body;
        const result = await getService(req)[action]({
            ...args, user: req.user, adminScope: req.adminBusinessScope ?? null,
        });
        return res.json({ success: true, ...result });
    } catch (err) {
        if (Number.isInteger(err.status) && err.status < 500) throw err;
        return res.status(503).json({ success: false, message: 'Cart discussions are temporarily unavailable.' });
    }
});

router.post('/cart-question', protect, protectActive, refuseStickers, cartRoute('askAboutCart'));
router.get('/cart-questions', protect, protectActive, cartRoute('cartQuestions'));
router.post('/cart-offer', protect, protectActive, cartRoute('offerCart'));

// POST /api/direct-messages/product-question { businessId, productId, text }
// The signed-in customer asks a shop about a product on its public shelf.
// The customer is always the caller; a userId in the body is not read.
router.post('/product-question', protect, protectActive, refuseStickers, wrap(async (req, res) => {
    const { businessId, productId, text } = req.body || {};
    const result = await getService(req).askAboutProduct({ user: req.user, businessId, productId, text, menu: req.body?.menu === true });
    res.json({ success: true, message: result.message });
}));

// POST /api/direct-messages/trip-question { businessId, tripId, text }
// The signed-in passenger asks a coach operator about a trip they are looking
// at or have booked. Answers come back in my-thread, and later messages go
// through POST my-thread, as with a store.
router.post('/trip-question', protect, protectActive, refuseStickers, wrap(async (req, res) => {
    const { businessId, tripId, text } = req.body || {};
    const result = await getService(req).askAboutTrip({ user: req.user, businessId, tripId, text });
    res.json({ success: true, message: result.message });
}));

// GET /api/direct-messages/my-thread?businessId=...
// The signed-in customer's own support thread with a business.
router.get('/my-thread', protect, protectActive, wrap(async (req, res) => {
    const result = await getService(req).myThread({ user: req.user, businessId: req.query.businessId });
    res.json({ success: true, bizId: result.bizId, messages: result.messages });
}));

module.exports = router;
