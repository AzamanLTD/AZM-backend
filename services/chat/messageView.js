// services/chat/messageView.js
// =============================================================================
// A stored chat message as the people in the chat may see it. Used by every
// read of a friend or group chat.
// =============================================================================

const transactionRecords = require('./transactionRecords');

// What is still sent of a message its author deleted: enough to hold its place
// in the chat. A list of what may leave, so a column added later stays private.
const DELETED_MESSAGE_FIELDS = [
    'id', 'localId', 'friendshipId', 'groupId', 'senderId', 'receiverId', 'sender',
    'messageType', 'type', 'status', 'isRead', 'isPinned', 'isStarred', 'pinnedAt',
    'disappearAfterSeconds', 'expiresAt', 'createdAt', 'editedAt', 'deletedAt'
];

// Never the text an edit replaced, and nothing of what a deleted message said
// or carried.
function visibleMessage(message) {
    if (message.deletedAt) {
        const kept = DELETED_MESSAGE_FIELDS.filter((field) => message[field] !== undefined);
        return { ...Object.fromEntries(kept.map((field) => [field, message[field]])), content: '' };
    }
    const { editedContent, ...visible } = message;
    // The expiry worker preserves financial records. Older clients still hide
    // them if we send a legacy timer, including on the Transactions page.
    if (transactionRecords.isRecord(message)) {
        visible.expiresAt = null;
        visible.disappearAfterSeconds = null;
    }
    return visible;
}

// A reply stores a copy of the text it quotes, so the copy outlives an edit or
// a deletion of the quoted message. Quotes are therefore checked against the
// quoted message on every read: an edited one shows its current text, and one
// that is deleted, swept away or not in this chat shows none.
// `table` is the Prisma delegate, `scope` names the chat ({ groupId } ...).
async function withCurrentQuotes(table, scope, messages) {
    const quotedIds = [...new Set(
        messages.filter((m) => m.replyToText && m.replyToId).map((m) => m.replyToId)
    )];
    // A reply sent before the quoted message was acknowledged names its localId.
    const quoted = quotedIds.length === 0 ? [] : await table.findMany({
        where: { ...scope, OR: [{ id: { in: quotedIds } }, { localId: { in: quotedIds } }] },
        select: { id: true, localId: true, content: true, editedAt: true, deletedAt: true }
    });
    const byLocalId = new Map(quoted.map((q) => [q.localId, q]));
    const byId = new Map(quoted.map((q) => [q.id, q]));

    return messages.map((message) => {
        if (!message.replyToText) return message;
        const original = byId.get(message.replyToId) || byLocalId.get(message.replyToId);
        if (!original || original.deletedAt) return { ...message, replyToText: null };
        return original.editedAt ? { ...message, replyToText: original.content } : message;
    });
}

module.exports = { visibleMessage, withCurrentQuotes };
