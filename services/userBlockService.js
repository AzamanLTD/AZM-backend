// services/userBlockService.js
// =============================================================================
// Blocking a person (2026-12-24).
//
// One UserBlock row per blocker and blocked person. A block in EITHER
// direction stops contact in BOTH: neither can write to the other or see the
// other's stories, presence or typing, and neither finds the other in search.
//
//   - The refusal is the same words whoever made the block, so it never says
//     who blocked whom.
//   - The friendship, its messages and any money between the two are left
//     exactly as they are. Shared groups, trades, orders and bookings are not
//     affected.
//   - A failed lookup is an error, never "not blocked": a message is refused
//     rather than let through. The one exception is a database that does not
//     have the table yet: nobody can have blocked anyone there.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { addTeamBadges } = require('./teamBadgeService');

const REFUSAL = Object.freeze({
    status: 403,
    code: 'CANNOT_CONTACT',
    message: 'You cannot send this to them.',
});

class UserBlockError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'UserBlockError';
        this.status = status;
        this.statusCode = status;
        this.code = code;
    }
}

/** What a guarded service throws; controllers answer it with its status and code. */
class CannotContactError extends UserBlockError {
    constructor() {
        super(REFUSAL.status, REFUSAL.code, REFUSAL.message);
        this.name = 'CannotContactError';
    }
}

const isCannotContact = (err) => Boolean(err) && err.code === REFUSAL.code;

/** The one answer a refused sender gets over HTTP. */
const refuse = (res) => res.status(REFUSAL.status).json({ success: false, code: REFUSAL.code, message: REFUSAL.message });

/** The same refusal for a socket event, with the event's own fields. */
const socketRefusal = (extra = {}) => ({ reason: REFUSAL.code, code: REFUSAL.code, message: REFUSAL.message, ...extra });

const idOf = (value) => {
    const id = Number(value);
    // Prisma drops an undefined filter, which would match other people's blocks.
    if (!Number.isInteger(id) || id <= 0) throw new TypeError('A block is between two user ids.');
    return id;
};

/** Block rows for a filter; none when the storage has not been created yet. */
async function rowsFor(prisma, where, select) {
    if (!prisma.userBlock) return [];
    try {
        return await prisma.userBlock.findMany({ where, select });
    } catch (err) {
        if (err && err.code === 'P2021') return [];
        throw err;
    }
}

/** Has either of the two blocked the other? */
async function isBlockedBetween(prisma, a, b) {
    const one = idOf(a);
    const two = idOf(b);
    if (one === two) return false;
    const rows = await rowsFor(prisma, {
        OR: [{ blockerId: one, blockedId: two }, { blockerId: two, blockedId: one }],
    }, { blockerId: true });
    return rows.length > 0;
}

/** Throws CannotContactError when either of the two has blocked the other. */
async function assertCanContact(prisma, senderId, recipientId) {
    if (await isBlockedBetween(prisma, senderId, recipientId)) throw new CannotContactError();
}

/** Everyone this person has blocked or been blocked by, as a Set of user ids. */
async function hiddenUserIds(prisma, userId) {
    const me = idOf(userId);
    const rows = await rowsFor(prisma, { OR: [{ blockerId: me }, { blockedId: me }] }, { blockerId: true, blockedId: true });
    return new Set(rows.map((r) => (r.blockerId === me ? r.blockedId : r.blockerId)));
}

/** Which of these people this person has blocked, as a Set of user ids. */
async function blockedByMe(prisma, userId, otherIds) {
    if (!otherIds || otherIds.length === 0) return new Set();
    const rows = await rowsFor(prisma, { blockerId: idOf(userId), blockedId: { in: otherIds } }, { blockedId: true });
    return new Set(rows.map((r) => r.blockedId));
}

/**
 * Should a push about something `actorId` did be kept from `recipientId`?
 * Yes when the recipient blocked the actor. A failed lookup keeps the push
 * back: the in-app record is still written, so nothing is lost.
 */
async function pushIsUnwanted(prisma, recipientId, actorId) {
    if (actorId === null || actorId === undefined || Number(actorId) === Number(recipientId)) return false;
    try {
        return (await blockedByMe(prisma, recipientId, [idOf(actorId)])).size > 0;
    } catch (err) {
        logger.error({ err }, '[userBlock] push lookup failed; the push is not sent');
        return true;
    }
}

/**
 * May live signals (typing, read receipts, presence) pass between the two?
 * A failed lookup says no: a signal is only a hint.
 */
async function signalsAllowed(prisma, a, b) {
    try {
        return !(await isBlockedBetween(prisma, a, b));
    } catch (err) {
        logger.error({ err }, '[userBlock] signal lookup failed; the signal is not sent');
        return false;
    }
}

/**
 * The same for a chat named by its id: a friend chat, or a ticket between two
 * friends. A ticket that is not part of a friendship (a business one) is not
 * affected by a block.
 */
async function chatSignalsAllowed(prisma, context, id) {
    try {
        if (context === 'friend') {
            const f = await prisma.friendship.findUnique({ where: { id }, select: { requesterId: true, addresseeId: true } });
            return Boolean(f) && !(await isBlockedBetween(prisma, f.requesterId, f.addresseeId));
        }
        const t = await prisma.ticket.findUnique({ where: { id }, select: { friendshipId: true, creatorId: true, counterpartyId: true } });
        if (!t) return false;
        return !t.friendshipId || !(await isBlockedBetween(prisma, t.creatorId, t.counterpartyId));
    } catch (err) {
        logger.error({ err }, '[userBlock] chat signal lookup failed; the signal is not sent');
        return false;
    }
}

/**
 * Send a live event to everyone except the people in a block with `userId`.
 * `emitter` is a socket.broadcast or the server. Nothing is sent when the
 * lookup fails.
 */
async function emitToAllowed(prisma, emitter, userId, event, payload) {
    let hidden;
    try {
        hidden = await hiddenUserIds(prisma, userId);
    } catch (err) {
        logger.error({ err }, '[userBlock] presence lookup failed; nothing is announced');
        return;
    }
    const target = hidden.size > 0 ? emitter.except([...hidden].map((id) => `user_${id}`)) : emitter;
    target.emit(event, payload);
}

async function blockUser(prisma, blockerId, blockedId) {
    const me = idOf(blockerId);
    if (!Number.isInteger(blockedId) || blockedId <= 0 || blockedId > 2147483647) {
        throw new UserBlockError(400, 'INVALID_USER', 'Choose a person to block.');
    }
    if (me === blockedId) throw new UserBlockError(400, 'CANNOT_BLOCK_SELF', 'You cannot block yourself.');
    const person = await prisma.user.findUnique({ where: { id: blockedId }, select: { id: true, isDeleted: true } });
    if (!person || person.isDeleted) throw new UserBlockError(404, 'USER_NOT_FOUND', 'User not found.');
    try {
        await prisma.userBlock.create({ data: { blockerId: me, blockedId } });
    } catch (err) {
        // P2002: already blocked, by an earlier request or one at the same moment.
        if (!err || err.code !== 'P2002') throw err;
    }
}

async function unblockUser(prisma, blockerId, blockedId) {
    const me = idOf(blockerId);
    if (!Number.isInteger(blockedId) || blockedId <= 0 || blockedId > 2147483647) {
        throw new UserBlockError(400, 'INVALID_USER', 'Choose a person to unblock.');
    }
    await prisma.userBlock.deleteMany({ where: { blockerId: me, blockedId } });
}

/** The people this person blocked, newest first. Nobody is shown who blocked them. */
async function listBlocks(prisma, userId) {
    const rows = await prisma.userBlock.findMany({
        where: { blockerId: idOf(userId) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
            createdAt: true,
            blocked: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
        },
    });
    await addTeamBadges(prisma, rows.map((r) => r.blocked));
    return rows.map((r) => ({ user: r.blocked, blockedAt: r.createdAt }));
}

module.exports = {
    REFUSAL,
    UserBlockError,
    CannotContactError,
    isCannotContact,
    refuse,
    socketRefusal,
    isBlockedBetween,
    assertCanContact,
    hiddenUserIds,
    blockedByMe,
    pushIsUnwanted,
    signalsAllowed,
    chatSignalsAllowed,
    emitToAllowed,
    blockUser,
    unblockUser,
    listBlocks,
};
