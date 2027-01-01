const transactionRecords = require('./transactionRecords');
const { bindMentions } = require('./groupMentions');
// services/chat/messageActs.js
// =============================================================================
// Reacting to, editing and deleting one chat message, from the live connection.
//
// Every act answers { ok: true } or { ok: false, reason }, so a phone can say
// that nothing was changed. These used to be dropped without a word: a delete
// the server refused looked exactly like one it had made.
//
// Rights are always read from the message's own chat, never from the chat the
// client names.
// =============================================================================

const { friendModeFields, plainWritesPaused } = require('./friendWriteMode');
const userBlocks = require('../userBlockService');
const { checkOrdinaryMessage } = require('../ordinaryChatMessage');

const REACTIONS = new Set(['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '✅']);
const EDIT_WINDOW_MS = 15 * 60 * 1000;

const OK = Object.freeze({ ok: true });
const no = (reason, extra = {}) => ({ ok: false, reason, ...extra });

const isGone = (msg, now = Date.now()) =>
    !msg || Boolean(msg.deletedAt) || Boolean(msg.expiresAt && new Date(msg.expiresAt).getTime() <= now);

/** The reactions with [userId]'s own [emoji] added, or taken off when it was there. */
function toggled(before, emoji, userId) {
    const reactions = { ...(before || {}) };
    const list = reactions[emoji] || [];
    if (!list.includes(userId)) return { ...reactions, [emoji]: [...list, userId] };
    reactions[emoji] = list.filter((id) => id !== userId);
    if (reactions[emoji].length === 0) delete reactions[emoji];
    return reactions;
}

const TABLES = Object.freeze({ directMessage: 'DirectMessage', groupMessage: 'GroupMessage', message: 'Message' });

/** Read and written under one lock, so two people reacting in the same second both count. */
function saveToggled(prisma, name, messageId, emoji, userId) {
    return prisma.$transaction(async (tx) => {
        if (typeof tx.$queryRawUnsafe === 'function') await tx.$queryRawUnsafe(`SELECT "id" FROM "${TABLES[name]}" WHERE "id" = $1 FOR UPDATE`, messageId);
        const now = await tx[name].findUnique({ where: { id: messageId } });
        const reactions = toggled(now?.reactions, emoji, userId);
        await tx[name].update({ where: { id: messageId }, data: { reactions } });
        return reactions;
    });
}

const membership = (prisma, groupId, userId) =>
    prisma.groupMember.findFirst({ where: { groupId, userId, removedAt: null } });

// A changed or deleted message may be the last one in somebody's list of
// chats, which is open while the chat itself is not. One emit to all the
// rooms reaches each connection once.
const friendRooms = (msg) => [`friend_chat_${msg.friendshipId}`, `user_${msg.senderId}`, `user_${msg.receiverId}`];
async function groupRooms(prisma, groupId) {
    const members = await prisma.groupMember.findMany({ where: { groupId, removedAt: null }, select: { userId: true } });
    return [`group_${groupId}`, ...members.map((m) => `user_${m.userId}`)];
}

/** `reacted(reactions)` is told what the message carries now. */
async function react({ prisma, io, reacted }, userId, { messageId, emoji, context } = {}) {
    if (!messageId || !REACTIONS.has(emoji)) return no('invalid');
    let model;
    let room;
    let msg;
    if (context === 'friend') {
        model = prisma.directMessage;
        msg = await model.findUnique({ where: { id: messageId } });
        if (isGone(msg) || (msg.senderId !== userId && msg.receiverId !== userId)) return no('gone');
        if (await userBlocks.isBlockedBetween(prisma, msg.senderId, msg.receiverId)) {
            return no(userBlocks.socketRefusal().reason, { event: 'message_error' });
        }
        room = `friend_chat_${msg.friendshipId}`;
    } else if (context === 'group') {
        model = prisma.groupMessage;
        msg = await model.findUnique({ where: { id: messageId } });
        if (isGone(msg)) return no('gone');
        if (!(await membership(prisma, msg.groupId, userId))) return no('not_member');
        room = `group_${msg.groupId}`;
    } else if (context === 'trade') {
        model = prisma.message;
        msg = await model.findUnique({ where: { id: messageId } });
        if (!msg) return no('gone');
        const conv = await prisma.conversation.findUnique({
            where: { id: msg.conversationId }, include: { participants: { select: { id: true } } },
        });
        if (!conv || !conv.participants.some((p) => p.id === userId)) return no('gone');
        room = `trade_${msg.tradeId || conv.tradeId}`;
    } else {
        return no('invalid');
    }
    const name = { friend: 'directMessage', group: 'groupMessage', trade: 'message' }[context];
    const reactions = await saveToggled(prisma, name, messageId, emoji, userId);
    io?.to(room).emit('reaction_updated', { messageId, reactions, context });
    if (reacted) reacted(reactions);
    return OK;
}

/** Why [content] may not replace the words of [msg], or null. */
function editRefusal(msg, type, content) {
    if (msg.metadata?.e2ee) return 'not_allowed';
    if (Date.now() - new Date(msg.createdAt).getTime() > EDIT_WINDOW_MS) return 'too_old';
    // The same check a send passes: a money, bill or ticket card is a record
    // the server wrote, and nobody rewrites it.
    const { mediaUrl, stickerAssetPath } = msg;
    return checkOrdinaryMessage({ type, content, mediaUrl, stickerAssetPath }).ok ? null : 'not_allowed';
}

async function edit({ prisma, io }, userId, { messageId, newContent, context } = {}) {
    const told = { event: 'edit_error' };
    if (!messageId || typeof newContent !== 'string' || !newContent.trim()) return no('invalid');
    const content = newContent.trim();
    let model;
    let msg;
    let rooms;
    if (context === 'friend') {
        model = prisma.directMessage;
        msg = await model.findUnique({
            where: { id: messageId }, include: { friendship: { select: friendModeFields } },
        });
        if (isGone(msg) || msg.senderId !== userId) return no('gone');
        if (plainWritesPaused(msg.friendship, userId)) return no('E2EE_REQUIRED', told);
        const refused = editRefusal(msg, msg.messageType, content);
        if (refused) return no(refused, told);
        if (await userBlocks.isBlockedBetween(prisma, msg.senderId, msg.receiverId)) {
            return no(userBlocks.socketRefusal().reason, told);
        }
        rooms = friendRooms(msg);
    } else if (context === 'group') {
        model = prisma.groupMessage;
        msg = await model.findUnique({ where: { id: messageId } });
        if (isGone(msg) || msg.senderId !== userId) return no('gone');
        // Someone who left or was removed no longer writes in the group,
        // through an old message either.
        if (!(await membership(prisma, msg.groupId, userId))) return no('not_member', told);
        const refused = editRefusal(msg, msg.type, content);
        if (refused) return no(refused, told);
        rooms = await groupRooms(prisma, msg.groupId);
    } else {
        return no('invalid');
    }
    const bindings = context === 'group' ? await bindMentions(prisma, msg.groupId, content, msg) : {};
    const editedAt = new Date();
    const data = { content, editedAt, editedContent: msg.content };
    if (bindings.mentionsV1) data.metadata = { ...msg.metadata, ...bindings };
    await model.update({ where: { id: messageId }, data });
    io.to(rooms).emit('message_edited', {
        messageId, newContent: content, editedAt, context,
        ...(bindings.mentionsV1 ? { metadata: bindings } : {}),
    });
    return bindings.mentionsV1 ? { ok: true, metadata: bindings } : OK;
}

/** Deletes for everyone in the chat. The row stays, without its words. */
async function remove({ prisma, io }, userId, { messageId, context } = {}) {
    if (!messageId) return no('invalid');
    // Only an administrator deletes trade messages.
    if (context === 'trade') return no('not_allowed_in_trade', { event: 'delete_error' });
    let model;
    let msg;
    let rooms;
    if (context === 'friend') {
        model = prisma.directMessage;
        msg = await model.findUnique({ where: { id: messageId } });
        if (!msg || msg.senderId !== userId) return no('gone');
        if (transactionRecords.isRecord(msg)) return no('transaction_record');
        if (msg.deletedAt) return OK;
        rooms = friendRooms(msg);
    } else if (context === 'group') {
        model = prisma.groupMessage;
        msg = await model.findUnique({ where: { id: messageId } });
        if (!msg) return no('gone');
        // A group's admins may delete any message in it, members their own.
        const member = await membership(prisma, msg.groupId, userId);
        if (!member) return no('not_member');
        if (msg.senderId !== userId && member.role !== 'ADMIN') return no('not_allowed');
        if (transactionRecords.isRecord(msg)) return no('transaction_record');
        if (msg.deletedAt) return OK;
        rooms = await groupRooms(prisma, msg.groupId);
    } else {
        return no('invalid');
    }
    const deletedAt = new Date();
    await model.update({ where: { id: messageId }, data: { deletedAt } });
    io.to(rooms).emit('message_deleted', { messageId, deletedAt, context });
    return OK;
}

module.exports = { react, edit, remove, editRefusal, friendRooms };
