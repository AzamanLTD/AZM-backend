// services/chat/sendOnce.js
// =============================================================================
// One chat message per localId.
//
// The app gives each message one localId when it is written and sends that same
// id on every attempt. When the answer to the first attempt is lost, the next
// one must find the message already stored, not post it again. The same sender
// using the same localId in the same conversation therefore gets the first
// message back, and nobody is notified a second time.
//
// `sendOnceId` holds the localId again under a unique index, which is what
// decides between two sends that arrive together. `localId` has no such index
// because apps repeated it before this rule, so old rows may hold it twice.
//
// `scope` names the conversation and the sender: { friendshipId, senderId },
// { groupId, senderId }, { ticketId, senderId } or { conversationId, senderId }.
// =============================================================================

const MAX_LOCAL_ID_LENGTH = 100;
const { withCurrentQuotes } = require('./messageView');

// Older clients can send the original text even when it has a timer.
// Only look inside the active conversation. The other member may be the
// author, so the sender portion of the idempotency scope does not belong here.
async function checkedReply(table, scope, row) {
    if (!row?.replyToText) return row;
    const room = scope.friendshipId != null ? { friendshipId: scope.friendshipId }
        : scope.groupId != null ? { groupId: scope.groupId } : null;
    if (!room) return row;
    const [safe] = await withCurrentQuotes(table, room, [row]);
    return safe;
}
const PRINTABLE = /^[\x20-\x7e]+$/;

const LOCAL_ID_REFUSAL = Object.freeze({
    code: 'INVALID_LOCAL_ID',
    message: `localId must be text of at most ${MAX_LOCAL_ID_LENGTH} characters.`,
});

/**
 * The client's localId. Returns { ok: true, localId }, with null when the
 * client sent none (older apps), or { ok: false } when it cannot be used.
 */
function readLocalId(raw) {
    if (raw === undefined || raw === null || raw === '') return { ok: true, localId: null };
    const usable = typeof raw === 'string' && raw.length <= MAX_LOCAL_ID_LENGTH && PRINTABLE.test(raw);
    return usable ? { ok: true, localId: raw } : { ok: false, localId: null };
}

/** The message this localId already stored, or null. */
async function findSent(table, { scope, localId, include }) {
    if (!localId) return null;
    const stored = await table.findFirst({
        where: { ...scope, localId },
        orderBy: { createdAt: 'asc' },
        ...(include ? { include } : {}),
    });
    return checkedReply(table, scope, stored);
}

/**
 * Stores the message, unless another send with this localId got there first.
 * Returns { message, repeated }; when repeated, tell only the sender.
 */
async function createOnce(table, { scope, localId, data, include }) {
    const safe = await checkedReply(table, scope, data);
    try {
        const message = await table.create({
            data: { ...safe, ...scope, ...(localId ? { localId, sendOnceId: localId } : {}) },
            ...(include ? { include } : {}),
        });
        return { message, repeated: false };
    } catch (error) {
        const first = localId && error?.code === 'P2002'
            ? await findSent(table, { scope, localId, include })
            : null;
        if (!first) throw error;
        return { message: first, repeated: true };
    }
}

module.exports = { MAX_LOCAL_ID_LENGTH, LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce };
