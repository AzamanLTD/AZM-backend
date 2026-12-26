// services/chat/disappearing.js
// =============================================================================
// The disappearing timer of a chat.
//
// It belongs to the chat, so it holds for everybody in it, on every phone,
// until somebody changes it, and the chat says who did. It used to live in one
// phone's memory: leaving the chat turned it off without a word, and the other
// person's messages stayed.
//
// Either friend changes it in their chat; in a group its admins do. The sweep
// (workers/disappearingMessageWorker.js) deletes what has expired. Money, bill,
// ticket and Susu cards are records and never expire.
// =============================================================================

const userBlocks = require('../userBlockService');
const { personName } = require('../names/personName');
const { WITH_SENDER, friendMessagePayload } = require('./friendMessageDelivery');
const { announceGroupActivity } = require('../groupActivityService');

// The same list as the app's sheet (disappearing_message_timer_sheet.dart).
const CHOICES = Object.freeze([
    { seconds: 30, label: '30 seconds' },
    { seconds: 60, label: '1 minute' },
    { seconds: 300, label: '5 minutes' },
    { seconds: 3600, label: '1 hour' },
    { seconds: 86400, label: '24 hours' },
    { seconds: 604800, label: '7 days' },
]);
const MAX_SECONDS = CHOICES[CHOICES.length - 1].seconds;

class ChatTimerError extends Error {
    constructor(status, code, message) {
        super(message);
        Object.assign(this, { status, code });
    }
}

/** The choice in a request body: seconds, or null for off. */
function readChoice(body) {
    const seconds = body?.seconds;
    if (seconds === 0 || seconds === null) return null;
    if (CHOICES.some((c) => c.seconds === seconds)) return seconds;
    throw new ChatTimerError(400, 'INVALID_TIMER', 'Choose one of the times on the list.');
}

/**
 * What a new message stores; nothing when it stays. The chat's own timer decides. [asked] is what an
 * app from before the chat had one still keeps in its memory.
 */
function expiryOf(chat, asked, now = Date.now()) {
    const wanted = chat?.disappearAfterSeconds ?? asked;
    if (!Number.isInteger(wanted) || wanted <= 0) return {};
    const seconds = Math.min(wanted, MAX_SECONDS);
    return { disappearAfterSeconds: seconds, expiresAt: new Date(now + seconds * 1000) };
}

const timerOfGroup = async (prisma, groupId) =>
    (await prisma.groupChat.findUnique({ where: { id: groupId }, select: { disappearAfterSeconds: true } }))?.disappearAfterSeconds ?? null;

/** The same for a group, whose row the send paths do not read. */
const groupExpiry = async (prisma, groupId, asked) =>
    expiryOf({ disappearAfterSeconds: await timerOfGroup(prisma, groupId) }, asked);

const said = (name, seconds) => (seconds
    ? `${name} set new messages to disappear after ${CHOICES.find((c) => c.seconds === seconds).label}`
    : `${name} turned off disappearing messages`);

const nameOf = async (prisma, userId) =>
    personName(await prisma.user.findUnique({ where: { id: userId }, select: { username: true, displayName: true } }), 'Somebody');

async function setFriendTimer({ prisma, io }, { friendshipId, userId, seconds }) {
    const chat = await prisma.friendship.findUnique({
        where: { id: friendshipId },
        select: { requesterId: true, addresseeId: true, status: true, disappearAfterSeconds: true },
    });
    if (!chat || chat.status !== 'ACCEPTED' || (chat.requesterId !== userId && chat.addresseeId !== userId)) {
        throw new ChatTimerError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }
    const receiverId = chat.requesterId === userId ? chat.addresseeId : chat.requesterId;
    if (await userBlocks.isBlockedBetween(prisma, userId, receiverId)) {
        const refusal = userBlocks.socketRefusal();
        throw new ChatTimerError(403, refusal.code, refusal.message);
    }
    if (chat.disappearAfterSeconds === seconds) return { seconds };

    const content = said(await nameOf(prisma, userId), seconds);
    const [, message] = await prisma.$transaction([
        prisma.friendship.update({ where: { id: friendshipId }, data: { disappearAfterSeconds: seconds } }),
        prisma.directMessage.create({
            data: {
                friendshipId, senderId: userId, receiverId, content, messageType: 'SYSTEM',
                metadata: { kind: 'CHAT_TIMER', actorId: userId, seconds },
                isRead: true, // a line in the chat, not something unread
            },
            include: WITH_SENDER,
        }),
    ]);
    const rooms = [`friend_chat_${friendshipId}`, `user_${userId}`, `user_${receiverId}`];
    io?.to(rooms).emit('chat_timer_changed', { context: 'friend', contextId: friendshipId, seconds, byId: userId });
    io?.to(rooms).emit('friend_message', friendMessagePayload(message));
    return { seconds };
}

async function setGroupTimer({ prisma, io }, { groupId, userId, seconds }) {
    const member = await prisma.groupMember.findUnique({
        where: { groupId_userId: { groupId, userId } }, select: { role: true, removedAt: true },
    });
    if (!member || member.removedAt) throw new ChatTimerError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    if (member.role !== 'ADMIN') {
        throw new ChatTimerError(403, 'ADMIN_ONLY', 'Only an admin of the group can change this.');
    }
    if (await timerOfGroup(prisma, groupId) === seconds) return { seconds };

    const content = said(await nameOf(prisma, userId), seconds);
    const [, message] = await prisma.$transaction([
        prisma.groupChat.update({ where: { id: groupId }, data: { disappearAfterSeconds: seconds } }),
        prisma.groupMessage.create({
            data: { groupId, senderId: null, type: 'SYSTEM', content, metadata: { kind: 'CHAT_TIMER', actorId: userId, seconds } },
        }),
    ]);
    io?.to(`group_${groupId}`).emit('chat_timer_changed', { context: 'group', contextId: groupId, seconds, byId: userId });
    io?.to(`group_${groupId}`).emit('new_group_message', message);
    await announceGroupActivity({ prisma, io, groupId, message });
    return { seconds };
}

module.exports = { CHOICES, ChatTimerError, readChoice, expiryOf, timerOfGroup, groupExpiry, setFriendTimer, setGroupTimer };
