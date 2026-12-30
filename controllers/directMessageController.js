const transactionRecords = require('../services/chat/transactionRecords');
// controllers/directMessageController.js
// =============================================================================
// AZAMAN V3 — DIRECT MESSAGING CONTROLLER
//
// Handles sending/receiving messages between friends. Messages are stored in
// the DirectMessage model (separate from the trade chat Conversation/Message
// system). Real-time delivery via Socket.IO + FCM for offline users.
// =============================================================================

const { readMediaDimensions, withMediaDimensions } = require('../services/chat/mediaDimensions');
const logger = require('../src/config/logger');
const { checkOrdinaryMessage } = require('../services/ordinaryChatMessage');
const { withOwnStars } = require('../services/messageStarService');
const { visibleMessage, withCurrentQuotes } = require('../services/chat/messageView');
const { friendModeFields, plainWritesPaused, approvalPending } = require('../services/chat/friendWriteMode');
const userBlocks = require('../services/userBlockService');
const privacy = require('../services/privacyChoices');
const { teamBadgeOf, teamBadgesFor, addTeamBadges } = require('../services/teamBadgeService');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('../services/chat/sendOnce');
const { WITH_SENDER, friendMessagePayload, deliverFriendMessage } = require('../services/chat/friendMessageDelivery');
const { withStoryPictures } = require('../services/chat/storyReplies');
const { previewFor } = require('../services/messagePreview');
const messageActs = require('../services/chat/messageActs');
const { expiryOf } = require('../services/chat/disappearing');
const { withDirectDelivery } = require('../services/chat/directDelivery');
const { personName } = require('../services/names/personName');

// =============================================================================
// 1. GET MESSAGES — Paginated message history for a friendship
//
// GET /api/friends/chat/:friendshipId/messages?page=1&limit=50
// =============================================================================
exports.getMessages = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const { friendshipId } = req.params;
        const userId = req.user.id;
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
        const skip = (page - 1) * limit;

        // Verify the user is part of this friendship
        const friendship = await prisma.friendship.findUnique({
            where: { id: friendshipId },
            select: { ...friendModeFields, status: true, disappearAfterSeconds: true }
        });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Conversation not found.' });
        }

        if (friendship.requesterId !== userId && friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'Not authorized to view this conversation.' });
        }

        if (friendship.status !== 'ACCEPTED') {
            return res.status(403).json({ success: false, message: 'You can only chat with accepted friends.' });
        }

        // The other friend's public face, so the thread header shows their
        // photo (the app read result.friend, which this route never sent).
        const friendId = friendship.requesterId === userId ? friendship.addresseeId : friendship.requesterId;
        const records = req.query.view === 'transactions';
        const where = records
            ? { friendshipId, deletedAt: null, messageType: { in: transactionRecords.direct } }
            : { friendshipId };
        const [messages, total, friend] = await Promise.all([
            prisma.directMessage.findMany({
                where,
                include: {
                    sender: {
                        select: { id: true, username: true, displayName: true, profilePictureUrl: true }
                    }
                },
                orderBy: records ? [{ createdAt: 'desc' }, { id: 'desc' }] : { createdAt: 'desc' },
                skip,
                take: limit
            }),
            prisma.directMessage.count({ where }),
            // The header face is decoration: if it cannot be read, the
            // thread still opens and the header shows initials.
            Promise.resolve()
                .then(() => prisma.user.findUnique({
                    where: { id: friendId },
                    select: { id: true, username: true, displayName: true, profilePictureUrl: true, azamanId: true }
                }))
                .catch(() => null)
        ]);

        // Reverse so messages are in chronological order for the client
        await addTeamBadges(prisma, [friend, ...messages.map((m) => m.sender)]);
        const marked = await withDirectDelivery(prisma, userId, friendId, messages.reverse());
        const own = await privacy.withReadMarks(
            prisma, userId, friendId, await withOwnStars(prisma, 'direct', userId, marked)
        );
        const quoted = await withCurrentQuotes(
            prisma.directMessage, { friendshipId }, own.map(visibleMessage)
        );
        const chronological = await withStoryPictures(prisma, userId, quoted);

        return res.status(200).json({
            success: true,
            messages: chronological,
            encryptionRequired: friendship.encryptionRequired === true,
            // The first person to approve should not resume plaintext on a
            // cold start while the other device is still being confirmed.
            encryptionPending: approvalPending(friendship, userId),
            ...(records ? { view: 'transactions' } : {}),
            friend: friend || null,
            disappearAfterSeconds: friendship.disappearAfterSeconds ?? null,
            total,
            page,
            limit,
            hasMore: skip + limit < total
        });

    } catch (error) {
        logger.error({ err: error }, '[getMessages] error');
        return res.status(500).json({ success: false, message: 'Failed to fetch messages.' });
    }
};

// =============================================================================
// 2. SEND MESSAGE — Send a text or rich-media message to a friend
//
// POST /api/friends/chat/:friendshipId/messages
// Body: {
//   content,                      // optional for media-only messages
//   messageType?,                 // TEXT | IMAGE | VIDEO | DOCUMENT | AUDIO | LINK | STICKER
//                                 // Transfer, bill, ticket and system cards are written by the
//                                 // server only (services/ordinaryChatMessage.js); a metadata
//                                 // field is ignored.
//   // Phase UI-3 (2026-05-26) media fields — required when messageType is media-typed
//   mediaUrl?, mediaType?, mediaMimeType?, mediaSize?,
//   mediaDuration?, mediaWaveformPeaks?, linkPreview?
//   mediaWidth?, mediaHeight? (photo/video pixels, kept under metadata.media)
//   // B-4 (2026-06-28) reply-to + sticker fields
//   replyToId?, replyToText?, replyToSenderName?
//   stickerAssetPath?, stickerIsAnimated?,
//   localId?                      // the client's own id for this message. Sending it again answers
//                                 // with the first message (services/chat/sendOnce.js).
// }
// =============================================================================
exports.sendMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    const linkPreviewService = req.app.get('linkPreviewService');

    try {
        const { friendshipId } = req.params;
        const userId = req.user.id;
        if (Object.hasOwn(req.body, 'e2ee')) {
            const { status, body } = await require('../services/e2ee/friendRelay').relay({
                prisma, io, userId, friendshipId, body: req.body,
            });
            return res.status(status).json(body);
        }
        const {
            content,
            messageType,
            mediaUrl,
            mediaType,
            mediaMimeType,
            mediaSize,
            mediaDuration,
            mediaWaveformPeaks,
            linkPreview,
            mediaWidth,
            mediaHeight,
            // B-4 reply-to + sticker
            replyToId,
            replyToText,
            replyToSenderName,
            stickerAssetPath,
            stickerIsAnimated
        } = req.body;

        const key = readLocalId(req.body.localId);
        if (!key.ok) return res.status(400).json({ success: false, ...LOCAL_ID_REFUSAL });

        const checked = checkOrdinaryMessage({ type: messageType, content, mediaUrl, stickerAssetPath });
        if (!checked.ok) {
            return res.status(400).json({ success: false, code: checked.code, message: checked.message });
        }
        const finalType = checked.type;
        const isMedia = ['IMAGE', 'VIDEO', 'DOCUMENT', 'AUDIO', 'LINK'].includes(finalType);
        const isSticker = finalType === 'STICKER';

        // Validation: text messages need content; media messages need a mediaUrl;
        // sticker needs stickerAssetPath (checked above).
        if (!isMedia && !isSticker && (!content || content.trim().length === 0)) {
            return res.status(400).json({ success: false, message: 'Message content is required.' });
        }
        if (isMedia && !mediaUrl) {
            return res.status(400).json({ success: false, message: 'mediaUrl required for media messages.' });
        }

        // Verify friendship exists and user is a participant
        const friendship = await prisma.friendship.findUnique({
            where: { id: friendshipId },
            select: { ...friendModeFields, status: true, disappearAfterSeconds: true }
        });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Conversation not found.' });
        }

        if (friendship.requesterId !== userId && friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        if (friendship.status !== 'ACCEPTED') {
            return res.status(403).json({ success: false, message: 'You can only chat with accepted friends.' });
        }

        const receiverId = friendship.requesterId === userId
            ? friendship.addresseeId
            : friendship.requesterId;

        if (plainWritesPaused(friendship, userId)) {
            return res.status(409).json({ success: false, code: 'E2EE_REQUIRED', message: 'Use a verified device to send private messages.' });
        }

        // A repeated send gets the first message and goes no further.
        const answerRepeat = async (stored) => {
            await addTeamBadges(prisma, [stored.sender]);
            const [message] = await privacy.withReadMarks(prisma, userId, receiverId, [stored]);
            return res.status(201).json({ success: true, message: friendMessagePayload(visibleMessage(message)) });
        };

        const once = {
            scope: { friendshipId, senderId: userId }, localId: key.localId,
            include: WITH_SENDER
        };
        const sent = await findSent(prisma.directMessage, once);
        if (sent) return await answerRepeat(sent);

        if (await userBlocks.isBlockedBetween(prisma, userId, receiverId)) return userBlocks.refuse(res);

        // The card under a link is made here, not by the sender's phone. None is
        // stored when the page cannot be read, and the bubble shows a plain link.
        const resolvedLinkPreview = await previewFor(prisma, { type: finalType, content, mediaUrl, linkPreview }, linkPreviewService);

        // Create the message
        const mediaDims = readMediaDimensions(mediaWidth, mediaHeight);
        const { message, repeated } = await createOnce(prisma.directMessage, {
            ...once,
            data: {
                receiverId,
                content: (content || '').trim(),
                messageType: finalType,
                mediaUrl: mediaUrl || null,
                mediaType: mediaType || null,
                mediaMimeType: mediaMimeType || null,
                mediaSize: typeof mediaSize === 'number' ? mediaSize : null,
                mediaDuration: typeof mediaDuration === 'number' ? mediaDuration : null,
                mediaWaveformPeaks: Array.isArray(mediaWaveformPeaks) ? mediaWaveformPeaks : null,
                linkPreview: resolvedLinkPreview,
                ...(mediaDims ? { metadata: withMediaDimensions(null, mediaDims) } : {}),
                // B-4 reply-to + sticker
                replyToId: replyToId || null,
                replyToText: replyToText || null,
                replyToSenderName: replyToSenderName || null,
                stickerAssetPath: stickerAssetPath || null,
                stickerIsAnimated: stickerIsAnimated === true ? true : null,
                ...expiryOf(friendship)
            }
        });
        if (repeated) return await answerRepeat(message);
        await addTeamBadges(prisma, [message.sender]);

        const payload = await deliverFriendMessage({
            prisma, io, message,
        });

        return res.status(201).json({
            success: true,
            message: payload
        });

    } catch (error) {
        logger.error({ err: error }, '[sendMessage] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 3. MARK MESSAGES AS READ — Mark all unread messages in a conversation as read
//
// PUT /api/friends/chat/:friendshipId/read
// =============================================================================
exports.markAsRead = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const { friendshipId } = req.params;
        const userId = req.user.id;

        // Verify participation
        const friendship = await prisma.friendship.findUnique({
            where: { id: friendshipId },
            select: { requesterId: true, addresseeId: true }
        });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Conversation not found.' });
        }

        if (friendship.requesterId !== userId && friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        // Mark all messages sent TO the current user as read
        const updated = await prisma.directMessage.updateMany({
            where: {
                friendshipId,
                receiverId: userId,
                isRead: false
            },
            data: { isRead: true }
        });

        // Notify the other party that messages were read (read receipts)
        const otherUserId = friendship.requesterId === userId
            ? friendship.addresseeId
            : friendship.requesterId;

        if (io && updated.count > 0 && await userBlocks.signalsAllowed(prisma, userId, otherUserId)
            && await privacy.readMarksShown(prisma, userId, otherUserId)) {
            io.to(`user_${otherUserId}`).emit('friend_messages_read', {
                friendshipId,
                readBy: userId,
                count: updated.count
            });
        }

        return res.status(200).json({
            success: true,
            message: `${updated.count} messages marked as read.`,
            count: updated.count
        });

    } catch (error) {
        logger.error({ err: error }, '[markAsRead] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 4. GET UNREAD COUNT — Total unread messages across all friend chats
//
// GET /api/friends/chat/unread-count
// =============================================================================
exports.getUnreadCount = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;

        const count = await prisma.directMessage.count({
            where: {
                receiverId: userId,
                isRead: false
            }
        });

        return res.status(200).json({
            success: true,
            unreadCount: count
        });

    } catch (error) {
        logger.error({ err: error }, '[getUnreadCount] error');
        return res.status(500).json({ success: false, message: 'Failed to get unread count.' });
    }
};

// =============================================================================
// 5. GET CONVERSATION INFO — Metadata about a specific friendship chat
//
// GET /api/friends/chat/:friendshipId/info
// =============================================================================
exports.getConversationInfo = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const { friendshipId } = req.params;
        const userId = req.user.id;

        const friendship = await prisma.friendship.findUnique({
            where: { id: friendshipId },
            include: {
                requester: {
                    select: {
                        id: true,
                        username: true,
                        displayName: true,
                        profilePictureUrl: true,
                        tradesCompleted: true,
                        completionRate: true,
                        kycStatus: true,
                        loyaltyTier: true
                    }
                },
                addressee: {
                    select: {
                        id: true,
                        username: true,
                        displayName: true,
                        profilePictureUrl: true,
                        tradesCompleted: true,
                        completionRate: true,
                        kycStatus: true,
                        loyaltyTier: true
                    }
                }
            }
        });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Conversation not found.' });
        }

        if (friendship.requesterId !== userId && friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        const friend = friendship.requesterId === userId
            ? friendship.addressee
            : friendship.requester;

        await addTeamBadges(prisma, [friend]);

        // Get pending transfer requests in this conversation
        const pendingTransfers = await prisma.peerTransfer.findMany({
            where: {
                friendshipId,
                status: 'PENDING'
            },
            orderBy: { createdAt: 'desc' }
        });

        return res.status(200).json({
            success: true,
            conversation: {
                friendshipId: friendship.id,
                status: friendship.status,
                friendSince: friendship.createdAt,
                friend: {
                    ...friend,
                    isVerified: friend.kycStatus === 'VERIFIED'
                },
                pendingTransfers
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[getConversationInfo] error');
        return res.status(500).json({ success: false, message: 'Failed to get conversation info.' });
    }
};

// =============================================================================
// 6. EDIT MESSAGE (Premium)
// PUT /api/friends/chat/messages/:id/edit
// =============================================================================
exports.editMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { id } = req.params;
        const { newContent } = req.body;
        const userId = req.user.id;

        const msg = await prisma.directMessage.findUnique({
            where: { id }, include: { friendship: { select: friendModeFields } },
        });
        if (!msg || msg.senderId !== userId) return res.status(403).json({ error: 'Unauthorized' });

        if (msg.deletedAt || (msg.expiresAt && new Date(msg.expiresAt) <= new Date())) {
            return res.status(409).json({ error: 'This message is no longer available.' });
        }
        if (typeof newContent !== 'string' || !newContent.trim()) return res.status(400).json({ error: 'Enter a message.' });
        if (plainWritesPaused(msg.friendship, userId)) {
            return res.status(409).json({ success: false, code: 'E2EE_REQUIRED', message: 'Private conversations cannot be edited here.' });
        }
        // 15 minute limit
        const age = Date.now() - new Date(msg.createdAt).getTime();
        if (age > 15 * 60 * 1000) return res.status(400).json({ error: 'Time limit exceeded' });
        if (messageActs.editRefusal(msg, msg.messageType, newContent.trim())) return res.status(409).json({ error: 'This message cannot be edited.' });
        // An edit puts new words in front of the other person.
        if (await userBlocks.isBlockedBetween(prisma, userId, msg.receiverId)) return userBlocks.refuse(res);

        // Read before the write, so a failed lookup cannot fail a stored edit.
        const [{ isStarred }] = await withOwnStars(prisma, 'direct', userId, [msg]);
        const updated = await prisma.directMessage.update({
            where: { id },
            data: { content: newContent.trim(), editedAt: new Date(), editedContent: msg.content }
        });
        try {
            req.app.get('socketio')?.to(messageActs.friendRooms(msg)).emit('message_edited', {
                messageId: id, newContent: updated.content, editedAt: updated.editedAt, context: 'friend'
            });
        } catch (error) {
            logger.warn({ err: error }, 'Could not announce message edit');
        }
        const [message] = await privacy.withReadMarks(prisma, userId, msg.receiverId, [{ ...updated, isStarred }]);
        res.json({ success: true, message: visibleMessage(message) });
    } catch (error) { res.status(500).json({ error: 'Server error' }); }
};

// =============================================================================
// 7. DELETE MESSAGE (Premium - Soft Delete)
// DELETE /api/friends/chat/messages/:id
// =============================================================================
exports.deleteMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { id } = req.params;
        const userId = req.user.id;

        const msg = await prisma.directMessage.findUnique({ where: { id } });
        if (!msg || msg.senderId !== userId) return res.status(403).json({ error: 'Unauthorized' });

        if (transactionRecords.isRecord(msg)) {
            return res.status(409).json({ success: false, message: 'Transaction records stay in this chat.' });
        }

        const [{ isStarred }] = await withOwnStars(prisma, 'direct', userId, [msg]);
        const updated = await prisma.directMessage.update({
            where: { id },
            data: { deletedAt: new Date() }
        });
        try {
            req.app.get('socketio')?.to(messageActs.friendRooms(msg)).emit('message_deleted', {
                messageId: id, deletedAt: updated.deletedAt, context: 'friend'
            });
        } catch (error) {
            logger.warn({ err: error }, 'Could not announce message delete');
        }
        const [message] = await privacy.withReadMarks(prisma, userId, msg.receiverId, [{ ...updated, isStarred }]);
        res.json({ success: true, message: visibleMessage(message) });
    } catch (error) { res.status(500).json({ error: 'Server error' }); }
};

// =============================================================================
// 8. REACT TO MESSAGE (Premium)
// POST /api/friends/chat/messages/:id/react
// =============================================================================
exports.reactToMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        // The same act as from the live connection: the same eight signs, only
        // the two people in the chat, never on a message that is gone.
        let reactions;
        const done = await messageActs.react(
            { prisma, io: req.app.get('socketio'), reacted: (now) => { reactions = now; } }, req.user.id,
            { messageId: req.params.id, emoji: req.body?.emoji, context: 'friend' });
        if (done.ok) return res.json({ success: true, reactions });
        if (done.reason === 'invalid') return res.status(400).json({ success: false, message: 'Choose one of the reactions.' });
        if (done.reason === userBlocks.socketRefusal().reason) return userBlocks.refuse(res);
        return res.status(404).json({ error: 'Not found' });
    } catch (error) {
        logger.error({ err: error }, '[reactToMessage] error');
        return res.status(500).json({ error: 'Server error' });
    }
};

// =============================================================================
// 9. GET CONVERSATIONS — List all friend conversations with last message + unread
//
// GET /api/friends/chat/conversations
// =============================================================================
exports.getConversations = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;

        // Find all accepted friendships for this user
        const friendships = await prisma.friendship.findMany({
            where: {
                status: 'ACCEPTED',
                OR: [
                    { requesterId: userId },
                    { addresseeId: userId }
                ]
            },
            select: {
                id: true,
                requesterId: true,
                addresseeId: true,
                updatedAt: true,
                localNicknames: true,
                requester: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                addressee: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
            },
            orderBy: { updatedAt: 'desc' }
        });

        if (!friendships.length) {
            return res.status(200).json({ success: true, chats: [] });
        }

        const badges = await teamBadgesFor(
            prisma, friendships.map(f => (f.requesterId === userId ? f.addresseeId : f.requesterId))
        );

        // For each friendship, get the last message and unread count
        const chatsWithMeta = await Promise.all(
            friendships.map(async (f) => {
                const otherUser = f.requesterId === userId ? f.addressee : f.requester;

                // Get last message
                const lastMsg = await prisma.directMessage.findFirst({
                    where: { friendshipId: f.id, deletedAt: null },
                    orderBy: { createdAt: 'desc' },
                    select: {
                        content: true,
                        messageType: true,
                        createdAt: true,
                        senderId: true,
                        mediaUrl: true
                    }
                });

                // Get unread count
                const unreadCount = await prisma.directMessage.count({
                    where: {
                        friendshipId: f.id,
                        receiverId: userId,
                        isRead: false,
                        deletedAt: null
                    }
                });

                // Resolve nickname if set
                const nicknames = f.localNicknames || {};
                const nickname = nicknames[String(userId)] || null;

                return {
                    id: f.id,
                    contactId: String(otherUser.id),
                    contactAzamanId: otherUser.username,
                    contactName: nickname || personName(otherUser),
                    contactAvatar: otherUser.profilePictureUrl,
                    teamBadge: badges.get(otherUser.id) || null,
                    lastMessage: lastMsg ? lastMsg.content : null,
                    lastMessageType: lastMsg ? lastMsg.messageType : null,
                    lastMessageTime: lastMsg ? lastMsg.createdAt : null,
                    unreadCount
                };
            })
        );

        return res.status(200).json({ success: true, chats: chatsWithMeta });
    } catch (error) {
        logger.error({ err: error }, '[getConversations] error');
        return res.status(500).json({ success: false, message: 'Failed to fetch conversations.' });
    }
};

// =============================================================================
// 10. START CONVERSATION — Find or start a conversation by Azaman ID (username)
//
// POST /api/friends/chat/start
// Body: { azamanId } — the username of the user to chat with
// =============================================================================
exports.startConversation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { azamanId } = req.body;

        if (!azamanId || typeof azamanId !== 'string' || azamanId.trim().length === 0) {
            return res.status(400).json({ success: false, message: 'Azaman ID is required.' });
        }

        const trimmedId = azamanId.trim();

        // Find the target user by username
        const targetUser = await prisma.user.findUnique({
            where: { username: trimmedId },
            select: { id: true, username: true, displayName: true, profilePictureUrl: true }
        });

        if (!targetUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (targetUser.id === userId) {
            return res.status(400).json({ success: false, message: 'You cannot start a chat with yourself.' });
        }

        // Find an accepted friendship between the current user and the target user
        const friendship = await prisma.friendship.findFirst({
            where: {
                status: 'ACCEPTED',
                OR: [
                    { requesterId: userId, addresseeId: targetUser.id },
                    { requesterId: targetUser.id, addresseeId: userId }
                ]
            },
            select: { id: true, localNicknames: true }
        });

        if (!friendship && await userBlocks.isBlockedBetween(prisma, userId, targetUser.id)) {
            // As in people search: the person is not there.
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (!friendship) {
            return res.status(403).json({
                success: false,
                message: 'You can only chat with friends. Send a friend request first.',
                userId: targetUser.id,
                username: targetUser.username
            });
        }

        // Resolve nickname if set
        const nicknames = friendship.localNicknames || {};
        const nickname = nicknames[String(userId)] || null;

        return res.status(200).json({
            success: true,
            chatId: friendship.id,
            contactId: String(targetUser.id),
            contactName: nickname || personName(targetUser),
            contactAzamanId: targetUser.username,
            teamBadge: await teamBadgeOf(prisma, targetUser.id)
        });
    } catch (error) {
        logger.error({ err: error }, '[startConversation] error');
        return res.status(500).json({ success: false, message: 'Failed to start conversation.' });
    }
};


// ── PATCH /api/friends/chat/messages/:messageId/link-preview ──────────────
// Persists a link preview to a direct message (called by Flutter after async
// OG metadata fetch). Non-critical — failures are logged, not 500'd.
exports.updateLinkPreview = async (req, res) => {
    try {
        const { messageId } = req.params;
        const { linkPreview } = req.body;

        if (!messageId) {
            return res.status(400).json({ message: 'messageId is required' });
        }
        if (!linkPreview || typeof linkPreview !== 'object') {
            return res.status(400).json({ message: 'linkPreview object is required' });
        }

        // Find the message and verify ownership
        const message = await req.prisma.directMessage.findUnique({
            where: { id: messageId },
            select: {
                id: true, senderId: true, receiverId: true, messageType: true, content: true, mediaUrl: true,
                friendship: { select: friendModeFields },
            },
        });

        if (!message) {
            return res.status(404).json({ message: 'Message not found' });
        }

        // Only the sender can update the link preview
        if (message.senderId !== req.user.id) {
            return res.status(403).json({ message: 'Not authorized to update this message' });
        }
        if (await userBlocks.isBlockedBetween(req.prisma, message.senderId, message.receiverId)) return userBlocks.refuse(res);

        if (plainWritesPaused(message.friendship, req.user.id)) {
            return res.status(409).json({ success: false, code: 'E2EE_REQUIRED', message: 'Private chats cannot add link previews.' });
        }

        // What the phone sent only says that a card is wanted.
        const made = await previewFor(req.prisma, {
            type: message.messageType, content: message.content, mediaUrl: message.mediaUrl, linkPreview,
        }, req.app.get('linkPreviewService'));
        if (made) await req.prisma.directMessage.update({ where: { id: messageId }, data: { linkPreview: made } });

        return res.json({ message: 'Link preview updated', linkPreview: made });
    } catch (err) {
        logger.error('updateLinkPreview error:', err.message);
        return res.status(500).json({ message: 'Failed to update link preview' });
    }
};
