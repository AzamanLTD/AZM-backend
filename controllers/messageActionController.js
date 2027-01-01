// =============================================================================
// AZAMAN — Message Actions Controller (Phase 3.3.4)
//
// Handles: search, pin/unpin, star/unstar, forward, get starred messages
//
// Works across all three message types:
//   - DirectMessage (friend chat)
//   - GroupMessage (group chat)
//   - Message (trade chat)
//
// Reference: WhatsApp (pin, star, search), Telegram (forward, search)
// =============================================================================

// Prisma is accessed via req.app.get('prisma') — injected in each handler

const logger = require('../src/config/logger');
const { pushDirectMessage, pushGroupMessage } = require('../services/chatOfflinePush');
const { announceGroupActivity } = require('../services/groupActivityService');
const { STICKER_REFUSAL, knownSticker } = require('../services/ordinaryChatMessage');
const { friendModeFields, plainWritesPaused } = require('../services/chat/friendWriteMode');
const userBlocks = require('../services/userBlockService');
const { teamBadgesFor, addTeamBadges } = require('../services/teamBadgeService');
const { StarsUnavailable, toggleStar, withOwnStars, listStarred } = require('../services/messageStarService');
const transactionRecords = require('../services/chat/transactionRecords');
const { expiryOf, groupExpiry } = require('../services/chat/disappearing');

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Resolve the correct Prisma model delegate based on the message context.
 * @param {string} context - 'direct' | 'group' | 'trade'
 */
function getModel(context, prisma) {
    switch (context) {
        case 'direct': return prisma.directMessage;
        case 'group':  return prisma.groupMessage;
        case 'trade':  return prisma.message;
        default:       throw new Error(`Invalid message context: ${context}`);
    }
}

/**
 * Authorization: verify the user is a participant in the conversation.
 */
async function authorizeDirect(prisma, messageId, userId) {
    const msg = await prisma.directMessage.findUnique({ where: { id: messageId } });
    if (!msg) return null;
    if (msg.senderId !== userId && msg.receiverId !== userId) return null;
    return msg;
}

async function authorizeGroup(prisma, messageId, userId) {
    const msg = await prisma.groupMessage.findUnique({ where: { id: messageId } });
    if (!msg) return null;
    // A removed member (removedAt set: removal is a soft delete) is no longer
    // in the group.
    const member = await prisma.groupMember.findFirst({
        where: { groupId: msg.groupId, userId, removedAt: null },
    });
    if (!member) return null;
    return msg;
}

async function authorizeTrade(prisma, messageId, userId) {
    const msg = await prisma.message.findUnique({ where: { id: messageId } });
    if (!msg) return null;
    // r36 — the message must ALWAYS resolve through its owning context:
    //   • tradeId set → the caller must be a participant in that trade;
    //   • tradeId unset → the message lives in a conversation, and the caller
    //     must be a participant in THAT conversation.
    // The legacy code passed any tradeId-less message through to ANY caller —
    // a message id was enough authority to pin/star it.
    if (msg.tradeId) {
        const trade = await prisma.trade.findUnique({ where: { id: msg.tradeId } });
        if (!trade) return null;
        if (trade.userId !== userId && trade.vendorId !== userId) return null;
        return msg;
    }
    const conv = await prisma.conversation.findUnique({
        where: { id: msg.conversationId },
        include: { participants: { select: { id: true } } },
    });
    if (!conv) return null;
    if (!conv.participants.some((p) => p.id === userId)) return null;
    return msg;
}

// Each row names its sender in flat fields; the badge goes beside the name.
async function withSenderBadges(prisma, rows) {
    const badges = await teamBadgesFor(prisma, rows.map((r) => r.senderId));
    // An attachment or its caption may expire while we read memberships,
    // private stars or badges. Check once more after the last async read.
    const now = Date.now();
    return rows.filter((r) => r.expiresAt == null || new Date(r.expiresAt).getTime() > now)
        .map((r) => ({ ...r, senderTeamBadge: badges.get(r.senderId) || null }));
}

// What people wrote. Money cards, tickets and lines the server writes have
// their own pages, and would push the words somebody is looking for off the list.
const WRITTEN = ['TEXT', 'LINK', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT'];

// Not taken back, and not past its time: a disappearing message is gone when
// its time is up, before the sweeper has come round to it.
const stillThere = (retained) => ({
    deletedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }, ...(retained ? [retained] : [])],
});

// ── SEARCH ───────────────────────────────────────────────────────────────

/**
 * POST /api/messages/search
 * Body: { query, context, conversationId }
 *   - query: search string
 *   - context: 'direct' | 'group' | 'trade' | 'all'
 *   - conversationId: optional (friendshipId / groupId / conversationId)
 *
 * Returns matching messages with sender info.
 */
exports.searchMessages = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { query, context = 'all', conversationId } = req.body;
        const userId = req.user.id;

        if (typeof query !== 'string' || query.trim().length < 1) {
            return res.json({ success: true, data: [] });
        }

        const searchQuery = query.trim();
        const results = [];

        // Helper to format results
        const formatMsg = (msg, ctx, senderName, senderAvatar) => ({
            id: msg.id,
            context: ctx,
            expiresAt: msg.expiresAt ?? null,
            // Never editedContent: it is the text the author replaced.
            content: msg.deletedAt ? null : msg.content,
            messageType: msg.messageType || msg.type,
            createdAt: msg.createdAt,
            senderId: msg.senderId,
            senderName,
            senderAvatar,
            conversationId: msg.friendshipId || msg.groupId || msg.conversationId,
            isStarred: msg.isStarred,
            isPinned: msg.isPinned,
            mediaUrl: msg.mediaUrl,
            deletedAt: msg.deletedAt,
        });

        // Search DirectMessages (where user is sender or receiver)
        if (context === 'all' || context === 'direct') {
            const where = {
                AND: [
                    { OR: [{ senderId: userId }, { receiverId: userId }] },
                    { content: { contains: searchQuery, mode: 'insensitive' } },
                    { messageType: { in: WRITTEN } },
                    stillThere(),
                ],
            };
            if (conversationId && context === 'direct') {
                where.AND.push({ friendshipId: conversationId });
            }

            const dmResults = await prisma.directMessage.findMany({
                where,
                include: {
                    sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                },
                orderBy: { createdAt: 'desc' },
                take: 50,
            });

            for (const msg of await withOwnStars(prisma, 'direct', userId, dmResults)) {
                results.push(formatMsg(msg, 'direct',
                    msg.sender?.displayName || msg.sender?.username || 'Unknown',
                    msg.sender?.profilePictureUrl));
            }
        }

        // Search GroupMessages (where user is a member)
        if (context === 'all' || context === 'group') {
            // Only groups the caller is a member of now. A conversationId
            // narrows the search to that group, and only if they are in it:
            // it used to be searched as given, so anyone who knew a group's
            // id could read its messages.
            const memberships = await prisma.groupMember.findMany({
                where: { userId, removedAt: null },
                select: { groupId: true },
            });
            let groupIds = memberships.map(m => m.groupId);
            if (conversationId && context === 'group') {
                groupIds = groupIds.filter((g) => g === conversationId);
            }

            if (groupIds.length > 0) {
                const gmResults = await prisma.groupMessage.findMany({
                    where: {
                        AND: [
                            { groupId: { in: groupIds } },
                            { content: { contains: searchQuery, mode: 'insensitive' } },
                            { type: { in: WRITTEN } },
                            stillThere(),
                        ],
                    },
                    include: {
                        sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                    },
                    orderBy: { createdAt: 'desc' },
                    take: 50,
                });

                for (const msg of await withOwnStars(prisma, 'group', userId, gmResults)) {
                    results.push(formatMsg(msg, 'group',
                        msg.sender?.displayName || msg.sender?.username || 'Unknown',
                        msg.sender?.profilePictureUrl));
                }
            }
        }

        // Sort all results by date desc
        results.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

        // Limit total results
        return res.json({ success: true, data: await withSenderBadges(prisma, results.slice(0, 100)) });
    } catch (err) {
        logger.error({ err }, '[messageActionController] searchMessages failed');
        return res.status(500).json({ success: false, message: 'Search failed' });
    }
};

// ── PIN / UNPIN ──────────────────────────────────────────────────────────

/**
 * PATCH /api/messages/:context/:id/pin
 * Toggles pin status on a message.
 */
exports.togglePin = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { context, id } = req.params;
        const userId = req.user.id;

        let msg;
        if (context === 'direct') {
            msg = await authorizeDirect(prisma, id, userId);
        } else if (context === 'group') {
            msg = await authorizeGroup(prisma, id, userId);
        } else if (context === 'trade') {
            msg = await authorizeTrade(prisma, id, userId);
        } else {
            return res.status(400).json({ success: false, message: 'Invalid context' });
        }

        if (!msg) {
            return res.status(404).json({ success: false, message: 'Message not found or unauthorized' });
        }

        const model = getModel(context, prisma);
        const newPinState = !msg.isPinned;

        const updated = await model.update({
            where: { id },
            data: {
                isPinned: newPinState,
                pinnedAt: newPinState ? new Date() : null,
            },
        });

        return res.json({
            success: true,
            data: { id: updated.id, isPinned: updated.isPinned, pinnedAt: updated.pinnedAt },
        });
    } catch (err) {
        logger.error({ err }, '[messageActionController] togglePin failed');
        return res.status(500).json({ success: false, message: 'Failed to toggle pin' });
    }
};

// ── STAR / UNSTAR ─────────────────────────────────────────────────────────

/**
 * PATCH /api/messages/:context/:id/star
 * Toggles the caller's own star on a message. Nobody else is told or shown it.
 */
exports.toggleStar = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { context, id } = req.params;
        const userId = req.user.id;

        let msg;
        if (context === 'direct') {
            msg = await authorizeDirect(prisma, id, userId);
        } else if (context === 'group') {
            msg = await authorizeGroup(prisma, id, userId);
        } else if (context === 'trade') {
            msg = await authorizeTrade(prisma, id, userId);
        } else {
            return res.status(400).json({ success: false, message: 'Invalid context' });
        }

        if (!msg) {
            return res.status(404).json({ success: false, message: 'Message not found or unauthorized' });
        }

        const isStarred = await toggleStar(prisma, context, userId, msg.id);
        if (isStarred === null) {
            return res.status(404).json({ success: false, message: 'Message not found or unauthorized' });
        }

        return res.json({ success: true, data: { id: msg.id, isStarred } });
    } catch (err) {
        if (err instanceof StarsUnavailable) {
            return res.status(503).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[messageActionController] toggleStar failed');
        return res.status(500).json({ success: false, message: 'Failed to toggle star' });
    }
};

// ── GET STARRED MESSAGES ─────────────────────────────────────────────────

/**
 * GET /api/messages/starred
 * Returns the messages the caller starred, in the conversations they can still read.
 */
exports.getStarredMessages = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const userId = req.user.id;
        const results = [];

        // Starred DirectMessages
        const dmStarred = await listStarred(prisma, 'direct', userId, {
            where: {
                AND: [
                    { OR: [{ senderId: userId }, { receiverId: userId }] },
                    stillThere({ messageType: { in: transactionRecords.direct } }),
                ],
            },
            include: {
                sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 100,
        });

        for (const msg of dmStarred) {
            results.push({
                id: msg.id,
                context: 'direct',
                expiresAt: transactionRecords.isRecord(msg) ? null : msg.expiresAt ?? null,
                content: msg.content,
                messageType: msg.messageType,
                createdAt: msg.createdAt,
                senderId: msg.senderId,
                senderName: msg.sender?.displayName || msg.sender?.username || 'Unknown',
                senderAvatar: msg.sender?.profilePictureUrl,
                conversationId: msg.friendshipId,
                mediaUrl: msg.mediaUrl,
            });
        }

        // Starred GroupMessages (groups the caller is still a member of)
        const memberships = await prisma.groupMember.findMany({
            where: { userId, removedAt: null },
            select: { groupId: true },
        });
        const groupIds = memberships.map(m => m.groupId);

        if (groupIds.length > 0) {
            const gmStarred = await listStarred(prisma, 'group', userId, {
                where: {
                    AND: [
                        { groupId: { in: groupIds } },
                        stillThere({ type: { in: transactionRecords.group } }),
                    ],
                },
                include: {
                    sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                    group: { select: { id: true, name: true } },
                },
                orderBy: { createdAt: 'desc' },
                take: 100,
            });

            for (const msg of gmStarred) {
                results.push({
                    id: msg.id,
                    context: 'group',
                    expiresAt: transactionRecords.isRecord(msg) ? null : msg.expiresAt ?? null,
                    content: msg.content,
                    messageType: msg.type,
                    createdAt: msg.createdAt,
                    senderId: msg.senderId,
                    senderName: msg.sender?.displayName || msg.sender?.username || 'Unknown',
                    senderAvatar: msg.sender?.profilePictureUrl,
                    conversationId: msg.groupId,
                    groupName: msg.group?.name,
                    mediaUrl: msg.mediaUrl,
                });
            }
        }

        // r36 — Starred trade-context Messages. Rows are visible only to
        // callers whose authority matches the r36 authorizeTrade contract: a
        // participant of the message's trade, or (for tradeId-less messages)
        // a participant of its conversation.
        const tradeStarred = await listStarred(prisma, 'trade', userId, {
            where: {
                AND: [
                    { deletedAt: null },
                    {
                        OR: [
                            { trade: { OR: [{ userId }, { vendorId: userId }] } },
                            { tradeId: null, conversation: { participants: { some: { id: userId } } } },
                        ],
                    },
                ],
            },
            include: {
                sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 100,
        });

        for (const msg of tradeStarred) {
            results.push({
                id: msg.id,
                context: 'trade',
                content: msg.content,
                messageType: msg.messageType,
                createdAt: msg.createdAt,
                senderId: msg.senderId,
                senderName: msg.sender?.displayName || msg.sender?.username || 'Unknown',
                senderAvatar: msg.sender?.profilePictureUrl,
                conversationId: msg.conversationId,
                tradeId: msg.tradeId,
                mediaUrl: msg.mediaUrl,
            });
        }

        // Sort by date desc
        results.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

        return res.json({ success: true, data: await withSenderBadges(prisma, results) });
    } catch (err) {
        if (err instanceof StarsUnavailable) {
            return res.status(503).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[messageActionController] getStarredMessages failed');
        return res.status(500).json({ success: false, message: 'Failed to get starred messages' });
    }
};

// ── FORWARD MESSAGE ───────────────────────────────────────────────────────

// What a person wrote or attached can be forwarded. Everything else (transfers,
// payment proofs, bill requests, tickets, Susu and system events, and any type
// added later) is a record of something that happened in its own chat: a copy
// elsewhere would draw the same card for an event that never happened there.
const FORWARDABLE_TYPES = new Set(['TEXT', 'LINK', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER']);
const MEDIA_FILE_TYPES = new Set(['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT']);

// Trade time extensions are stored as TEXT whose content is the event's JSON
// (routes/tradeRoutes.js); the app draws a card from it.
const TRADE_EVENT_TEXT = /"type"\s*:\s*"TIME_EXTENSION_/;

// The chat columns every message model shares.
const MEDIA_COLUMNS = ['mediaUrl', 'mediaType', 'mediaMimeType', 'mediaSize', 'mediaDuration', 'mediaWaveformPeaks', 'linkPreview'];
const STICKER_COLUMNS = ['stickerAssetPath', 'stickerIsAnimated'];

// Only the values that are set: a missing one stays NULL in the new row.
const pickSet = (row, columns) => Object.fromEntries(
    columns.filter((c) => row[c] !== null && row[c] !== undefined).map((c) => [c, row[c]]),
);

/**
 * The parts of a message a forwarded copy carries, or null when the message
 * cannot be forwarded. The source's metadata is never copied: it identifies
 * transfers, tickets and bills.
 */
function forwardableCopy(msg) {
    const type = String(msg.messageType || msg.type || 'TEXT').toUpperCase();
    if (!FORWARDABLE_TYPES.has(type)) return null;
    // The server cannot read an encrypted message, so it has nothing to copy.
    if (msg.e2eeEnvelope || msg.metadata?.e2ee) return null;

    // `content` is the current text. `editedContent` holds the text from
    // before the edit, which the author replaced and must not be sent on.
    const content = msg.content || '';
    if (type === 'TEXT' && (!content.trim() || TRADE_EVENT_TEXT.test(content))) return null;
    if (type === 'LINK' && !content.trim() && !msg.mediaUrl) return null;
    if (MEDIA_FILE_TYPES.has(type) && !msg.mediaUrl) return null;
    if (type === 'STICKER' && (!knownSticker(msg.stickerAssetPath) || msg.mediaUrl)) return null;

    return { type, content, media: pickSet(msg, MEDIA_COLUMNS), sticker: pickSet(msg, STICKER_COLUMNS) };
}

const FORWARD_SENDER = { sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } };

// Runs after the copy is stored. A failure here must not answer 500: the
// sender would forward again and the chat would get the message twice.
async function announceForward(deliver) {
    try {
        await deliver();
    } catch (err) {
        logger.error({ err }, '[messageActionController] forwarded message stored, live update failed');
    }
}

/**
 * POST /api/messages/forward
 * Body: { messageId, fromContext, toContext, toConversationId }
 *
 * Forwards a message to another conversation. Contexts: 'direct' (the app
 * also calls it 'friend'), 'group', 'trade'.
 */
exports.forwardMessage = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { messageId, toConversationId } = req.body;
        const [fromContext, toContext] = [req.body.fromContext, req.body.toContext]
            .map((c) => (c === 'friend' ? 'direct' : c));
        const userId = req.user.id;

        if (!messageId || !fromContext || !toContext || !toConversationId) {
            return res.status(400).json({ success: false, message: 'Missing required fields' });
        }

        // 1. Fetch the source message (with authorization)
        let sourceMsg;
        if (fromContext === 'direct') {
            sourceMsg = await authorizeDirect(prisma, messageId, userId);
        } else if (fromContext === 'group') {
            sourceMsg = await authorizeGroup(prisma, messageId, userId);
        } else if (fromContext === 'trade') {
            sourceMsg = await authorizeTrade(prisma, messageId, userId);
        } else {
            return res.status(400).json({ success: false, message: 'Invalid source context' });
        }

        // A disappearing message past its time is gone, even before the sweep
        // deletes its row.
        const expired = sourceMsg?.expiresAt && new Date(sourceMsg.expiresAt) <= new Date();
        if (!sourceMsg || expired) {
            return res.status(404).json({ success: false, message: 'Source message not found or unauthorized' });
        }

        if (sourceMsg.deletedAt) {
            return res.status(400).json({ success: false, message: 'Cannot forward a deleted message' });
        }

        const copy = forwardableCopy(sourceMsg);
        if (!copy) {
            return res.status(400).json({
                success: false,
                code: 'MESSAGE_NOT_FORWARDABLE',
                message: 'This message cannot be forwarded',
            });
        }

        // 2. Authorize destination + create forwarded message
        const io = req.app.get('socketio');
        let forwardedMessage;
        const senderName = req.user.displayName || req.user.username || 'Unknown';

        if (toContext === 'direct') {
            // Verify the user is part of this friendship
            const friendship = await prisma.friendship.findFirst({
                where: {
                    id: toConversationId,
                    OR: [{ requesterId: userId }, { addresseeId: userId }],
                    status: 'ACCEPTED',
                },
                select: { ...friendModeFields, disappearAfterSeconds: true },
            });
            if (!friendship) {
                return res.status(403).json({ success: false, message: 'Not a participant in target conversation' });
            }

            const receiverId = friendship.requesterId === userId
                ? friendship.addresseeId
                : friendship.requesterId;
            if (await userBlocks.isBlockedBetween(prisma, userId, receiverId)) return userBlocks.refuse(res);

            if (plainWritesPaused(friendship, userId)) {
                return res.status(409).json({ success: false, code: 'E2EE_REQUIRED', message: 'Cannot forward into a private conversation.' });
            }

            forwardedMessage = await prisma.directMessage.create({
                data: {
                    friendshipId: toConversationId,
                    senderId: userId,
                    receiverId,
                    content: copy.content,
                    messageType: copy.type,
                    ...copy.media,
                    ...copy.sticker,
                    forwardedFromId: messageId,
                    forwardedFromUser: senderName,
                    status: 'sent',
                    ...expiryOf(friendship),
                },
                include: FORWARD_SENDER,
            });

            await addTeamBadges(prisma, [forwardedMessage.sender]);
            await announceForward(async () => {
                // One emit to both rooms: a receiver in both hears it once.
                if (io) {
                    io.to(`user_${receiverId}`).to(`friend_chat_${toConversationId}`)
                        .emit('friend_message', forwardedMessage);
                }
                // The chat list is ordered by updatedAt.
                await prisma.friendship.update({
                    where: { id: toConversationId }, data: { updatedAt: new Date() },
                });
            });
            // Not awaited: the answer does not wait for the push service.
            pushDirectMessage({ prisma, io, message: forwardedMessage });
        } else if (toContext === 'group') {
            // Verify membership
            const membership = await prisma.groupMember.findFirst({
                where: { groupId: toConversationId, userId, removedAt: null },
            });
            if (!membership) {
                return res.status(403).json({ success: false, message: 'Not a member of target group' });
            }

            forwardedMessage = await prisma.groupMessage.create({
                data: {
                    groupId: toConversationId,
                    senderId: userId,
                    type: copy.type,
                    content: copy.content,
                    ...copy.media,
                    ...copy.sticker,
                    metadata: { forwarded: true, forwardedFromId: messageId, forwardedFromUser: senderName, mentionsV1: [] },
                    status: 'sent',
                    ...await groupExpiry(prisma, toConversationId),
                },
                include: FORWARD_SENDER,
            });

            await addTeamBadges(prisma, [forwardedMessage.sender]);
            await announceForward(async () => {
                if (io) io.to(`group_${toConversationId}`).emit('new_group_message', forwardedMessage);
                await prisma.groupChat.update({
                    where: { id: toConversationId }, data: { updatedAt: new Date() },
                });
            });
            announceGroupActivity({ prisma, io, groupId: toConversationId, message: forwardedMessage });
            pushGroupMessage({ prisma, io, message: forwardedMessage });
        } else if (toContext === 'trade') {
            // r36 — EVERY destination requires participation. The legacy code
            // only checked trade participation when the conversation had a
            // trade; a conversation WITHOUT one (e.g. a personal
            // conversation id) skipped the check entirely and let the caller
            // write a message into ANY conversation by id.
            const conversation = await prisma.conversation.findUnique({
                where: { id: toConversationId },
                include: { trade: true, participants: { select: { id: true } } },
            });
            if (!conversation) {
                return res.status(404).json({ success: false, message: 'Target conversation not found' });
            }

            if (conversation.trade) {
                if (conversation.trade.userId !== userId && conversation.trade.vendorId !== userId) {
                    return res.status(403).json({ success: false, message: 'Not a participant in target trade' });
                }
            } else {
                const isParticipant = conversation.participants.some((p) => p.id === userId);
                if (!isParticipant) {
                    return res.status(403).json({ success: false, message: 'Not a participant in target conversation' });
                }
                const other = conversation.type === 'PERSONAL' && conversation.participants.find((p) => p.id !== userId);
                if (other && await userBlocks.isBlockedBetween(prisma, userId, other.id)) return userBlocks.refuse(res);
            }

            // Trade and business chats take no stickers, and a Message row
            // has no column for the picture in any conversation.
            if (copy.type === 'STICKER') {
                return res.status(400).json({ success: false, ...STICKER_REFUSAL });
            }

            forwardedMessage = await prisma.message.create({
                data: {
                    conversationId: toConversationId,
                    senderId: userId,
                    tradeId: conversation.tradeId || null,
                    content: copy.content,
                    messageType: copy.type,
                    ...copy.media,
                    status: 'sent',
                },
            });

            if (io) {
                io.to(`conversation:${toConversationId}`).emit('message:new', forwardedMessage);
            }
        } else {
            return res.status(400).json({ success: false, message: 'Invalid destination context' });
        }

        return res.json({ success: true, data: forwardedMessage });
    } catch (err) {
        logger.error({ err }, '[messageActionController] forwardMessage failed');
        return res.status(500).json({ success: false, message: 'Failed to forward message' });
    }
};
