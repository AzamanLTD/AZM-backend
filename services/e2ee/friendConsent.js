'use strict';

const { Prisma } = require('@prisma/client');
const { z } = require('zod');
const protocol = require('./protocol');

const enabled = () => String(process.env.AZM_E2EE_ENABLED).toLowerCase() === 'true';
const deviceId = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const confirmation = z.object({
    deviceId, identityPublicKey: publicKey, signingPublicKey: publicKey,
    peerDeviceId: deviceId, peerIdentityPublicKey: publicKey, peerSigningPublicKey: publicKey,
}).strict();

function signed(device) {
    if (!device) return false;
    const signingPublicKeyB64 = device.signingPublicKey;
    try {
        return protocol.verifyDeviceBinding({
            signingPublicKeyB64, identityPublicKeyB64: device.identityPublicKey,
            bindingSignatureB64: device.bindingSignature,
        }) && protocol.verifySignedPreKeySignature({
            signingPublicKeyB64, signedPreKeyId: device.signedPreKeyId,
            signedPreKeyPublicKeyB64: device.signedPreKeyPublicKey, signatureB64: device.signedPreKeySignature,
        });
    } catch {
        return false;
    }
}

function binding(device) {
    if (!device) return null;
    const { deviceId, identityPublicKey, signingPublicKey, bindingSignature } = device;
    return { deviceId, identityPublicKey, signingPublicKey, identityBindingSignature: bindingSignature };
}

const no = (status, code) => ({ status, body: { success: false, code } });

// Enrollment ids never leave the server. Both approvals concern the same
// pair, so replacing one identity invalidates both approvals. The permanent
// write restriction on the friendship is independent of those approvals.
async function lockedPair(tx, userId, friendshipId, { reading = false } = {}) {
    // A status read uses one repeatable snapshot and never waits for an
    // account write. Approving and sending always recheck under row locks.
    const writeLock = reading ? Prisma.empty : Prisma.sql`FOR UPDATE`;
    if (typeof friendshipId !== 'string' || !friendshipId || friendshipId.length > 100) return null;
    const [friend] = await tx.$queryRaw`
        SELECT "requesterId", "addresseeId", status, "disappearAfterSeconds", "encryptionRequired"
        FROM "Friendship" WHERE id = ${friendshipId}
        AND ("requesterId" = ${userId} OR "addresseeId" = ${userId}) ${writeLock}`;
    if (friend?.status !== 'ACCEPTED' || friend.requesterId === friend.addresseeId) return null;
    const first = friend.requesterId === userId;
    const peerId = first ? friend.addresseeId : friend.requesterId;
    // Hold both membership records in a stable order. A block inserted during
    // this decision needs the referencing key locks on these same user rows.
    const users = await tx.$queryRaw`
        SELECT id FROM "User" WHERE id IN (${userId}, ${peerId})
        AND NOT "isDeleted" AND "banStatus" = 'ACTIVE' ORDER BY id ${writeLock}`;
    if (users.length !== 2 || await tx.userBlock.findFirst({
        where: { OR: [{ blockerId: userId, blockedId: peerId }, { blockerId: peerId, blockedId: userId }] },
        select: { blockerId: true },
    })) return null;
    const pair = { friend, peerId, first, consented: false, peerConsented: false };
    if (!enabled()) return pair;
    const devices = await tx.$queryRaw`
        SELECT "userId", "deviceId", "enrollmentId", "identityPublicKey", "signingPublicKey", "bindingSignature",
               "signedPreKeyId", "signedPreKeyPublicKey", "signedPreKeySignature"
        FROM "E2EEDevice" WHERE "userId" IN (${userId}, ${peerId}) AND "isActive"
        ORDER BY "userId" ${reading ? Prisma.empty : Prisma.sql`FOR SHARE`}`;
    await protocol.init();
    const active = id => {
        const candidates = devices.filter(d => d.userId === id);
        return candidates.length === 1 && signed(candidates[0]) ? candidates[0] : null;
    };
    pair.device = active(userId);
    pair.peerDevice = active(peerId);
    if (!pair.device || !pair.peerDevice) return pair;
    pair.enrollments = {
        requesterEnrollment: (first ? pair.device : pair.peerDevice).enrollmentId,
        addresseeEnrollment: (first ? pair.peerDevice : pair.device).enrollmentId,
    };
    const row = await tx.friendEncryptionConsent.findUnique({ where: { friendshipId } });
    if (row && row.requesterEnrollment === pair.enrollments.requesterEnrollment &&
        row.addresseeEnrollment === pair.enrollments.addresseeEnrollment) {
        pair.consented = first ? row.requesterApproved : row.addresseeApproved;
        pair.peerConsented = first ? row.addresseeApproved : row.requesterApproved;
    }
    return pair;
}

async function mode({ prisma, userId, friendshipId, approve = false, body }) {
    if (approve && !enabled()) return no(503, 'E2EE_NOT_AVAILABLE');
    if (approve && !confirmation.safeParse(body).success) return no(400, 'INVALID_DEVICE_CONFIRMATION');
    return prisma.$transaction(async tx => {
        const pair = await lockedPair(tx, userId, friendshipId, { reading: !approve });
        if (!pair) return no(403, 'E2EE_NO_RELATIONSHIP');
        const { friend, peerId, first, device, peerDevice, peerConsented } = pair;
        let required = friend.encryptionRequired;
        if (approve) {
            if (!device || !peerDevice || body.deviceId !== device.deviceId || body.peerDeviceId !== peerDevice.deviceId ||
                body.identityPublicKey !== device.identityPublicKey || body.signingPublicKey !== device.signingPublicKey ||
                body.peerIdentityPublicKey !== peerDevice.identityPublicKey || body.peerSigningPublicKey !== peerDevice.signingPublicKey) {
                return no(409, 'E2EE_DEVICE_CHANGED');
            }
            if (!pair.consented) {
                const values = {
                    ...pair.enrollments, requesterApproved: first || peerConsented, addresseeApproved: !first || peerConsented,
                };
                await tx.friendEncryptionConsent.upsert({
                    where: { friendshipId }, create: { friendshipId, ...values }, update: values,
                });
                pair.consented = true;
            }
            if (!required && peerConsented) {
                await tx.friendship.update({ where: { id: friendshipId }, data: { encryptionRequired: true } });
                required = true;
            }
        }
        const ready = enabled() && required && pair.consented && peerConsented;
        return { status: 200, body: { success: true, data: {
            friendshipId, accountId: userId, peerId, enabled: enabled(), required, ready,
            consented: pair.consented, peerConsented, device: binding(device), peerDevice: binding(peerDevice),
        } } };
    }, approve ? {} : { isolationLevel: 'RepeatableRead' });
}

module.exports = { mode, lockedPair, enabled };
