// services/chatOfflinePush.js
// =============================================================================
// Offline alerts for forwarded messages (messageActionController) and group
// messages (groupChatService over REST, groupChatSocketService over the socket).
//
// The rules are the ones the socket senders use: nobody who is online, nobody
// who muted the conversation, never the sender. A person who turned push off,
// or turned chat alerts off, in their notification preferences gets none.
//
// The alert of a forward or a REST send says only that a message arrived. It
// never carries the text, the sender or the group's name, because it is shown
// on a locked screen.
//
// Call these after the message is stored, without waiting for them. They never
// throw: a failed alert must not turn a stored message into a failed send.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { mutedUserIds } = require('./chatPreferenceService');

const RECIPIENT = { fcmToken: true, notificationPrefs: true };

// No saved preferences, or a missing field, means on: the defaults that
// GET /api/users/me/notification-preferences reports.
const wantsChatPush = (prefs) => prefs?.pushEnabled !== false && prefs?.categories?.chat !== false;

async function isOnline(io, userId) {
    try {
        return (await io.in(`user_${userId}`).allSockets()).size > 0;
    } catch (err) {
        // As notificationService does: when presence cannot be read, an extra
        // alert is better than a missed message.
        logger.warn({ err }, '[chatOfflinePush] presence lookup failed; treating as offline');
        return false;
    }
}

// `recipients` is [{ userId, user: { fcmToken, notificationPrefs } }].
async function pushToOffline({ prisma, io, conversation, recipients, title, body, data }) {
    const reachable = recipients.filter((r) => r.user?.fcmToken && wantsChatPush(r.user.notificationPrefs));
    const online = await Promise.all(reachable.map((r) => isOnline(io, r.userId)));
    const offline = reachable.filter((_, i) => !online[i]);
    if (offline.length === 0) return;

    const muted = await mutedUserIds(prisma, conversation, offline.map((r) => r.userId));
    const targets = offline.filter((r) => !muted.has(r.userId));
    if (targets.length === 0) return;

    const { sendPushNotification } = require('../utils/firebaseService');
    const sent = await Promise.allSettled(
        targets.map(async (r) => sendPushNotification(r.user.fcmToken, title, body, data)),
    );
    for (const result of sent) {
        if (result.status === 'rejected') logger.error({ err: result.reason }, '[chatOfflinePush] push failed (non-fatal)');
    }
}

async function pushDirectMessage({ prisma, io, friendshipId, receiverId }) {
    try {
        if (!io) return;
        const user = await prisma.user.findUnique({ where: { id: receiverId }, select: RECIPIENT });
        await pushToOffline({
            prisma, io,
            conversation: { friendshipId },
            recipients: [{ userId: receiverId, user }],
            title: 'New message',
            body: 'You have a new message.',
            data: { type: 'FRIEND_CHAT', friendshipId, route: `/friends/chat/${friendshipId}` },
        });
    } catch (err) {
        logger.error({ err }, '[chatOfflinePush] direct alert failed (non-fatal)');
    }
}

// The socket sender names the group and quotes the message, as the socket
// sender of a friend chat does. Without a title and body the alert is neutral.
async function pushGroupMessage({
    prisma, io, groupId, senderId,
    title = 'New group message', body = 'You have a new group message.',
}) {
    try {
        if (!io) return;
        const recipients = await prisma.groupMember.findMany({
            where: { groupId, removedAt: null, userId: { not: senderId }, user: { fcmToken: { not: null } } },
            select: { userId: true, user: { select: RECIPIENT } },
        });
        await pushToOffline({
            prisma, io,
            conversation: { groupId },
            recipients,
            title,
            body,
            data: { type: 'GROUP_CHAT', groupId, route: `/group/${groupId}` },
        });
    } catch (err) {
        logger.error({ err }, '[chatOfflinePush] group alert failed (non-fatal)');
    }
}

module.exports = { pushDirectMessage, pushGroupMessage };
