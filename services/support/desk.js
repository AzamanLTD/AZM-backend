// services/support/desk.js — the staff side: reading, answering, notes, handing
// over and closing. Nobody works on a conversation they wrote themselves, and
// only the person who has a conversation answers or closes it.
'use strict';

const { audit } = require('../../utils/audit');
const { ACTIVE_ACCOUNT } = require('../teamBadgeService');
const { OWED, TOPICS, SupportError, invalid, notFound, referenceOf, numberOf, choice, textOf, sendOnceIdOf } = require('./rules');
const { linkedThing } = require('./links');
const { isOn } = require('./shifts');
const { tellPerson, tellStaff } = require('./notices');
const { LAST_MESSAGE, PAGE, beyond, pageOf, messagesOf, previewOf, seen, lockConversation, nextMoment } = require('./conversations');

const PERSON = { id: true, azamanId: true, username: true, displayName: true, profilePictureUrl: true };
const STAFF = { id: true, username: true, displayName: true };
const MESSAGE = { id: true, from: true, text: true, imageUrl: true, createdAt: true, author: { select: STAFF } };

const VIEWS = {
    mine: { where: (me) => ({ assignedToId: me, status: { not: 'SOLVED' } }), field: 'lastMessageAt', direction: 'desc' },
    // The longest wait first, as they are given out.
    waiting: { where: () => ({ assignedToId: null, status: { in: OWED } }), field: 'waitingSince', direction: 'asc' },
    all: { where: () => ({}), field: 'lastMessageAt', direction: 'desc' },
    solved: { where: () => ({ status: 'SOLVED' }), field: 'lastMessageAt', direction: 'desc' },
};

const forStaff = (conversation, last) => ({
    id: conversation.id,
    reference: referenceOf(conversation.number),
    kind: conversation.kind,
    topic: conversation.topic,
    status: conversation.status,
    createdAt: conversation.createdAt,
    lastMessageAt: conversation.lastMessageAt,
    waitingSince: conversation.waitingSince,
    person: conversation.user,
    assignedTo: conversation.assignedTo,
    lastMessage: previewOf(last),
});

/** "S-1042" finds that conversation; anything else, people by name or Azaman ID. */
function search(q) {
    const text = typeof q === 'string' ? q.trim().slice(0, 100) : '';
    if (!text) return {};
    const contains = { contains: text, mode: 'insensitive' };
    const number = numberOf(text);
    return {
        OR: [
            ...(number ? [{ number }] : []),
            { user: { is: { OR: [{ username: contains }, { displayName: contains }, { azamanId: contains }] } } },
        ],
    };
}

async function listForDesk(prisma, me, { view = 'mine', cursor, q } = {}) {
    if (!Object.hasOwn(VIEWS, view)) throw invalid('INVALID_VIEW', 'view must be mine, waiting, all or solved.');
    const { where, field, direction } = VIEWS[view];
    const rows = await prisma.supportConversation.findMany({
        where: { AND: [where(me), { userId: { not: me } }, search(q), beyond(field, cursor, direction === 'asc' ? 'gt' : 'lt')] },
        orderBy: [{ [field]: direction }, { id: direction }],
        take: PAGE + 1,
        include: { user: { select: PERSON }, assignedTo: { select: STAFF }, messages: LAST_MESSAGE },
    });
    const { page, nextCursor } = pageOf(rows, PAGE, field);
    return { conversations: page.map((c) => forStaff(c, c.messages[0])), nextCursor };
}

/** Unanswered ones: mine, and those nobody has. */
async function deskCounts(prisma, me) {
    const owed = { status: { in: OWED }, userId: { not: me } };
    const [mine, waiting] = await Promise.all([
        prisma.supportConversation.count({ where: { ...owed, assignedToId: me } }),
        prisma.supportConversation.count({ where: { ...owed, assignedToId: null } }),
    ]);
    return { mine, waiting };
}

const newestFromPerson = (db, conversationId) => db.supportMessage.findFirst({
    where: { conversationId, from: 'PERSON' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true },
});

async function readForDesk(prisma, me, id, { cursor } = {}) {
    const conversation = await prisma.supportConversation.findFirst({
        where: { id, userId: { not: me } },
        include: {
            user: { select: { ...PERSON, createdAt: true } }, assignedTo: { select: STAFF }, messages: LAST_MESSAGE,
        },
    });
    if (!conversation) throw notFound();
    const [{ messages, olderCursor }, link] = await Promise.all([
        messagesOf(prisma, id, { cursor, notes: true, select: MESSAGE }), linkedThing(prisma, conversation),
    ]);
    // What was on this page has been seen. A message that came in since has not.
    const shown = cursor ? null : messages.findLast((message) => message.from === 'PERSON');
    if (shown && !seen(conversation.supportSeenAt, shown)) {
        await prisma.supportConversation.updateMany({
            where: { id, OR: [{ supportSeenAt: null }, { supportSeenAt: { lt: shown.createdAt } }] },
            data: { supportSeenAt: shown.createdAt },
        });
    }
    return {
        conversation: { ...forStaff(conversation, conversation.messages[0]), link },
        messages: messages.map(({ author, ...message }) => ({
            ...message,
            author: message.from === 'PERSON' ? null : author,
            seenByPerson: message.from === 'SUPPORT' ? seen(conversation.personSeenAt, message) : null,
        })),
        olderCursor,
    };
}

/** The conversation, locked, for a member of staff who did not write it. */
async function lockForStaff(tx, me, id) {
    const conversation = await lockConversation(tx, id);
    if (!conversation || conversation.userId === me) throw notFound();
    return conversation;
}

function mustHave(conversation, me) {
    if (conversation.assignedToId && conversation.assignedToId !== me) {
        throw new SupportError(409, 'HELD_BY_ANOTHER', 'Someone else has this conversation. Take it over first.');
    }
}

/** What to store when `me` works on it: a conversation nobody has becomes theirs. */
const take = (conversation, me, at) => (conversation.assignedToId === me ? {} : { assignedToId: me, assignedAt: at, answeredAt: null });

const sentBefore = (tx, conversationId, authorId, sendOnceId) => tx.supportMessage.findUnique({
    where: { conversationId_authorId_sendOnceId: { conversationId, authorId, sendOnceId } }, select: { id: true },
});

/**
 * Answer, and leave it with the person or solved. If they wrote something the
 * staff member has not seen, it stays open: an answer to the message before
 * must not hide the new one.
 */
async function answer(prisma, me, id, body, { now = new Date(), notificationService } = {}) {
    const text = textOf(body?.text);
    const sendOnceId = sendOnceIdOf(body?.sendOnceId);
    const wanted = choice(body?.status ?? 'WAITING', ['WAITING', 'SOLVED'], 'INVALID_STATUS', 'status must be WAITING or SOLVED.');

    const answered = await prisma.$transaction(async (tx) => {
        const conversation = await lockForStaff(tx, me, id);
        if (await sentBefore(tx, id, me, sendOnceId)) return null;
        mustHave(conversation, me);
        const at = nextMoment(conversation, now);
        const newest = await newestFromPerson(tx, id);
        const missed = Boolean(newest && !seen(conversation.supportSeenAt, newest));
        await tx.supportMessage.create({
            data: { conversationId: id, from: 'SUPPORT', authorId: me, text, sendOnceId, createdAt: at },
        });
        const mine = take(conversation, me, at);
        await tx.supportConversation.update({
            where: { id },
            data: {
                ...mine,
                answeredAt: (mine.assignedToId ? null : conversation.answeredAt) || at,
                keepWhileOff: false,
                status: missed ? 'OPEN' : wanted,
                waitingSince: missed ? newest.createdAt : null,
                lastMessageAt: at,
            },
        });
        return conversation;
    });
    if (answered) await tellPerson(notificationService, answered);
    return { ...await readForDesk(prisma, me, id), created: Boolean(answered) };
}

/**
 * Write to somebody first: a conversation that starts with our own message and
 * waits for them. It is the writer's until the person answers.
 */
async function writeFirst(prisma, me, userId, body, { actor, ipAddress, now = new Date(), notificationService } = {}) {
    const to = Number(userId);
    const text = textOf(body?.text);
    const topic = choice(body?.topic ?? 'ACCOUNT', TOPICS, 'INVALID_TOPIC', 'Choose what this is about.');
    // Beside the person's own ids, which are kept in the same column.
    const sendOnceId = `staff:${me}:${sendOnceIdOf(body?.sendOnceId)}`;
    if (to === me) throw new SupportError(409, 'OWN_CONVERSATION', 'You cannot write to yourself.');
    const person = Number.isInteger(to) && to > 0
        ? await prisma.user.findFirst({ where: { id: to, isDeleted: false }, select: { id: true } }) : null;
    if (!person) throw new SupportError(404, 'USER_NOT_FOUND', 'There is no such person.');

    const { id, created } = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`support-person:${to}`}))`;
        const first = await tx.supportConversation.findUnique({ where: { userId_sendOnceId: { userId: to, sendOnceId } }, select: { id: true } });
        if (first) return { id: first.id, created: null };
        const row = await tx.supportConversation.create({
            data: {
                userId: to, kind: 'PROBLEM', topic, status: 'WAITING', sendOnceId,
                assignedToId: me, assignedAt: now, answeredAt: now, supportSeenAt: now, createdAt: now, lastMessageAt: now,
                messages: { create: { from: 'SUPPORT', authorId: me, text, createdAt: now } },
            },
        });
        await record(tx, { actor, ipAddress }, 'WRITE_TO_PERSON', row, { to });
        return { id: row.id, created: row };
    });
    if (created) await tellPerson(notificationService, created);
    return { ...await readForDesk(prisma, me, id), created: Boolean(created) };
}

/** A note for staff. It changes nothing the person can see. */
async function addNote(prisma, me, id, body, { now = new Date() } = {}) {
    const text = textOf(body?.text);
    const sendOnceId = sendOnceIdOf(body?.sendOnceId);
    const created = await prisma.$transaction(async (tx) => {
        const conversation = await lockForStaff(tx, me, id);
        if (await sentBefore(tx, id, me, sendOnceId)) return false;
        await tx.supportMessage.create({
            data: { conversationId: id, from: 'NOTE', authorId: me, text, sendOnceId, createdAt: nextMoment(conversation, now) },
        });
        return true;
    });
    return { ...await readForDesk(prisma, me, id), created };
}

const record = (tx, { actor, ipAddress }, action, conversation, metadata) => audit(tx, {
    actorId: actor.id, actorName: actor.username, action, targetType: 'SUPPORT_CONVERSATION', targetId: conversation.id, ipAddress,
    metadata: { reference: referenceOf(conversation.number), ...metadata },
}, { throwOnError: true });

/**
 * Give it to someone by hand: oneself, or anyone with the support right, on or
 * off. Someone who is off keeps it until they have been on.
 */
async function handOver(prisma, id, toUserId, { actor, ipAddress, now = new Date(), notificationService }) {
    const to = Number(toUserId);
    if (!Number.isInteger(to) || to <= 0) throw invalid('INVALID_USER', 'Choose a person from the list.');

    const moved = await prisma.$transaction(async (tx) => {
        const conversation = await lockForStaff(tx, actor.id, id);
        const agent = await tx.supportAgent.findFirst({
            where: { userId: to, user: ACTIVE_ACCOUNT }, include: { shifts: true },
        });
        if (!agent && to !== actor.id) throw new SupportError(404, 'NOT_A_SUPPORT_PERSON', 'This person does not have the support right.');
        if (to === conversation.userId) throw new SupportError(409, 'OWN_CONVERSATION', 'This person wrote the conversation.');
        if (conversation.assignedToId === to) return null;
        await tx.supportConversation.update({
            where: { id },
            data: { assignedToId: to, assignedAt: now, answeredAt: null, keepWhileOff: !(agent && isOn(agent, now)) },
        });
        await record(tx, { actor, ipAddress }, 'HAND_OVER_SUPPORT_CONVERSATION', conversation, { from: conversation.assignedToId, to });
        return conversation;
    });
    if (moved && to !== actor.id) await tellStaff(notificationService, to, `${referenceOf(moved.number)} was handed over to you.`);
    return readForDesk(prisma, actor.id, id);
}

async function changeStatus(prisma, id, status, { actor, ipAddress, now = new Date() }) {
    choice(status, ['OPEN', 'WAITING', 'SOLVED'], 'INVALID_STATUS', 'status must be OPEN, WAITING or SOLVED.');
    await prisma.$transaction(async (tx) => {
        const conversation = await lockForStaff(tx, actor.id, id);
        if (conversation.status === status) return;
        mustHave(conversation, actor.id);
        if (status !== 'OPEN') {
            const newest = await newestFromPerson(tx, id);
            if (newest && !seen(conversation.supportSeenAt, newest)) {
                throw new SupportError(409, 'NEW_MESSAGE', 'The person has written again. Read it first.');
            }
        }
        if (status === 'WAITING' && await tx.supportMessage.count({ where: { conversationId: id, from: 'SUPPORT' } }) === 0) {
            throw new SupportError(409, 'NOT_ANSWERED', 'Nobody has answered yet, so the person has nothing to reply to.');
        }
        await tx.supportConversation.update({
            where: { id },
            data: {
                ...take(conversation, actor.id, now),
                keepWhileOff: false,
                status,
                waitingSince: status === 'OPEN' ? conversation.waitingSince || now : null,
            },
        });
        await record(tx, { actor, ipAddress }, 'CHANGE_SUPPORT_STATUS', conversation, { from: conversation.status, to: status });
    });
    return readForDesk(prisma, actor.id, id);
}

module.exports = { listForDesk, readForDesk, deskCounts, answer, writeFirst, addNote, handOver, changeStatus };
