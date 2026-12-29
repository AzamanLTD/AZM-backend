'use strict';

const { z } = require('zod');
const { isDeepStrictEqual } = require('node:util');
const blocks = require('../userBlockService');
const { readLocalId, findSent } = require('../chat/sendOnce');
const { WITH_SENDER, deliverFriendMessage } = require('../chat/friendMessageDelivery');
const { expiryOf } = require('../chat/disappearing');

const integer = z.number().int().min(0).max(2147483647);
const device = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const bytes = (min, max = min) => z.string().max(Math.ceil(max / 3) * 4).refine(value => {
    const raw = Buffer.from(value, 'base64');
    return raw.length >= min && raw.length <= max && raw.toString('base64') === value;
});
const request = z.object({
    localId: z.string().min(1).max(100),
    e2ee: z.object({
        v: z.literal(1), deviceId: device, ik: bytes(32),
        recipientDeviceId: device, recipientIdentity: bytes(32),
        init: z.object({ ek: bytes(32), spkId: integer, otpkId: integer.nullable() }).strict().optional(),
        h: z.object({ dh: bytes(32), pn: integer, n: integer }).strict(),
        nonce: bytes(12), ct: bytes(17, 32768),
    }).strict(),
}).strict();

function refused(status, code) {
    return { status, body: { success: false, code } };
}

// This relay is intentionally opt-in. Invalid or disabled envelopes must never
// continue into the ordinary text, attachment, link-preview or sticker paths.
async function relay({ prisma, io, userId, friendshipId, body }) {
    if (String(process.env.AZM_E2EE_ENABLED).toLowerCase() !== 'true') {
        return refused(503, 'E2EE_NOT_AVAILABLE');
    }
    const parsed = request.safeParse(body);
    if (!parsed.success || !readLocalId(body.localId).localId) return refused(400, 'INVALID_ENVELOPE');
    const { localId, e2ee } = parsed.data;
    const scope = { friendshipId, senderId: userId };
    const result = await prisma.$transaction(async tx => {
        // Order send attempts on this friendship so that a lost response can
        // be retried using the same envelope without a second delivery.
        const [friend] = await tx.$queryRaw`
            SELECT "requesterId", "addresseeId", "status", "disappearAfterSeconds"
            FROM "Friendship" WHERE "id" = ${friendshipId}
              AND ("requesterId" = ${userId} OR "addresseeId" = ${userId}) FOR UPDATE`;
        if (friend?.status !== 'ACCEPTED') return refused(403, 'E2EE_NO_RELATIONSHIP');
        const receiverId = friend.requesterId === userId ? friend.addresseeId : friend.requesterId;
        if (await blocks.isBlockedBetween(tx, userId, receiverId)) return refused(403, 'E2EE_NO_RELATIONSHIP');
        const prior = await findSent(tx.directMessage, { scope, localId });
        if (prior) {
            if (!isDeepStrictEqual(prior.metadata?.e2ee, e2ee)) return refused(409, 'MESSAGE_ID_CONFLICT');
            return { id: prior.id };
        }
        const devices = await tx.$queryRaw`
            SELECT "userId", "deviceId", "identityPublicKey", "signedPreKeyId", "signingPublicKey", "bindingSignature"
              FROM "E2EEDevice" WHERE "userId" IN (${userId}, ${receiverId}) AND "isActive"
              ORDER BY "userId" FOR SHARE`;
        const sender = devices.find(d => d.userId === userId);
        const peer = devices.find(d => d.userId === receiverId);
        if (devices.length !== 2 || sender?.deviceId !== e2ee.deviceId || sender.identityPublicKey !== e2ee.ik ||
            peer?.deviceId !== e2ee.recipientDeviceId || peer.identityPublicKey !== e2ee.recipientIdentity ||
            (e2ee.init && peer.signedPreKeyId !== e2ee.init.spkId)) return refused(409, 'E2EE_DEVICE_CHANGED');
        if (e2ee.init?.otpkId != null && !await tx.e2eeOneTimePreKey.findFirst({
            where: { userId: receiverId, deviceId: peer.deviceId, keyId: e2ee.init.otpkId, claimedBy: userId, isUsed: true },
            select: { id: true },
        })) return refused(409, 'E2EE_KEY_UNAVAILABLE');
        const message = await tx.directMessage.create({
            data: {
                ...scope, receiverId, localId, sendOnceId: localId, messageType: 'TEXT', content: '',
                metadata: { e2ee, signingPublicKey: sender.signingPublicKey, bindingSignature: sender.bindingSignature },
                ...expiryOf(friend),
            },
            include: WITH_SENDER,
        });
        return { id: message.id, message };
    });
    if (result.status) return result;
    if (result.message) {
        await deliverFriendMessage({ prisma, io, message: result.message, line: 'New message' });
    }
    return { status: 201, body: { success: true, id: result.id, localId, friendshipId, encrypted: true } };
}

module.exports = { relay };
