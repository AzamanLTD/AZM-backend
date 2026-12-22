// services/groupReadCursorService.js
// =============================================================================
// How far each member has read a group chat: one GroupReadCursor row per member
// per group.
//
//   - Only an active member moves their own mark, and only to a message stored
//     in that same group.
//   - The mark never moves back. A late or repeated request changes nothing and
//     announces nothing.
//   - The row keeps the message's own time beside its id, because a disappearing
//     message is deleted and the position must outlive it.
//   - Only active members are listed. The mark of someone who left stays stored,
//     so it does not go back if they are added again.
//
// The condition for moving forward is part of the UPDATE itself, so two devices
// marking at once cannot leave the older position behind.
// =============================================================================

const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 100;

/**
 * The storage is not there: a client without the model, or a database the
 * migration has not reached yet (P2021 table, P2022 column).
 */
class GroupReadsUnavailable extends Error {
    constructor() {
        super('Read status unavailable.');
        this.name = 'GroupReadsUnavailable';
    }
}

async function onStorage(work) {
    try {
        return await work();
    } catch (err) {
        if (err && (err.code === 'P2021' || err.code === 'P2022')) throw new GroupReadsUnavailable();
        throw err;
    }
}

const activeMember = (prisma, groupId, userId) => prisma.groupMember.findFirst({
    where: { groupId, userId, removedAt: null },
    select: { userId: true },
});

/** Move the stored mark forward. Returns whether it moved. */
async function advance(prisma, { groupId, userId, message, readAt }) {
    const position = { lastReadMsgId: message.id, lastReadMsgAt: message.createdAt, lastReadAt: readAt };
    const forward = async () => {
        const { count } = await prisma.groupReadCursor.updateMany({
            where: {
                groupId,
                userId,
                // Messages stored in the same millisecond are ordered by id.
                OR: [
                    { lastReadMsgAt: { lt: message.createdAt } },
                    { lastReadMsgAt: message.createdAt, lastReadMsgId: { lt: message.id } },
                ],
            },
            data: position,
        });
        return count > 0;
    };

    if (await forward()) return true;
    const stored = await prisma.groupReadCursor.findUnique({
        where: { groupId_userId: { groupId, userId } },
        select: { userId: true },
    });
    if (stored) return false;
    try {
        await prisma.groupReadCursor.create({ data: { groupId, userId, ...position } });
        return true;
    } catch (err) {
        // Another device stored the first mark in between; compare with that one.
        if (err && err.code === 'P2002') return forward();
        throw err;
    }
}

/**
 * Record that a member has read a group up to a message, then tell the group.
 * Nothing is announced unless the mark was stored and moved forward.
 *
 * Both events are sent whichever socket event asked for it, so a client that
 * listens for either one hears every change.
 *
 * @returns {Promise<boolean>} whether the mark moved
 */
async function markGroupRead({ prisma, io, groupId, userId, messageId }) {
    // Ids only: an object here would reach the queries as a filter.
    if (!isId(groupId) || !isId(messageId) || !Number.isInteger(userId)) return false;
    if (!(await activeMember(prisma, groupId, userId))) return false;
    if (!prisma.groupReadCursor) throw new GroupReadsUnavailable();

    const message = await prisma.groupMessage.findFirst({
        where: { id: messageId, groupId },
        select: { id: true, createdAt: true },
    });
    if (!message) return false;

    const readAt = new Date();
    const moved = await onStorage(() => advance(prisma, { groupId, userId, message, readAt }));
    if (!moved) return false;

    const room = io.to(`group_${groupId}`);
    room.emit('group_messages_read', { groupId, readerUserId: userId, upToMessageId: message.id, readAt });
    room.emit('group_read_cursor_updated', { groupId, userId, lastMessageId: message.id, readAt });
    return true;
}

/**
 * The marks of a group's active members, for one of those members. A member
 * who has not marked anything has no row; that is unknown, not "unread".
 *
 * @returns {Promise<object[]|null>} null when the caller is not an active member
 */
async function listGroupReads({ prisma, groupId, userId }) {
    if (!isId(groupId) || !(await activeMember(prisma, groupId, userId))) return null;
    if (!prisma.groupReadCursor) throw new GroupReadsUnavailable();
    const members = await prisma.groupMember.findMany({
        where: { groupId, removedAt: null },
        select: { userId: true },
    });
    return onStorage(() => prisma.groupReadCursor.findMany({
        where: { groupId, userId: { in: members.map((m) => m.userId) } },
        orderBy: [{ lastReadMsgAt: 'desc' }, { userId: 'asc' }],
        select: {
            groupId: true,
            userId: true,
            lastReadMsgId: true,
            lastReadMsgAt: true,
            lastReadAt: true,
            user: { select: { id: true, username: true } },
        },
    }));
}

module.exports = { markGroupRead, listGroupReads, GroupReadsUnavailable };
