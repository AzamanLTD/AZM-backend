// services/messageStarService.js
// =============================================================================
// Private message stars: one MessageStar row per person per message.
//
//   - A star is only ever written, read and listed for the person who made it.
//     Nothing is announced when it changes.
//   - The isStarred column on the message tables is the old flag, shared by
//     everyone in a chat. It does not say who starred, so it is never read as
//     anyone's star: every read replaces it with the reader's own.
//
// The callers decide who may read a message; this file does not check it.
// =============================================================================

// The context names of /api/messages/:context, with the MessageStar column and
// the Prisma model each one uses.
const CONTEXTS = Object.freeze({
    direct: { column: 'directMessageId', model: 'directMessage' },
    group: { column: 'groupMessageId', model: 'groupMessage' },
    trade: { column: 'tradeMessageId', model: 'message' },
});

/**
 * The storage is not there: a client without the model, or a database the
 * migration has not reached yet (P2021 table, P2022 column).
 */
class StarsUnavailable extends Error {
    constructor() {
        super('Stars are not available right now.');
        this.name = 'StarsUnavailable';
        this.code = 'STARS_UNAVAILABLE';
    }
}

async function onStorage(prisma, work) {
    if (!prisma.messageStar) throw new StarsUnavailable();
    try {
        return await work();
    } catch (err) {
        if (err && (err.code === 'P2021' || err.code === 'P2022')) throw new StarsUnavailable();
        throw err;
    }
}

// Prisma drops an undefined filter, which would match everyone's stars.
function requireUser(userId) {
    if (!Number.isInteger(userId)) throw new TypeError('A star belongs to a user id.');
}

/**
 * Add the person's star, or remove it if it is there.
 *
 * @returns {Promise<boolean|null>} whether it is starred now; null when the
 *   message was deleted in the meantime
 */
async function toggleStar(prisma, context, userId, messageId) {
    requireUser(userId);
    const star = { userId, [CONTEXTS[context].column]: messageId };
    return onStorage(prisma, async () => {
        const { count } = await prisma.messageStar.deleteMany({ where: star });
        if (count > 0) return false;
        try {
            await prisma.messageStar.create({ data: star });
        } catch (err) {
            if (err && err.code === 'P2003') return null;
            // P2002: another request of theirs starred it first; it is starred.
            if (!err || err.code !== 'P2002') throw err;
        }
        return true;
    });
}

/**
 * The same messages, with isStarred set to this person's own star. While the
 * storage is missing nobody can have a star, so all are false and the chat
 * still opens. Any other fault is thrown.
 */
async function withOwnStars(prisma, context, userId, messages) {
    if (messages.length === 0) return messages;
    requireUser(userId);
    const { column } = CONTEXTS[context];
    let stars = [];
    try {
        stars = await onStorage(prisma, () => prisma.messageStar.findMany({
            where: { userId, [column]: { in: messages.map((m) => m.id) } },
            select: { [column]: true },
        }));
    } catch (err) {
        if (!(err instanceof StarsUnavailable)) throw err;
    }
    const starred = new Set(stars.map((s) => s[column]));
    return messages.map((m) => ({ ...m, isStarred: starred.has(m.id) }));
}

/** findMany on the context's messages, narrowed to those this person starred. */
async function listStarred(prisma, context, userId, { where, ...query }) {
    requireUser(userId);
    return onStorage(prisma, () => prisma[CONTEXTS[context].model].findMany({
        ...query,
        where: { AND: [{ stars: { some: { userId } } }, where] },
    }));
}

module.exports = { StarsUnavailable, toggleStar, withOwnStars, listStarred };
