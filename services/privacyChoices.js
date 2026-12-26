// services/privacyChoices.js
// =============================================================================
// WHO MAY SEE AND REACH A PERSON (2026-12-24): one PrivacyChoice row per person.
//
//   lastSeen        who sees that they are online, or when they last were
//   readMarks       whether read marks pass, both ways: someone who hides
//                   theirs does not see other people's
//   friendRequests  who may ask to be their friend
//   groupAdds       who may put them in a group chat
//   stories         who sees their personal stories and highlights
//   personalFeed    "Picks for you": may what they look at, save and buy shape
//                   the things Shop and Eat show them? Off also forgets what was
//                   counted (services/marketplace/itemSignals.js)
//
// Someone with no row has DEFAULTS. They are how Azaman worked before there was
// a choice, except lastSeen, which any signed-in person used to see.
//
// A block (userBlockService) always comes first; nothing here opens what a block
// closes, and the callers ask it separately.
//
// A database without the table yet has nobody's choice, so the defaults hold.
// Any other failed lookup never opens anything: a live signal is not sent, a
// read mark is not shown, and a request is an error.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const userBlocks = require('./userBlockService');

const DEFAULTS = Object.freeze({
    lastSeen: 'FRIENDS', readMarks: true, friendRequests: 'EVERYONE', groupAdds: 'EVERYONE', stories: 'FRIENDS', personalFeed: true,
});
const OPTIONS = Object.freeze({
    lastSeen: ['EVERYONE', 'FRIENDS', 'NOBODY'],
    readMarks: [true, false],
    friendRequests: ['EVERYONE', 'FRIENDS_OF_FRIENDS', 'NOBODY'],
    groupAdds: ['EVERYONE', 'FRIENDS', 'NOBODY'],
    stories: ['FRIENDS', 'CLOSE_FRIENDS', 'NOBODY'],
    personalFeed: [true, false],
});
const FIELDS = Object.freeze(Object.keys(DEFAULTS));
const SELECT = Object.freeze({ userId: true, ...Object.fromEntries(FIELDS.map((f) => [f, true])) });
// Without the columns added since the table: a database one release behind must
// still give everybody the choices they made.
const { personalFeed: _added, ...FIRST_SELECT } = SELECT;
const pick = (row) => Object.fromEntries(FIELDS.map((f) => [f, row[f] ?? DEFAULTS[f]]));

class PrivacyError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.name = 'PrivacyError';
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

/** The answer a PrivacyError gets over HTTP. */
const refuse = (res, err) => res.status(err.status).json({ success: false, code: err.code, message: err.message, ...err.extra });

const noStorage = (err) => Boolean(err) && (err.code === 'P2021' || err.code === 'P2022');

// ── Reading and saving ──────────────────────────────────────────────────────

/** Everyone's choices, as a Map from user id; people without a row have the defaults. */
async function choicesFor(prisma, userIds) {
    const ids = [...new Set(userIds)];
    let rows = [];
    if (ids.length > 0 && prisma.privacyChoice) {
        try {
            const read = (select) => prisma.privacyChoice.findMany({ where: { userId: { in: ids } }, select });
            rows = await read(SELECT).catch((err) => (err?.code === 'P2022' ? read(FIRST_SELECT) : Promise.reject(err)));
        } catch (err) {
            if (!noStorage(err)) throw err;
        }
    }
    const saved = new Map(rows.map((row) => [row.userId, pick(row)]));
    return new Map(ids.map((id) => [id, saved.get(id) || DEFAULTS]));
}

const choicesOf = async (prisma, userId) => (await choicesFor(prisma, [userId])).get(userId);

/** Saves only the fields sent, and gives back all of them as saved. */
async function saveChoices(prisma, userId, body) {
    const sent = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const change = Object.fromEntries(FIELDS.filter((f) => sent[f] !== undefined).map((f) => [f, sent[f]]));
    if (Object.keys(change).length === 0) {
        throw new PrivacyError(400, 'NOTHING_TO_UPDATE', `Send one of: ${FIELDS.join(', ')}.`);
    }
    for (const [field, value] of Object.entries(change)) {
        if (!OPTIONS[field].includes(value)) {
            throw new PrivacyError(400, 'INVALID_VALUE', `${field} must be one of: ${OPTIONS[field].join(', ')}.`);
        }
    }
    const save = () => prisma.privacyChoice.upsert({
        where: { userId }, update: change, create: { ...DEFAULTS, ...change, userId }, select: SELECT,
    });
    try {
        // P2002: another phone made the row at the same moment; now it is there.
        const saved = pick(await save().catch((err) => (err?.code === 'P2002' ? save() : Promise.reject(err))));
        // Nothing more is counted from here on; a failure now is made good by the daily tidying.
        if (change.personalFeed === false) {
            await require('./marketplace/itemSignals').forgetPassive(prisma, userId)
                .catch((err) => logger.error({ err }, '[privacy] what was counted for the feed is still to be forgotten'));
        }
        return saved;
    } catch (err) {
        if (!noStorage(err)) throw err;
        throw new PrivacyError(503, 'PRIVACY_UNAVAILABLE', 'Privacy choices cannot be saved right now.');
    }
}

async function friendIdsOf(prisma, userId) {
    const rows = await prisma.friendship.findMany({
        where: { status: 'ACCEPTED', OR: [{ requesterId: userId }, { addresseeId: userId }] },
        select: { requesterId: true, addresseeId: true },
    });
    return new Set(rows.map((f) => (f.requesterId === userId ? f.addresseeId : f.requesterId)));
}

// ── Last seen and online ────────────────────────────────────────────────────

async function maySeeLastSeen(prisma, viewerId, userId) {
    if (viewerId === userId) return true;
    const { lastSeen } = await choicesOf(prisma, userId);
    if (lastSeen !== 'FRIENDS') return lastSeen === 'EVERYONE';
    return (await friendIdsOf(prisma, userId)).has(viewerId);
}

/**
 * Tells the people who may know that `userId` came or went. `emitter` is a
 * socket.broadcast or the server. Nobody is told when a lookup fails.
 */
async function announcePresence(prisma, emitter, userId, event, payload) {
    try {
        const { lastSeen } = await choicesOf(prisma, userId);
        if (lastSeen === 'NOBODY') return;
        if (lastSeen === 'EVERYONE') {
            await userBlocks.emitToAllowed(prisma, emitter, userId, event, payload);
            return;
        }
        const [friends, hidden] = await Promise.all([friendIdsOf(prisma, userId), userBlocks.hiddenUserIds(prisma, userId)]);
        const rooms = [...friends].filter((id) => !hidden.has(id)).map((id) => `user_${id}`);
        // No rooms would mean everyone.
        if (rooms.length > 0) emitter.to(rooms).emit(event, payload);
    } catch (err) {
        logger.error({ err }, '[privacy] presence lookup failed; nothing is announced');
    }
}

// ── Read marks ──────────────────────────────────────────────────────────────

/** Which of these people hide read marks. */
async function hidingReadMarks(prisma, userIds) {
    const choices = await choicesFor(prisma, userIds);
    return new Set([...choices].filter(([, c]) => !c.readMarks).map(([id]) => id));
}

/** Do read marks pass between these two? A failed lookup says no. */
async function readMarksShown(prisma, a, b) {
    try {
        return (await hidingReadMarks(prisma, [a, b])).size === 0;
    } catch (err) {
        logger.error({ err }, '[privacy] read mark lookup failed; the mark is not shown');
        return false;
    }
}

/**
 * Stored messages between two people as `viewerId` may see them. While either
 * hides read marks, the viewer's own messages do not say they were read. The
 * other person's messages keep it: it is the viewer's own reading.
 */
async function withReadMarks(prisma, viewerId, otherId, messages) {
    const tells = (m) => m.senderId === viewerId && (m.isRead === true || m.status === 'read');
    if (!messages.some(tells) || await readMarksShown(prisma, viewerId, otherId)) return messages;
    return messages.map((m) => (tells(m) ? {
        ...m,
        ...(m.isRead === true ? { isRead: false } : {}),
        ...(m.status === 'read' ? { status: 'delivered' } : {}),
    } : m));
}

// ── Friend requests and group adds ──────────────────────────────────────────

async function assertMayRequestFriend(prisma, requesterId, addresseeId) {
    const { friendRequests } = await choicesOf(prisma, addresseeId);
    if (friendRequests === 'EVERYONE') return;
    if (friendRequests === 'FRIENDS_OF_FRIENDS') {
        const [theirs, mine] = await Promise.all([friendIdsOf(prisma, addresseeId), friendIdsOf(prisma, requesterId)]);
        if ([...theirs].some((id) => mine.has(id))) return;
    }
    throw new PrivacyError(403, 'FRIEND_REQUESTS_CLOSED', 'This person is not taking friend requests from you right now.');
}

/** May `adderId` put all of these people in a group chat? The refusal names who said no. */
async function assertMayAddToGroup(prisma, adderId, personIds) {
    const people = [...new Set(personIds)].filter((id) => id !== adderId);
    const choices = await choicesFor(prisma, people);
    const limited = people.filter((id) => choices.get(id).groupAdds !== 'EVERYONE');
    if (limited.length === 0) return;
    const friends = await friendIdsOf(prisma, adderId);
    const userIds = limited.filter((id) => choices.get(id).groupAdds === 'NOBODY' || !friends.has(id));
    if (userIds.length === 0) return;
    throw new PrivacyError(403, 'GROUP_ADDS_CLOSED', userIds.length === 1
        ? 'This person does not let you add them to groups.'
        : 'Some of these people do not let you add them to groups.', { userIds });
}

// ── Stories ─────────────────────────────────────────────────────────────────

/** Which of these authors keep their personal stories from `viewerId`. */
async function authorsHidingStories(prisma, viewerId, authorIds) {
    const choices = await choicesFor(prisma, authorIds.filter((id) => id !== viewerId));
    const picky = [...choices].filter(([, c]) => c.stories === 'CLOSE_FRIENDS').map(([id]) => id);
    const close = picky.length === 0 ? [] : await prisma.storyCloseFriend.findMany({
        where: { userId: { in: picky }, friendId: viewerId }, select: { userId: true },
    });
    const letIn = new Set(close.map((c) => c.userId));
    return new Set([...choices]
        .filter(([id, c]) => c.stories === 'NOBODY' || (c.stories === 'CLOSE_FRIENDS' && !letIn.has(id)))
        .map(([id]) => id));
}

const maySeeStories = async (prisma, viewerId, authorId) => !(await authorsHidingStories(prisma, viewerId, [authorId])).has(authorId);

/** The people on this person's close friends list, as user ids. */
async function closeFriendIds(prisma, userId) {
    const rows = await prisma.storyCloseFriend.findMany({ where: { userId }, select: { friendId: true } });
    return new Set(rows.map((r) => r.friendId));
}

/** Which of an author's friends may be told about a new personal story. */
async function storyAudience(prisma, authorId, friendIds, { closeOnly = false } = {}) {
    const { stories } = await choicesOf(prisma, authorId);
    if (stories === 'NOBODY') return [];
    if (stories === 'FRIENDS' && !closeOnly) return friendIds;
    const listed = await closeFriendIds(prisma, authorId);
    return friendIds.filter((id) => listed.has(id));
}

module.exports = {
    DEFAULTS, OPTIONS, PrivacyError, refuse,
    choicesOf, saveChoices,
    maySeeLastSeen, announcePresence,
    hidingReadMarks, readMarksShown, withReadMarks,
    assertMayRequestFriend, assertMayAddToGroup,
    authorsHidingStories, maySeeStories, closeFriendIds, storyAudience,
};
