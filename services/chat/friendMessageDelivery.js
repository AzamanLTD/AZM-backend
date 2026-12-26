// services/chat/friendMessageDelivery.js
// =============================================================================
// What happens after a one-to-one message is stored over HTTP: the chat moves
// to the top of both lists, the other person gets it live, and their phone is
// told when they are away and have not muted the chat. A message typed in the
// chat and a reply to a story are delivered by this same code.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { pushToUser } = require('../notificationChoices');
const { mutedUserIds } = require('../chatPreferenceService');
const { personName } = require('../names/personName');

const WITH_SENDER = Object.freeze({ sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } });

/** A stored message as it is sent to the two people in the chat. */
const friendMessagePayload = (stored) => ({
    id: stored.id,
    localId: stored.localId,
    friendshipId: stored.friendshipId,
    sender: stored.sender,
    senderId: stored.senderId,
    receiverId: stored.receiverId,
    content: stored.content,
    messageType: stored.messageType,
    metadata: stored.metadata,
    mediaUrl: stored.mediaUrl,
    mediaType: stored.mediaType,
    mediaMimeType: stored.mediaMimeType,
    mediaSize: stored.mediaSize,
    mediaDuration: stored.mediaDuration,
    mediaWaveformPeaks: stored.mediaWaveformPeaks,
    linkPreview: stored.linkPreview,
    // B-4 reply-to + sticker
    replyToId: stored.replyToId,
    replyToText: stored.replyToText,
    replyToSenderName: stored.replyToSenderName,
    stickerAssetPath: stored.stickerAssetPath,
    stickerIsAnimated: stored.stickerIsAnimated,
    isRead: stored.isRead === true,
    disappearAfterSeconds: stored.disappearAfterSeconds ?? null,
    expiresAt: stored.expiresAt ?? null,
    createdAt: stored.createdAt,
});

/** Delivers a stored message once. Returns the payload the sender is answered with. */
async function deliverFriendMessage({ prisma, io, message, preview }) {
    const { friendshipId, senderId, receiverId } = message;

    // Update friendship's updatedAt to bubble this chat to top
    await prisma.friendship.update({
        where: { id: friendshipId },
        data: { updatedAt: new Date() }
    });

    // Real-time delivery via Socket.IO
    const payload = friendMessagePayload(message);

    if (io) {
        // A receiver may be in both rooms. Socket.IO deduplicates their union.
        io.to([`user_${receiverId}`, `friend_chat_${friendshipId}`]).emit('friend_message', payload);
    }

    // FCM push if receiver is offline
    try {
        if (io) {
            const receiverSockets = await io.in(`user_${receiverId}`).allSockets();
            // No push to a receiver who muted this chat (2026-12-08).
            if (receiverSockets.size === 0
                && !(await mutedUserIds(prisma, { friendshipId }, [receiverId])).has(receiverId)) {
                await pushToUser(prisma, receiverId, {
                    title: `Message from ${personName(message.sender, 'a friend')}`,
                    body: preview,
                    data: {
                        type: 'FRIEND_CHAT',
                        friendshipId,
                        senderId: String(senderId),
                        route: `/friends/chat/${friendshipId}`
                    }
                });
            }
        }
    } catch (pushErr) {
        logger.error({ err: pushErr }, '[friendMessage] FCM push error (non-fatal)');
    }
    return payload;
}

module.exports = { WITH_SENDER, friendMessagePayload, deliverFriendMessage };
