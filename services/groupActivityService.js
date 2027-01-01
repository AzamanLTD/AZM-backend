// services/groupActivityService.js
// =============================================================================
// What the chat list shows for a group: the last message, and how many messages
// the member has not read.
//
//   GET /api/group-chats      each group carries latestMessage and unreadCount
//   event group_activity      { groupId, latestMessage } to every active member,
//                             in or out of the chat
//
// new_group_message goes to the group's live room, which a phone joins only
// while that chat is open. The list, on every other screen, hears of a new
// message through group_activity.
//
// Membership notes ("Member added") are not messages anyone wrote: they are
// neither the last message nor unread. A count that cannot be read is null,
// which is unknown, never 0.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { inboxPreview, timedPreview } = require('./chat/inboxPreview');
const { mentionPayload } = require('./chat/groupMentions');

const visible = (now) => ({
    deletedAt: null,
    type: { not: 'SYSTEM' },
    AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
});

const summary = (message, sender = message.sender) => ({
    id: message.id,
    ...inboxPreview(message),
    ...(!timedPreview(message) ? mentionPayload(message) : {}),
    createdAt: message.createdAt,
    senderId: message.senderId ?? null,
    senderUsername: sender?.username ?? null,
    senderDisplayName: sender?.displayName ?? null,
});

/** The newest message of one group, or null when nobody has written in it. */
async function latestOf(prisma, groupId, now) {
    return prisma.groupMessage.findFirst({
        where: { groupId, ...visible(now) },
        orderBy: { createdAt: 'desc' },
        select: {
            id: true, type: true, content: true, createdAt: true, senderId: true,
            expiresAt: true, disappearAfterSeconds: true, metadata: true,
            sender: { select: { username: true, displayName: true } },
        },
    });
}

/**
 * How many messages from others arrived after the member's read mark, per
 * group. Without a mark, those since they joined.
 */
async function unreadOf(prisma, userId, groups, now) {
    const cursors = await prisma.groupReadCursor.findMany({
        where: { userId, groupId: { in: groups.map((g) => g.id) } },
        select: { groupId: true, lastReadMsgAt: true },
    });
    const readTo = new Map(cursors.map((c) => [c.groupId, c.lastReadMsgAt]));
    const since = groups.map((g) => ({
        groupId: g.id,
        after: readTo.get(g.id) || g.members?.find((m) => m.userId === userId)?.joinedAt || g.createdAt,
    }));
    const rows = await prisma.groupMessage.groupBy({
        by: ['groupId'],
        where: {
            ...visible(now),
            senderId: { not: userId },
            OR: since.map(({ groupId, after }) => ({ groupId, ...(after ? { createdAt: { gt: after } } : {}) })),
        },
        _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.groupId, r._count._all]));
}

/** The caller's groups with latestMessage and unreadCount on each. */
async function withGroupActivity(prisma, userId, groups) {
    if (groups.length === 0) return groups;
    const now = new Date();
    const unknown = (what) => (err) => {
        logger.warn({ err }, `[groupActivity] ${what} lookup failed; the list shows it as unknown`);
        return null;
    };
    const [latest, unread] = await Promise.all([
        Promise.all(groups.map((g) => latestOf(prisma, g.id, now))).catch(unknown('last message')),
        unreadOf(prisma, userId, groups, now).catch(unknown('unread')),
    ]);
    return groups.map((g, i) => {
        const message = latest?.[i];
        return {
            ...g,
            // Left out when it could not be read: null means nobody has written.
            ...(latest ? {
                latestMessage: message ? { ...summary(message), isFromMe: message.senderId === userId } : null,
            } : {}),
            unreadCount: unread ? unread.get(g.id) || 0 : null,
        };
    });
}

/**
 * Tell every active member's own devices that a message arrived, whichever
 * screen they are on. Members are read now, so someone just removed hears
 * nothing. Never throws: the message is already stored.
 */
async function announceGroupActivity({ prisma, io, groupId, message }) {
    if (!io) return;
    try {
        const members = await prisma.groupMember.findMany({
            where: { groupId, removedAt: null },
            select: { userId: true },
        });
        if (members.length === 0) return;
        io.to(members.map((m) => `user_${m.userId}`)).emit('group_activity', {
            groupId, latestMessage: summary(message),
        });
    } catch (err) {
        logger.error({ err, groupId }, '[groupActivity] live list update failed (non-fatal)');
    }
}

module.exports = { withGroupActivity, announceGroupActivity };
