// services/groupActivityService.js
// =============================================================================
// What the chat list shows for a group: the last message, and how many messages
// the member has not read.
//
//   GET /api/group-chats      latestMessage, unreadCount and recentSenderIds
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

/**
 * Use the same active member snapshots as the portraits in the list.
 * The database returns one timestamp per author across the caller's groups,
 * so one prolific author cannot crowd everyone else out of a message window.
 * A lasting portrait must not record activity from a disappearing message.
 */
async function recentSendersOf(prisma, groups, now) {
    const active = new Map(groups.map((g) => [
        g.id, new Set((g.members || []).filter((m) => !m.removedAt).map((m) => m.userId)),
    ]));
    const rows = await prisma.groupMessage.groupBy({
        by: ['groupId', 'senderId'],
        where: {
            ...visible(now),
            groupId: { in: groups.map((g) => g.id) },
            type: { notIn: ['SYSTEM', 'GROUP_EVENT', 'SUSU_EVENT'] },
            senderId: { not: null },
            expiresAt: null,
            OR: [{ disappearAfterSeconds: null }, { disappearAfterSeconds: 0 }],
        },
        _max: { createdAt: true },
    });
    const byGroup = new Map();
    for (const row of rows) {
        if (!active.get(row.groupId)?.has(row.senderId)) continue;
        const recent = byGroup.get(row.groupId) || [];
        recent.push(row);
        recent.sort((a, b) => b._max.createdAt - a._max.createdAt || b.senderId - a.senderId);
        if (recent.length > 3) recent.pop();
        byGroup.set(row.groupId, recent);
    }
    return byGroup;
}

/** The caller's groups with their inbox activity. */
async function withGroupActivity(prisma, userId, groups) {
    if (groups.length === 0) return groups;
    const now = new Date();
    const unknown = (what) => (err) => {
        logger.warn({ err }, `[groupActivity] ${what} lookup failed; the list shows it as unknown`);
        return null;
    };
    const [latest, unread, recent] = await Promise.all([
        Promise.all(groups.map((g) => latestOf(prisma, g.id, now))).catch(unknown('last message')),
        unreadOf(prisma, userId, groups, now).catch(unknown('unread')),
        recentSendersOf(prisma, groups, now).catch(unknown('recent senders')),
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
            ...(recent ? { recentSenderIds: (recent.get(g.id) || []).map((row) => row.senderId) } : {}),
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
