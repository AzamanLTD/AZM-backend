'use strict';

const logger = require('../../src/config/logger');
const { appInFront } = require('../onScreen');
const { choicesOf, mayPush } = require('../notificationChoices');
const { personName } = require('../names/personName');
const { inOurStore, isOurMedia } = require('../ourMedia');

// Only a public avatar on the stored sender relation can be auto-loaded.
// Never pick up a message attachment, forwarded author's photo or draft data.
function publicPhoto(value) {
    if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\\?#]/.test(value)) return null;
    const stored = inOurStore(value);
    if (stored) {
        return stored.resourceType === 'image' && /^azaman\/(users\/)?avatars\//.test(stored.publicId) ? value : null;
    }
    if (isOurMedia(value) && /^(?:https:\/\/[^/]+)?\/uploads\/avatars\/[\w.-]+$/.test(value)) return value;
    // A Google profile photo can remain on an account until the first upload.
    return /^https:\/\/lh[0-9]+\.googleusercontent\.com\/a-?\/[\w=-]+$/.test(value) ? value : null;
}

// Legacy native connections still suppress phone alerts. For a preview we
// also require an explicit foreground report and verified account binding.
function eligible(socket, userId) {
    const account = String(userId);
    return socket.connected !== false && appInFront(socket) &&
        socket.data?.onScreen === true && socket.data.screenUserId === account &&
        (!socket.user || String(socket.user.id) === account) &&
        socket.rooms.has(`user_${account}`);
}

// Read the union of recipient rooms once, even for a large group. The map
// includes older apps with no preview support, each with an empty target set.
async function activeApps(io, recipients) {
    const active = new Map();
    if (!recipients.length || !io?.in) return active;
    const rooms = new Map(recipients.map(r => [`user_${r.userId}`, r.userId]));
    try {
        const sockets = await io.in([...rooms.keys()]).fetchSockets();
        for (const socket of sockets) {
            if (!appInFront(socket)) continue;
            for (const room of socket.rooms || []) {
                const id = rooms.get(room);
                if (!id) continue;
                if (!active.has(id)) active.set(id, new Map());
                if (socket.id && eligible(socket, id)) active.get(id).set(socket.id, socket);
            }
        }
    } catch (_) {
        logger.warn('[chatPreview] presence unavailable, retaining phone alerts');
    }
    return active;
}

async function preview({ prisma, io, senderId, sender, conversation, recipients, active, noticeFor }) {
    const targets = recipients.filter(r => active.get(r.userId)?.size && mayPush(r.user, { kind: 'messages' }));
    if (!targets.length || !Number.isInteger(senderId) || senderId <= 0) return;
    const ids = targets.map(r => r.userId);
    // Fail closed for previews. One privacy read per table, independent of
    // the number of people, devices or group mentions.
    const [quiet, blocks] = await Promise.all([
        prisma.chatPreference.findMany({
            where: { ...conversation, userId: { in: ids }, OR: [{ mutedAt: { not: null } }, { archivedAt: { not: null } }] },
            select: { userId: true },
        }),
        prisma.userBlock.findMany({
            where: { OR: [
                { blockerId: senderId, blockedId: { in: ids } },
                { blockerId: { in: ids }, blockedId: senderId },
            ] },
            select: { blockerId: true, blockedId: true },
        }),
    ]);
    const hidden = new Set(quiet.map(row => row.userId));
    for (const row of blocks) hidden.add(row.blockerId === senderId ? row.blockedId : row.blockerId);
    const author = sender?.id === senderId ? sender : null;
    const photo = publicPhoto(author?.profilePictureUrl);
    const identity = {
        senderId: String(senderId),
        ...(conversation.groupId ? { senderName: personName(author, 'Someone') } : {}),
        ...(photo ? { senderPhotoUrl: photo } : {}),
    };
    for (const target of targets) {
        const { userId, user } = target;
        if (hidden.has(userId) || userId === senderId) continue;
        const { title, body, withoutWords, data } = noticeFor(target);
        if (!data.messageId) continue;
        const payload = {
            userId: String(userId), title,
            body: choicesOf(user).messageText ? body : withoutWords,
            data: data.privateDelivery === '1' ? data : { ...data, ...identity },
        };
        for (const socket of active.get(userId).values()) {
            // Recheck after the database read. Never broadcast to the account
            // room, which also contains portal sessions and sleeping phones.
            if (!eligible(socket, userId)) continue;
            try {
                const channel = socket.volatile || io.to(socket.id).volatile;
                channel.emit('chat_preview', payload);
            } catch (_) {
                logger.warn('[chatPreview] could not reach an active device');
            }
        }
    }
}

module.exports = { activeApps, preview };
