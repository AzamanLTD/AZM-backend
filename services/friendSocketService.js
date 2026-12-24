// services/friendSocketService.js
// =============================================================================
// AZAMAN V3 — FRIEND SOCKET SERVICE
//
// Handles real-time socket events for the social friend system:
//   - join_friend_chat: Join a friendship-specific chat room
//   - send_friend_message: Real-time message in friend chat
//   - typing_friend: Typing indicators for friend chat
//   - friend_online_status: Track online presence for friends
//
// Room naming contract:
//   Friend chat room: friend_chat_${friendshipId}
//   User inbox:       user_${userId} (shared with existing system)
// =============================================================================

const { readMediaDimensions, withMediaDimensions } = require('./chat/mediaDimensions');
const logger = require('../src/config/logger');
const { sendPushNotification } = require('../utils/firebaseService');
const { mutedUserIds } = require('./chatPreferenceService');
const userBlocks = require('./userBlockService');
const privacy = require('./privacyChoices');
const { addTeamBadges } = require('./teamBadgeService');
const { ordinaryType, checkOrdinaryMessage } = require('./ordinaryChatMessage');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('./chat/sendOnce');
const crypto = require('crypto');

const WITH_SENDER = { sender: { select: { id: true, username: true, profilePictureUrl: true } } };

class FriendSocketService {
    constructor(io, prisma) {
        this.io = io;
        this.prisma = prisma;
    }

    registerHandlers(socket) {
        // Who is acting is the verified socket user, never a userId or
        // senderId in the payload. The user's own user_<id> room is joined
        // on connect (src/sockets/connectionHandler.js).
        const authedId = socket.user && socket.user.id;

        // ── 1. JOIN FRIEND CHAT ROOM ────────────────────────────────────────
        socket.on('join_friend_chat', async (data) => {
            try {
                const { friendshipId } = data || {};
                const userId = authedId;
                if (!friendshipId || !userId) return;

                // Verify user is part of this friendship
                const friendship = await this.prisma.friendship.findUnique({
                    where: { id: friendshipId },
                    select: { requesterId: true, addresseeId: true, status: true }
                });

                if (!friendship) {
                    socket.emit('friend_chat_error', { reason: 'friendship_not_found' });
                    return;
                }

                const parsedUserId = parseInt(userId);
                if (friendship.requesterId !== parsedUserId && friendship.addresseeId !== parsedUserId) {
                    socket.emit('friend_chat_error', { reason: 'not_participant' });
                    return;
                }

                if (friendship.status !== 'ACCEPTED') {
                    socket.emit('friend_chat_error', { reason: 'not_accepted' });
                    return;
                }

                const room = `friend_chat_${friendshipId}`;
                socket.join(room);

                logger.info(`👥 ${socket.id} → friend chat room ${room}`);

                socket.emit('friend_chat_joined', {
                    friendshipId,
                    room
                });

                // Notify the other person that this user is now in the chat
                const otherUserId = friendship.requesterId === parsedUserId
                    ? friendship.addresseeId
                    : friendship.requesterId;

                if (await userBlocks.signalsAllowed(this.prisma, parsedUserId, otherUserId)) {
                    socket.to(room).emit('friend_online_in_chat', {
                        userId: parsedUserId,
                        friendshipId
                    });
                }

            } catch (err) {
                logger.error({ err: err }, 'join_friend_chat error');
                socket.emit('friend_chat_error', { reason: 'server_error' });
            }
        });


        // ── 2. LEAVE FRIEND CHAT ROOM ───────────────────────────────────────
        socket.on('leave_friend_chat', async (data) => {
            const { friendshipId } = data || {};
            const userId = authedId;
            if (!friendshipId) return;

            const room = `friend_chat_${friendshipId}`;
            // Only someone who was in the chat room announces leaving it.
            if (!socket.rooms || !socket.rooms.has(room)) return;
            socket.leave(room);
            logger.info(`👥 ${socket.id} left friend chat room ${room}`);

            // Notify other party
            if (!(await userBlocks.chatSignalsAllowed(this.prisma, 'friend', friendshipId))) return;
            socket.to(room).emit('friend_offline_in_chat', {
                userId: parseInt(userId),
                friendshipId
            });
        });

        // ── 3. SEND FRIEND MESSAGE (Socket path) ───────────────────────────
        // The authoritative path is POST /api/friends/chat/:friendshipId/messages.
        // This socket handler provides real-time delivery for clients that want
        // immediate optimistic updates.
        socket.on('send_friend_message', async (data) => {
            data = data || {};
            try {
                const { friendshipId, content, messageType, tempId, disappearAfterSeconds } = data;
                const senderId = authedId;
                if (!friendshipId || !senderId || !content) return;

                // Only the type is checked: this older event has no media
                // fields, so a picture arrives as its address in `content`.
                const finalType = ordinaryType(messageType);
                if (!finalType || typeof content !== 'string') {
                    socket.emit('friend_message_error', {
                        reason: finalType ? 'INVALID_MESSAGE' : 'MESSAGE_TYPE_NOT_ALLOWED',
                        tempId: tempId || null
                    });
                    return;
                }

                // This older event calls the localId `tempId`. It was never
                // stored, so one that cannot be used is left out, not refused.
                const { localId } = readLocalId(tempId);

                const parsedSenderId = parseInt(senderId);

                // Verify friendship
                const friendship = await this.prisma.friendship.findUnique({
                    where: { id: friendshipId },
                    select: { requesterId: true, addresseeId: true, status: true }
                });

                if (!friendship || friendship.status !== 'ACCEPTED') {
                    socket.emit('friend_chat_error', { reason: 'invalid_friendship', tempId });
                    return;
                }

                if (friendship.requesterId !== parsedSenderId && friendship.addresseeId !== parsedSenderId) {
                    socket.emit('friend_chat_error', { reason: 'not_participant', tempId });
                    return;
                }

                const receiverId = friendship.requesterId === parsedSenderId
                    ? friendship.addresseeId
                    : friendship.requesterId;

                // Tells the sender the message is stored. A repeated send gets
                // the first message's answer and goes no further.
                const acknowledge = (stored) => socket.emit('friend_message_saved', {
                    id: stored.id,
                    tempId: tempId || null,
                    friendshipId,
                    createdAt: stored.createdAt
                });
                const once = { scope: { friendshipId, senderId: parsedSenderId }, localId, include: WITH_SENDER };
                const sent = await findSent(this.prisma.directMessage, once);
                if (sent) {
                    acknowledge(sent);
                    return;
                }

                if (await userBlocks.isBlockedBetween(this.prisma, parsedSenderId, receiverId)) {
                    socket.emit('friend_message_error', userBlocks.socketRefusal({ tempId: tempId || null }));
                    return;
                }

                // Persist message
                const expiresAt = disappearAfterSeconds
                    ? new Date(Date.now() + disappearAfterSeconds * 1000)
                    : null;

                const { message, repeated } = await createOnce(this.prisma.directMessage, {
                    ...once,
                    data: {
                        receiverId,
                        content: content.trim(),
                        messageType: finalType,
                        disappearAfterSeconds: disappearAfterSeconds || null,
                        expiresAt,
                    }
                });
                if (repeated) {
                    acknowledge(message);
                    return;
                }

                // Update friendship timestamp
                await this.prisma.friendship.update({
                    where: { id: friendshipId },
                    data: { updatedAt: new Date() }
                });

                await addTeamBadges(this.prisma, [message.sender]);
                const payload = {
                    id: message.id,
                    friendshipId,
                    sender: message.sender,
                    senderId: message.senderId,
                    receiverId: message.receiverId,
                    content: message.content,
                    messageType: message.messageType,
                    metadata: message.metadata,
                    isRead: false,
                    createdAt: message.createdAt,
                    localId: message.localId,
                    tempId: tempId || null,
                    disappearAfterSeconds: disappearAfterSeconds || null,
                    expiresAt: expiresAt,
                };

                // Broadcast to friend chat room
                const room = `friend_chat_${friendshipId}`;
                this.io.to(room).emit('friend_message', payload);

                // Also emit to user room (for notification badge updates)
                this.io.to(`user_${receiverId}`).emit('friend_message', payload);

                // Sender acknowledgment
                acknowledge(message);


                // FCM push if offline
                try {
                    const receiverSockets = await this.io.in(`user_${receiverId}`).allSockets();
                    // No push to a receiver who muted this chat (2026-12-08).
                    if (receiverSockets.size === 0
                        && !(await mutedUserIds(this.prisma, { friendshipId }, [receiverId])).has(receiverId)) {
                        const receiver = await this.prisma.user.findUnique({
                            where: { id: receiverId },
                            select: { fcmToken: true }
                        });
                        if (receiver?.fcmToken) {
                            await sendPushNotification(
                                receiver.fcmToken,
                                `Message from ${message.sender.username}`,
                                content.substring(0, 100),
                                {
                                    type: 'FRIEND_CHAT',
                                    friendshipId,
                                    senderId: String(parsedSenderId),
                                    route: `/friends/chat/${friendshipId}`
                                }
                            );
                        }
                    }
                } catch (pushErr) {
                    logger.error({ err: pushErr }, '[FriendSocket] FCM push error');
                }

            } catch (err) {
                logger.error({ err: err }, 'send_friend_message error');
                socket.emit('friend_message_error', {
                    reason: 'server_error',
                    detail: err.message,
                    tempId: data.tempId || null
                });
            }
        });

        // ── 3.5 SEND FRIEND MESSAGE V2 (Premium) ───────────────────────────
        socket.on('send_friend_message_v2', async (data) => {
            data = data || {};
            try {
                const {
                    friendshipId, content, type, messageType, localId,
                    replyToId, replyToText, replyToSenderName,
                    mediaUrl, mediaType, mediaMimeType, mediaSize,
                    mediaDuration, mediaWaveformPeaks, linkPreview, mediaWidth, mediaHeight,
                    stickerAssetPath, stickerIsAnimated, disappearAfterSeconds
                } = data;
                const senderId = authedId;
                if (!friendshipId || !senderId) return;

                const key = readLocalId(localId);
                if (!key.ok) {
                    return socket.emit('message_error', { reason: LOCAL_ID_REFUSAL.code, localId });
                }

                // The app names the type `messageType` here; older clients say `type`.
                const checked = checkOrdinaryMessage({ type: type || messageType, content, mediaUrl, stickerAssetPath });
                if (!checked.ok) {
                    return socket.emit('message_error', { reason: checked.code, localId });
                }

                const friendship = await this.prisma.friendship.findUnique({
                    where: { id: friendshipId },
                    include: { requester: true, addressee: true }
                });
                if (!friendship) return socket.emit('friend_error', { reason: 'not_found', localId });
                if (friendship.status !== 'ACCEPTED') {
                    return socket.emit('friend_error', { reason: 'not_friends', localId });
                }
                // Only the two friends write in their chat.
                if (friendship.requesterId !== parseInt(senderId) && friendship.addresseeId !== parseInt(senderId)) {
                    return socket.emit('friend_error', { reason: 'not_participant', localId });
                }

                const receiverId = friendship.requesterId === parseInt(senderId)
                    ? friendship.addresseeId : friendship.requesterId;

                // Read from the stored row, so a repeated send is answered with
                // the first message in the same shape.
                const payloadOf = (stored) => ({
                    id: stored.id, localId: stored.localId,
                    friendshipId, senderId: parseInt(senderId),
                    senderUsername: stored.sender?.username,
                    senderAvatar: stored.sender?.profilePictureUrl,
                    senderTeamBadge: stored.sender?.teamBadge ?? null,
                    messageType: stored.messageType, content: stored.content,
                    createdAt: stored.createdAt, status: 'sent',
                    replyToId: stored.replyToId, replyToText: stored.replyToText,
                    replyToSenderName: stored.replyToSenderName,
                    mediaUrl: stored.mediaUrl, mediaType: stored.mediaType,
                    mediaMimeType: stored.mediaMimeType, mediaSize: stored.mediaSize,
                    mediaDuration: stored.mediaDuration,
                    mediaWaveformPeaks: stored.mediaWaveformPeaks, linkPreview: stored.linkPreview,
                    mediaWidth: stored.metadata?.media?.width ?? null,
                    mediaHeight: stored.metadata?.media?.height ?? null,
                    stickerAssetPath: stored.stickerAssetPath, stickerIsAnimated: stored.stickerIsAnimated,
                });
                const acknowledge = (stored) => socket.emit('message_ack', {
                    localId, id: stored.id, status: 'sent', createdAt: stored.createdAt
                });
                // A repeat is answered on the connection that sent it, nowhere else.
                const answerRepeat = async (stored) => {
                    acknowledge(stored);
                    if (stored.deletedAt) return;
                    await addTeamBadges(this.prisma, [stored.sender]);
                    socket.emit('new_friend_message', payloadOf(stored));
                };

                const once = {
                    scope: { friendshipId, senderId: parseInt(senderId) }, localId: key.localId, include: WITH_SENDER
                };
                const sent = await findSent(this.prisma.directMessage, once);
                if (sent) return await answerRepeat(sent);

                if (await userBlocks.isBlockedBetween(this.prisma, senderId, receiverId)) {
                    return socket.emit('message_error', userBlocks.socketRefusal({ localId }));
                }

                const expiresAt = disappearAfterSeconds
                    ? new Date(Date.now() + disappearAfterSeconds * 1000)
                    : null;

                const mediaDims = readMediaDimensions(mediaWidth, mediaHeight);
                const { message, repeated } = await createOnce(this.prisma.directMessage, {
                    ...once,
                    data: {
                        receiverId,
                        content: content || '',
                        messageType: checked.type,
                        localId: crypto.randomUUID(), // the client's own takes its place
                        status: 'sent',
                        replyToId: replyToId || null,
                        replyToText: replyToText || null,
                        replyToSenderName: replyToSenderName || null,
                        mediaUrl: mediaUrl || null, mediaType: mediaType || null,
                        mediaMimeType: mediaMimeType || null, mediaSize: mediaSize || null,
                        mediaDuration: mediaDuration || null,
                        mediaWaveformPeaks: mediaWaveformPeaks || null,
                        linkPreview: linkPreview ? linkPreview : null,
                        ...(mediaDims ? { metadata: withMediaDimensions(null, mediaDims) } : {}),
                        stickerAssetPath: stickerAssetPath || null,
                        stickerIsAnimated: stickerIsAnimated === true ? true : null,
                        disappearAfterSeconds: disappearAfterSeconds || null,
                        expiresAt,
                    }
                });
                if (repeated) return await answerRepeat(message);

                acknowledge(message);
                await addTeamBadges(this.prisma, [message.sender]);
                const payload = payloadOf(message);

                this.io.to(`friend_chat_${friendshipId}`).emit('new_friend_message', payload);

                // Compat: also emit the legacy `friend_message` event to the receiver's personal
                // room. FriendProvider (app-wide) listens ONLY for this event name to drive the
                // unread badge count and the friend-list "latest message" preview.
                this.io.to(`user_${receiverId}`).emit('friend_message', payload);

                // Update Friendship.updatedAt for cursor pagination sorting
                await this.prisma.friendship.update({
                    where: { id: friendshipId }, data: { updatedAt: new Date() }
                });

                const recipientSockets = await this.io.in(`user_${receiverId}`).allSockets();
                if (recipientSockets.size > 0) {
                    this.io.to(`user_${senderId}`).emit('message_delivered', {
                        id: message.id, context: 'friend', status: 'delivered',
                    });
                } else {
                    const receiver = friendship.requesterId === receiverId
                        ? friendship.requester : friendship.addressee;
                    // No push to a receiver who muted this chat (2026-12-08).
                    if (receiver?.fcmToken
                        && !(await mutedUserIds(this.prisma, { friendshipId }, [receiverId])).has(receiverId)) {
                        const { sendPushNotification } = require('../utils/firebaseService');
                        await sendPushNotification(
                            receiver.fcmToken,
                            `New message from ${message.sender?.username}`,
                            (content || '📎 Media').substring(0, 100),
                            { type: 'FRIEND_CHAT', friendshipId, route: `/friends/${friendshipId}` }
                        ).catch(() => {});
                    }
                }
            } catch (e) {
                logger.error("SOCKET ERROR:", e); socket.emit('message_error', { reason: 'server_error', localId: data.localId });
            }
        });

        // ── 4. TYPING INDICATORS ────────────────────────────────────────────
        socket.on('typing_friend', async (data) => {
            const { friendshipId, isTyping } = data || {};
            const userId = authedId;
            if (!friendshipId || !userId) return;

            const room = `friend_chat_${friendshipId}`;
            // Typing goes only to a chat the sender joined (joining checks
            // the friendship).
            if (!socket.rooms || !socket.rooms.has(room)) return;
            if (!(await userBlocks.chatSignalsAllowed(this.prisma, 'friend', friendshipId))) return;
            socket.to(room).emit('friend_typing', {
                userId: parseInt(userId),
                friendshipId,
                isTyping: !!isTyping
            });
        });

        // ── 5. MARK MESSAGES READ (socket path) ─────────────────────────────
        socket.on('mark_friend_messages_read', async (data) => {
            try {
                const { friendshipId } = data || {};
                const userId = authedId;
                if (!friendshipId || !userId) return;

                const parsedUserId = parseInt(userId);

                const updated = await this.prisma.directMessage.updateMany({
                    where: {
                        friendshipId,
                        receiverId: parsedUserId,
                        isRead: false
                    },
                    data: { isRead: true }
                });

                if (updated.count > 0) {
                    // Determine the other party
                    const friendship = await this.prisma.friendship.findUnique({
                        where: { id: friendshipId },
                        select: { requesterId: true, addresseeId: true }
                    });

                    if (friendship) {
                        const otherUserId = friendship.requesterId === parsedUserId
                            ? friendship.addresseeId
                            : friendship.requesterId;

                        if (await userBlocks.signalsAllowed(this.prisma, parsedUserId, otherUserId)
                            && await privacy.readMarksShown(this.prisma, parsedUserId, otherUserId)) {
                            this.io.to(`user_${otherUserId}`).emit('friend_messages_read', {
                                friendshipId,
                                readBy: parsedUserId,
                                count: updated.count
                            });
                        }
                    }
                }
            } catch (err) {
                logger.error({ err: err }, 'mark_friend_messages_read error');
            }
        });
    }
}

module.exports = FriendSocketService;
