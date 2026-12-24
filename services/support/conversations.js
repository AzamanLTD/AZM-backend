// services/support/conversations.js — the side of the person who writes.
//
// They see their own conversations and Azaman's answers. They never see the
// staff notes, who answered, or who has the conversation.
'use strict';

const { encodeCursor, decodeCursor } = require('../paymentRequestService');
const {
    KINDS, TOPICS, LIMITS, SupportError, invalid, notFound, referenceOf, choice, textOf, imageOf, sendOnceIdOf,
} = require('./rules');
const { ownLink, linkedThing } = require('./links');
const { deskHours, handOutSoon } = require('./routing');
const { tellStaff } = require('./notices');

const HOUR = 60 * 60 * 1000;
const PAGE = 20;
const MESSAGES = 100;
const PREVIEW = 140;

const MESSAGE = { id: true, from: true, text: true, imageUrl: true, createdAt: true };
/** The newest message that both sides can see. */
const LAST_MESSAGE = { where: { from: { not: 'NOTE' } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: MESSAGE };

/** The rows after a cursor. `past` is 'lt' for newest first, 'gt' for oldest first. */
function beyond(field, cursor, past = 'lt') {
    if (!cursor) return {};
    const from = decodeCursor(cursor);
    if (!from) throw invalid('INVALID_CURSOR', 'cursor is not valid.');
    return { OR: [{ [field]: { [past]: from.createdAt } }, { [field]: from.createdAt, id: { [past]: from.id } }] };
}

function pageOf(rows, size, field) {
    const page = rows.slice(0, size);
    const last = rows.length > size ? page[page.length - 1] : null;
    return { page, nextCursor: last ? encodeCursor(last[field], last.id) : null };
}

/** Up to 100 messages, oldest first, and a cursor for the ones before them. */
async function messagesOf(prisma, conversationId, { cursor, notes = false, select = MESSAGE }) {
    const rows = await prisma.supportMessage.findMany({
        where: { conversationId, ...(notes ? {} : { from: { not: 'NOTE' } }), ...beyond('createdAt', cursor) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MESSAGES + 1,
        select,
    });
    const { page, nextCursor } = pageOf(rows, MESSAGES, 'createdAt');
    return { messages: page.reverse(), olderCursor: nextCursor };
}

const previewOf = (message) => message && {
    fromSupport: message.from === 'SUPPORT',
    text: message.text.length > PREVIEW ? `${[...message.text].slice(0, PREVIEW).join('')}…` : message.text,
    hasImage: Boolean(message.imageUrl),
    at: message.createdAt,
};

const seen = (by, message) => Boolean(by && by >= message.createdAt);

const forPerson = (conversation, last) => ({
    id: conversation.id,
    reference: referenceOf(conversation.number),
    kind: conversation.kind,
    topic: conversation.topic,
    status: conversation.status,
    createdAt: conversation.createdAt,
    lastMessageAt: conversation.lastMessageAt,
    unread: Boolean(last && last.from === 'SUPPORT' && !seen(conversation.personSeenAt, last)),
    lastMessage: previewOf(last),
});

const messageForPerson = (conversation, { from, ...message }) => ({
    ...message,
    fromSupport: from === 'SUPPORT',
    // Said only of the person's own messages, and only once someone opened them.
    seenBySupport: from === 'PERSON' ? seen(conversation.supportSeenAt, message) : null,
});

async function listMine(prisma, userId, { cursor, now = new Date() } = {}) {
    const [rows, desk] = await Promise.all([
        prisma.supportConversation.findMany({
            where: { userId, ...beyond('lastMessageAt', cursor) },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            take: PAGE + 1,
            include: { messages: LAST_MESSAGE },
        }),
        deskHours(prisma, now),
    ]);
    const { page, nextCursor } = pageOf(rows, PAGE, 'lastMessageAt');
    return { desk, conversations: page.map((c) => forPerson(c, c.messages[0])), nextCursor };
}

async function readMine(prisma, userId, id, { cursor, now = new Date() } = {}) {
    const conversation = await prisma.supportConversation.findFirst({ where: { id, userId } });
    if (!conversation) throw notFound();
    const [{ messages, olderCursor }, link, desk] = await Promise.all([
        messagesOf(prisma, id, { cursor }), linkedThing(prisma, conversation), deskHours(prisma, now),
    ]);
    const newest = cursor ? null : messages[messages.length - 1];
    if (newest && !seen(conversation.personSeenAt, newest)) {
        await prisma.supportConversation.updateMany({
            where: { id, OR: [{ personSeenAt: null }, { personSeenAt: { lt: newest.createdAt } }] },
            data: { personSeenAt: newest.createdAt },
        });
    }
    return {
        conversation: { ...forPerson(conversation, newest), unread: false, link },
        messages: messages.map((message) => messageForPerson(conversation, message)),
        olderCursor,
        desk,
    };
}

/** One person's writes happen one at a time, so the limits and repeats hold. */
const lockPerson = (tx, userId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`support-person:${userId}`}))`;

async function checkLimits(tx, userId, now, { opening }) {
    const since = (ms) => ({ gte: new Date(now.getTime() - ms) });
    const mine = { authorId: userId, from: 'PERSON' };
    const [opened, lastHour, lastDay] = await Promise.all([
        opening ? tx.supportConversation.count({ where: { userId, createdAt: since(24 * HOUR) } }) : 0,
        tx.supportMessage.count({ where: { ...mine, createdAt: since(HOUR) } }),
        tx.supportMessage.count({ where: { ...mine, createdAt: since(24 * HOUR) } }),
    ]);
    if (opened >= LIMITS.conversationsPerDay) {
        throw new SupportError(429, 'SUPPORT_LIMIT', 'You have opened many conversations today. Write in one of those instead.');
    }
    if (lastHour >= LIMITS.messagesPerHour || lastDay >= LIMITS.messagesPerDay) {
        throw new SupportError(429, 'SUPPORT_LIMIT', 'You have sent many messages. Please wait a while and try again.');
    }
}

/** Open a conversation. The same sendOnceId answers with the first one. */
async function openConversation(prisma, userId, body, { now = new Date(), notificationService } = {}) {
    const input = body || {};
    const kind = choice(input.kind, KINDS, 'INVALID_KIND', 'Choose a problem or feedback.');
    const topic = choice(input.topic, TOPICS, 'INVALID_TOPIC', 'Choose what this is about.');
    const text = textOf(input.text);
    const imageUrl = imageOf(input.imageUrl);
    const sendOnceId = sendOnceIdOf(input.sendOnceId);
    const link = await ownLink(prisma, userId, input.link);

    const { id, created } = await prisma.$transaction(async (tx) => {
        await lockPerson(tx, userId);
        const first = await tx.supportConversation.findUnique({
            where: { userId_sendOnceId: { userId, sendOnceId } }, select: { id: true },
        });
        if (first) return { id: first.id, created: false };
        await checkLimits(tx, userId, now, { opening: true });
        const row = await tx.supportConversation.create({
            data: {
                userId, kind, topic, ...link, sendOnceId,
                createdAt: now, lastMessageAt: now, waitingSince: now, personSeenAt: now,
                messages: { create: { from: 'PERSON', authorId: userId, text, imageUrl, createdAt: now } },
            },
            select: { id: true },
        });
        return { id: row.id, created: true };
    });
    if (created) await handOutSoon(prisma, { now, notificationService });
    return { ...await readMine(prisma, userId, id, { now }), created };
}

/** Write in a conversation. The same sendOnceId answers with the first message. */
async function writeMessage(prisma, userId, id, body, { now = new Date(), notificationService } = {}) {
    const text = textOf(body?.text);
    const imageUrl = imageOf(body?.imageUrl);
    const sendOnceId = sendOnceIdOf(body?.sendOnceId);

    const { before, created } = await prisma.$transaction(async (tx) => {
        await lockPerson(tx, userId);
        const conversation = await lockConversation(tx, id);
        if (!conversation || conversation.userId !== userId) throw notFound();
        const first = await tx.supportMessage.findUnique({
            where: { conversationId_authorId_sendOnceId: { conversationId: id, authorId: userId, sendOnceId } }, select: { id: true },
        });
        if (first) return { created: false };
        await checkLimits(tx, userId, now, { opening: false });

        const at = nextMoment(conversation, now);
        await tx.supportMessage.create({
            data: { conversationId: id, from: 'PERSON', authorId: userId, text, imageUrl, sendOnceId, createdAt: at },
        });
        await tx.supportConversation.update({
            where: { id },
            data: {
                status: conversation.status === 'NEW' ? 'NEW' : 'OPEN',
                lastMessageAt: at, personSeenAt: at, waitingSince: conversation.waitingSince || at,
                // Opened again: whoever had it keeps it only while they are on.
                ...(conversation.status === 'SOLVED' ? { answeredAt: null, keepWhileOff: false } : {}),
            },
        });
        return { before: conversation, created: true };
    });

    if (created) {
        await handOutSoon(prisma, { now, notificationService });
        // Told once, when nothing was owed before; not for every line after it.
        if (before.assignedToId && !before.waitingSince) {
            const still = await prisma.supportConversation.count({ where: { id, assignedToId: before.assignedToId } });
            if (still) await tellStaff(notificationService, before.assignedToId, `There is a new message in ${referenceOf(before.number)}.`);
        }
    }
    return { ...await readMine(prisma, userId, id, { now }), created };
}

/** The conversation, held until the transaction ends so that writes to it queue up. */
async function lockConversation(tx, id) {
    await tx.$queryRaw`SELECT 1 AS locked FROM "SupportConversation" WHERE "id" = ${id} FOR UPDATE`;
    return tx.supportConversation.findUnique({ where: { id } });
}

/** Now, or just after the last message when another server's clock is ahead. */
const nextMoment = (conversation, now) => new Date(Math.max(now.getTime(), conversation.lastMessageAt.getTime() + 1));

module.exports = {
    listMine, readMine, openConversation, writeMessage,
    LAST_MESSAGE, PAGE, beyond, pageOf, messagesOf, previewOf, seen, lockConversation, nextMoment,
};
