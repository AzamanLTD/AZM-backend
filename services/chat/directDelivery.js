'use strict';

const { sessionHandle } = require('../sessionHandle');
const blocks = require('../userBlockService');
const privacy = require('../privacyChoices');
const logger = require('../../src/config/logger');

const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128 && !/\s|\0/.test(id);

// The client stores these only while a thread is open. Treat even a grey
// tick as sensitive. Both people have to permit the signal.
async function maySignal(db, a, b) {
    return await blocks.signalsAllowed(db, a, b) && await privacy.readMarksShown(db, a, b);
}

// A device here is one signed-in app session, including token renewals.
// The current handle comes from the verified socket. A revoked session
// cannot acknowledge delivery, even while its old socket is connected.
async function phoneFor(tx, userId, sid) {
    const sessions = await tx.$queryRaw`
        SELECT "id", "chatDeviceId" FROM "RefreshToken"
        WHERE "userId" = ${userId} AND "door" IS NULL
          AND "revokedAt" IS NULL AND "expiresAt" > CURRENT_TIMESTAMP
        FOR SHARE`;
    const active = sessions.find(({ id }) => sessionHandle(id) === sid);
    return active ? active.chatDeviceId || sid : null;
}

// A receipt confirms a saved copy at one point in time. It is never
// permission to expire a message, remove media or mark the message read.
async function recordDirectDelivery(db, io, socket, payload) {
    const receiverId = socket.user?.id;
    const sid = socket.data?.sid;
    const { friendshipId, messageIds } = payload || {};
    if (!Number.isSafeInteger(receiverId) || receiverId <= 0 || !validId(sid) ||
        !validId(friendshipId) || !Array.isArray(messageIds) ||
        !messageIds.length || messageIds.length > 20 || !messageIds.every(validId)) return;

    const first = await db.$transaction(async (tx) => {
        const deviceId = await phoneFor(tx, receiverId, sid);
        if (!deviceId) return [];
        // Lock in a fixed order so overlapping batches on two phones agree
        // on which receipt was first. Only ordinary, non-expiring text in
        // the actual recipient's accepted friendship can be acknowledged.
        const rows = await tx.$queryRaw`
            SELECT m."id", m."senderId" FROM "DirectMessage" m
            JOIN "Friendship" f ON f."id" = m."friendshipId"
            WHERE f."id" = ${friendshipId} AND f."status" = 'ACCEPTED'
              AND f."disappearAfterSeconds" IS NULL AND m."receiverId" = ${receiverId}
              AND m."senderId" <> m."receiverId"
              AND ((f."requesterId" = m."receiverId" AND f."addresseeId" = m."senderId")
                OR (f."addresseeId" = m."receiverId" AND f."requesterId" = m."senderId"))
              AND m."id" = ANY(${messageIds}::text[]) AND m."messageType" = 'TEXT'
              AND m."deletedAt" IS NULL AND m."expiresAt" IS NULL AND m."disappearAfterSeconds" IS NULL
              AND m."mediaUrl" IS NULL
              AND (m."linkPreview" IS NULL OR m."linkPreview" = 'null'::jsonb)
              AND (m."metadata" IS NULL OR m."metadata" = 'null'::jsonb)
              AND m."replyToId" IS NULL AND m."forwardedFromId" IS NULL AND m."forwardedFromUser" IS NULL
            ORDER BY m."id" FOR UPDATE OF m`;
        if (!rows.length || !await blocks.signalsAllowed(tx, receiverId, rows[0].senderId)) return [];
        const previous = await tx.directDeviceDelivery.findMany({
            where: { messageId: { in: rows.map((m) => m.id) } }, select: { messageId: true },
        });
        await tx.directDeviceDelivery.createMany({
            data: rows.map((m) => ({ messageId: m.id, userId: receiverId, deviceId })), skipDuplicates: true,
        });
        const known = new Set(previous.map((r) => r.messageId));
        return rows.filter((m) => !known.has(m.id));
    });

    if (!first.length || !await maySignal(db, receiverId, first[0].senderId)) return;
    for (const { id, senderId } of first) {
        io.to(`user_${senderId}`).emit('message_delivered', { id, context: 'friend', friendshipId, status: 'delivered' });
    }
}

// Reconcile a lost live event or another sender device without exposing
// receiving devices, their count or any receipt times to the client.
async function withDirectDelivery(db, userId, peerId, messages) {
    const ids = messages.filter((m) => m.senderId === userId && m.receiverId === peerId &&
        !m.isRead && !m.deletedAt && m.status === 'sent').map((m) => m.id);
    if (!ids.length || !db.directDeviceDelivery) return messages;
    try {
        const saved = await db.directDeviceDelivery.findMany({
            where: { messageId: { in: ids }, userId: peerId },
            select: { messageId: true }, distinct: ['messageId'],
        });
        if (!saved.length || !await maySignal(db, userId, peerId)) return messages;
        const delivered = new Set(saved.map((row) => row.messageId));
        return messages.map((m) => delivered.has(m.id) ? { ...m, status: 'delivered' } : m);
    } catch (err) {
        // History remains available during a staged rollout.
        logger.warn({ code: err.code || err.name }, '[chat] delivery marks unavailable');
        return messages;
    }
}

module.exports = { recordDirectDelivery, withDirectDelivery };
