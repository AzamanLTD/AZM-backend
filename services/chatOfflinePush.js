// services/chatOfflinePush.js
// =============================================================================
// THE ONE WRITER OF CHAT NOTICES. Every chat message that is stored, over the
// socket, over HTTP, as a forward or as a reply to a story, tells the people
// who are away through here, in the same words.
//
//   friend chat   "Ama Mensah"            "See you at six"
//   group         "Osu Runners"           "Ama Mensah: See you at six"
//   named in it   "Osu Runners"           "Ama Mensah named you: @kofi hello"
//
// Active phones receive a temporary preview instead of an offline push.
// The sender never gets either. Somebody named with @ in a muted group
// can still receive the offline push under the existing mention rule: that
// message is meant for them. The person's own choices, and whether the words
// may be shown on a locked screen, are asked by services/notificationChoices.js.
//
// Call these after the message is stored, without waiting for them. They never
// throw: a failed notice must not turn a stored message into a failed send.
// =============================================================================
'use strict';

const { chatPreview } = require('../utils/chatPreview');
const logger = require('../src/config/logger');
const { mutedUserIds } = require('./chatPreferenceService');
const { PUSH_FIELDS, pushTo } = require('./notificationChoices');
const { personName } = require('./names/personName');
const { activeApps, preview } = require('./chat/foregroundPreview');
const { timedPreview } = require('./chat/inboxPreview');
const { handles } = require('./chat/groupMentions');
const notificationMessageId = require('./chat/notificationMessageId');

const LINE_LENGTH = 100;

// The sign of each kind, and what it is called when it carries no words.
const MEDIA = Object.freeze({
    IMAGE: ['📷', 'Photo'],
    VIDEO: ['🎥', 'Video'],
    AUDIO: ['🎙️', 'Voice note'],
    DOCUMENT: ['📄', 'Document'],
    LINK: ['🔗', 'Link'],
    TICKET_LINK: ['🎟️', 'Ticket'],
});

/** What a message says in one line. */
function lineOf(message) {
    const timed = timedPreview(message);
    if (timed) return timed;
    const type = String(message.messageType || message.type || '').toUpperCase();
    if (type === 'STICKER' || message.stickerAssetPath) return 'Sticker';
    // The name of a document travels as its words.
    const words = String(message.content || '').trim().replace(/\s+/g, ' ');
    const [sign, kind] = MEDIA[type] || (message.mediaUrl ? ['📎', 'Attachment'] : ['', 'New message']);
    const line = `${sign} ${words || kind}`.trim();
    return chatPreview(line, LINE_LENGTH, { codePoints: true, suffix: '…' });
}

/** Whether `text` names this person with @. */
function names(text, username) {
    return Boolean(username && handles(text).has(username.toLowerCase()));
}

// `recipients` is [{ userId, user, named }], the user read with PUSH_FIELDS.
// `noticeFor` writes one person's notice.
async function tellRecipients({ prisma, io, conversation, senderId, sender, recipients, noticeFor }) {
    const others = recipients.filter(r => r.user && r.userId !== senderId);
    const active = await activeApps(io, others);
    const away = others.filter(r => !active.has(r.userId) && r.user.fcmToken);
    await Promise.all([
        preview({ prisma, io, conversation, senderId, sender, recipients: others, active, noticeFor })
            .catch(() => logger.warn('[chatPreview] privacy checks unavailable, preview withheld')),
        tellThoseAway({ prisma, conversation, away, noticeFor }),
    ]);
}

async function tellThoseAway({ prisma, conversation, away, noticeFor }) {
    if (away.length === 0) return;

    const muted = await mutedUserIds(prisma, conversation, away.map((r) => r.userId));
    const targets = away.filter((r) => r.named || !muted.has(r.userId));

    const sent = await Promise.allSettled(targets.map((r) => {
        const notice = noticeFor(r);
        return pushTo(r.user, { ...notice, data: { ...notice.data, recipientId: String(r.userId) } });
    }));
    for (const result of sent) {
        if (result.status === 'rejected') logger.error({ err: result.reason }, '[chatOfflinePush] push failed (non-fatal)');
    }
}

/**
 * Tells the other person in a one-to-one chat. `message` is the stored row with
 * its sender; `line` replaces what it says, as for a reply to a story.
 */
async function pushDirectMessage({ prisma, io, message, line }) {
    try {
        if (!io) return;
        const { friendshipId, senderId, receiverId } = message;
        const privateDelivery = Boolean(message.metadata?.e2ee);
        const user = await prisma.user.findUnique({ where: { id: receiverId }, select: PUSH_FIELDS });
        await tellRecipients({
            prisma, io, senderId, sender: message.sender,
            conversation: { friendshipId },
            recipients: [{ userId: receiverId, user }],
            noticeFor: () => ({
                title: privateDelivery ? 'Azaman' : personName(message.sender, 'A friend'),
                body: privateDelivery ? 'New message' : timedPreview(message) || line || lineOf(message),
                withoutWords: privateDelivery ? 'New message' : 'Sent you a message',
                data: {
                    type: 'FRIEND_CHAT', friendshipId,
                    ...(privateDelivery ? { privateDelivery: '1' } : { senderId: String(senderId) }),
                    route: `/friends/chat/${friendshipId}`, ...notificationMessageId(message),
                },
            }),
        });
    } catch (err) {
        logger.error({ err }, '[chatOfflinePush] direct alert failed (non-fatal)');
    }
}

/** Tells the members of a group. `message` is the stored row with its sender. */
async function pushGroupMessage({ prisma, io, message }) {
    try {
        if (!io) return;
        const { groupId, senderId } = message;
        const members = await prisma.groupMember.findMany({
            where: { groupId, removedAt: null, userId: { not: senderId } },
            select: { userId: true, user: { select: { ...PUSH_FIELDS, username: true } } },
        });
        if (members.length === 0) return;
        const group = await prisma.groupChat.findUnique({ where: { id: groupId }, select: { name: true } });
        const who = personName(message.sender, 'Someone');
        const line = lineOf(message);
        const bindings = message.metadata?.mentionsV1;
        const ids = Array.isArray(bindings) ? new Set(bindings.map((entry) => entry.userId)) : null;
        const legacy = ids || message.metadata?.forwarded ? new Set() : handles(message.content);
        await tellRecipients({
            prisma, io, senderId, sender: message.sender,
            conversation: { groupId },
            recipients: members.map((m) => ({
                ...m,
                named: ids ? ids.has(m.userId) : legacy.has(m.user?.username?.toLowerCase()),
            })),
            noticeFor: ({ named }) => ({
                title: group?.name || 'Group message',
                body: named ? `${who} named you: ${line}` : `${who}: ${line}`,
                withoutWords: named ? `${who} named you` : `${who} sent a message`,
                data: { type: 'GROUP_CHAT', groupId, route: `/group/${groupId}`, ...notificationMessageId(message) },
            }),
        });
    } catch (err) {
        logger.error({ err }, '[chatOfflinePush] group alert failed (non-fatal)');
    }
}

module.exports = { lineOf, names, pushDirectMessage, pushGroupMessage };
