// controllers/chatController.js
// =============================================================================
// AZAMAN V2 — TRADE CHAT CONTROLLER
//
// All Message rows are written via the V2 schema:
//   { conversationId, senderId, tradeId, messageType, content }
// The trade conversation is lazily created on first write so callers never
// have to create it explicitly.
// =============================================================================

const logger = require('../src/config/logger');
const { parsePagination, buildPageEnvelope, probeTake, splitProbe } = require('../utils/pagination');
const { withOwnStars } = require('../services/messageStarService');
const { withReadMarks } = require('../services/privacyChoices');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('../services/chat/sendOnce');
const { addTeamBadges } = require('../services/teamBadgeService');
const { adminDoorClosed } = require('../services/signIn/door');

// ── Helper ───────────────────────────────────────────────────────────────────

/**
 * Lazy-fetch (or create) the V2 Conversation row for a trade.
 * Both buyer and vendor are connected as participants.
 *
 * Accepts either a `prisma` client or a `tx` transactional client.
 */
const _getOrCreateTradeConversation = async (client, trade) => {
    const tradeIdStr = String(trade.id);
    let conv = await client.conversation.findUnique({ where: { tradeId: tradeIdStr } });
    if (conv) return conv;

    return client.conversation.create({
        data: {
            type:    'TRADE',
            tradeId: tradeIdStr,
            participants: {
                connect: [{ id: trade.userId }, { id: trade.vendorId }]
            }
        }
    });
};

/**
 * Whether a caller who is not on the trade may read its chat as an admin.
 * Decided from the admin role resolved from the database (as
 * requireEffectivePermission does), never the token's role claim: every
 * specialized admin's token says ADMIN. The role must hold messages.view or
 * disputes.view (support, read-only, super and legacy full admins); a
 * finance or compliance admin, or anyone who is not an admin, may not.
 */
const canAdminReadTradeChat = async (prisma, me) => {
    const userId = me.id;
    if (userId == null || adminDoorClosed(me)) return false;
    const rbac = require('./adminRbacController');
    const role = await rbac.resolveEffectiveAdminRole(prisma, userId);
    if (!role) return false;
    const actor = { id: userId, role };
    return rbac.checkAdminPermission(actor, 'messages.view') || rbac.checkAdminPermission(actor, 'disputes.view');
};

// =============================================================================
// 1. SEND TEXT MESSAGE
// =============================================================================
exports.sendMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io     = req.app.get('socketio');

    try {
        const { tradeId, text } = req.body;
        const senderId = req.user.id;

        const tradeIdInt = parseInt(tradeId, 10);
        if (isNaN(tradeIdInt)) {
            return res.status(400).json({ success: false, message: 'Invalid tradeId.' });
        }
        if (!text || typeof text !== 'string' || !text.trim()) {
            return res.status(400).json({ success: false, message: 'Message text is required.' });
        }
        const key = readLocalId(req.body.localId);
        if (!key.ok) return res.status(400).json({ success: false, ...LOCAL_ID_REFUSAL });

        const trade = await prisma.trade.findUnique({
            where:  { id: tradeIdInt },
            select: { id: true, userId: true, vendorId: true }
        });
        if (!trade) return res.status(404).json({ success: false, message: 'Trade not found.' });

        // Authorization: only buyer or vendor of this trade can write.
        if (senderId !== trade.userId && senderId !== trade.vendorId) {
            return res.status(403).json({ success: false, message: 'You are not a party to this trade.' });
        }

        const conversation = await _getOrCreateTradeConversation(prisma, trade);

        // Sending a localId again answers with the first message and tells nobody.
        const once = {
            scope: { conversationId: conversation.id, senderId }, localId: key.localId,
            include: { sender: { select: { id: true, username: true, role: true } } }
        };
        const sent = await findSent(prisma.message, once);
        if (sent) await addTeamBadges(prisma, [sent.sender]);
        if (sent) return res.status(201).json({ success: true, message: sent });

        const { message, repeated } = await createOnce(prisma.message, {
            ...once,
            data: {
                tradeId:        trade.id,
                messageType:    'TEXT',
                content:        text.trim()
            }
        });
        await addTeamBadges(prisma, [message.sender]);
        if (repeated) return res.status(201).json({ success: true, message });

        io.to(`trade_${trade.id}`).emit('new_message', {
            id:          message.id,
            sender:      message.sender,
            content:     message.content,
            messageType: message.messageType,
            createdAt:   message.createdAt
        });

        return res.status(201).json({ success: true, message });
    } catch (error) {
        logger.error({ err: error }, 'chat.sendMessage error');
        return res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// 2. SEND IMAGE MESSAGE  (payment proofs / screenshots)
// =============================================================================
exports.sendImageMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io     = req.app.get('socketio');

    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No image uploaded.' });
        }

        const { tradeId } = req.body;
        const senderId    = req.user.id;
        const tradeIdInt  = parseInt(tradeId, 10);

        if (isNaN(tradeIdInt)) {
            return res.status(400).json({ success: false, message: 'Invalid tradeId.' });
        }

        const trade = await prisma.trade.findUnique({
            where:  { id: tradeIdInt },
            select: { id: true, userId: true, vendorId: true }
        });
        if (!trade) return res.status(404).json({ success: false, message: 'Trade not found.' });
        if (senderId !== trade.userId && senderId !== trade.vendorId) {
            return res.status(403).json({ success: false, message: 'You are not a party to this trade.' });
        }

        // Persist the screenshot to Cloudinary so its URL survives redeploys
        // (Render's local disk is ephemeral). Multer now buffers the file in
        // memory; the shared service streams the buffer up and returns a
        // permanent secure_url.
        const { uploadToCloudinary } = require('../services/cloudinaryService');
        const { url: imageUrl } = await uploadToCloudinary(req.file, 'chat/images');

        const conversation = await _getOrCreateTradeConversation(prisma, trade);

        const message = await prisma.message.create({
            data: {
                conversationId: conversation.id,
                senderId,
                tradeId:        trade.id,
                messageType:    'IMAGE_PROOF',
                content:        imageUrl
            },
            include: { sender: { select: { id: true, username: true, role: true } } }
        });

        await addTeamBadges(prisma, [message.sender]);
        io.to(`trade_${trade.id}`).emit('new_message', {
            id:          message.id,
            sender:      message.sender,
            content:     imageUrl,
            messageType: message.messageType,
            createdAt:   message.createdAt
        });

        return res.status(201).json({ success: true, message });
    } catch (error) {
        if (require('../services/uploadCleaner').answerRefused(res, error)) return undefined;
        logger.error({ err: error }, 'chat.sendImageMessage error');
        return res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// 3. GET CHAT HISTORY  (V2: pulls from Conversation → Message)
//
// Phase I: cursor pagination.
//   - Legacy callers (no cursor/limit/page params) get the full conversation
//     in ASCending createdAt order — the pre-Phase-I contract — so existing
//     FE code that renders directly without reversing keeps working.
//   - Opted-in callers (any pagination param) get DESCending order with a
//     `nextCursor` envelope; client reverses for display, walks backwards
//     through history with `?cursor=<lastMessageId>`.
//   - Secondary `id` sort tiebreakers prevent skip/repeat on same-millisecond
//     messages (rare but real on notification-driven SYSTEM messages).
// =============================================================================
exports.getChatHistory = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { tradeId } = req.params;
        const tradeIdStr  = String(tradeId).replace(/^#/, '');
        const tradeIdInt  = parseInt(tradeIdStr, 10);

        if (isNaN(tradeIdInt)) {
            return res.status(400).json({ success: false, message: 'Invalid tradeId.' });
        }

        // Only the trade's buyer, its vendor or an admin allowed to read
        // trade chats may read its chat (it carries payment details and
        // payment-proof screenshots). Trade ids are sequential; anyone else is
        // answered as if it did not exist.
        const parties = await prisma.trade.findUnique({
            where:  { id: tradeIdInt },
            select: { userId: true, vendorId: true }
        });
        const me = req.user || {};
        const isParty = !!parties && me.id != null && (parties.userId === me.id || parties.vendorId === me.id);
        if (!parties || (!isParty && !(await canAdminReadTradeChat(prisma, me)))) {
            return res.status(404).json({ success: false, message: 'Trade not found.' });
        }
        // The trade's two people see read marks only when both share them.
        const forReader = async (rows) => {
            const own = await withOwnStars(prisma, 'trade', me.id, rows);
            return isParty ? withReadMarks(prisma, me.id, parties.userId === me.id ? parties.vendorId : parties.userId, own) : own;
        };

        const optedIn = ('cursor' in req.query) || ('limit' in req.query) || ('page' in req.query);
        const { take, cursor, mode, page } = parsePagination({
            ...req.query,
            limit: req.query.limit || 50
        });

        const conversation = await prisma.conversation.findUnique({
            where:  { tradeId: tradeIdStr },
            select: { id: true }
        });

        if (!conversation) {
            if (optedIn) {
                return res.status(200).json({
                    success: true,
                    messages: [],
                    nextCursor: null,
                    hasMore: false,
                    limit: take
                });
            }
            return res.status(200).json({ success: true, messages: [] });
        }

        if (!optedIn) {
            // Legacy contract — full conversation, ASC order, no envelope.
            const messages = await prisma.message.findMany({
                where:   { conversationId: conversation.id },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                include: { sender: { select: { id: true, username: true, role: true } } }
            });
            await addTeamBadges(prisma, messages.map((m) => m.sender));
            return res.status(200).json({ success: true, messages: await forReader(messages) });
        }

        // Cursor mode — newest-first window.
        const { rows: messages, more } = splitProbe(await prisma.message.findMany({
            where:   { conversationId: conversation.id },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            include: { sender: { select: { id: true, username: true, role: true } } },
            ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {})
        }), take);

        await addTeamBadges(prisma, messages.map((m) => m.sender));
        const envelope = buildPageEnvelope(messages, take, mode, page, undefined, { more });

        return res.status(200).json({
            success: true,
            messages: await forReader(messages),
            ...envelope
        });
    } catch (error) {
        logger.error({ err: error }, 'chat.getChatHistory error');
        return res.status(500).json({ success: false, error: error.message });
    }
};
