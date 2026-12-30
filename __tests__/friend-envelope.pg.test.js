'use strict';

const { randomBytes } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { seedUser } = require('./helpers/factories');
const { E2EEKeyService } = require('../services/e2ee/keyService');
const { relay } = require('../services/e2ee/friendRelay');
const { editRefusal } = require('../services/chat/messageActs');
const { sendMessage, editMessage, getMessages } = require('../controllers/directMessageController');
const { mode } = require('../services/e2ee/friendConsent');
const { edit } = require('../services/chat/messageActs');
const { pushDirectMessage } = require('../services/chatOfflinePush');
jest.mock('../services/chatOfflinePush', () => ({ pushDirectMessage: jest.fn() }));

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const bytes = n => randomBytes(n).toString('base64');
suite('Friendship-scoped envelope delivery', () => {
    const prisma = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
    const was = process.env.AZM_E2EE_ENABLED;
    let alice, bob, outsider, friendshipId, a, b;
    const service = new E2EEKeyService(prisma);
    const send = body => relay({ prisma, userId: alice.id, friendshipId, body });
    const fixtureDevice = async userId => {
        const client = require('libsodium-wrappers');
        await client.ready;
        const keys = client.crypto_sign_keypair();
        const encode = value => Buffer.from(value).toString('base64');
        const sign = text => encode(client.crypto_sign_detached(Buffer.from(text), keys.privateKey));
        const signingPublicKey = encode(keys.publicKey);
        const identityPublicKey = encode(client.crypto_box_keypair().publicKey);
        const signedPreKeyPublicKey = encode(client.crypto_box_keypair().publicKey);
        return prisma.e2eeDevice.create({ data: {
            userId, deviceId: bytes(9).replace(/[^a-zA-Z0-9]/g, 'a'), identityPublicKey, signingPublicKey,
            bindingSignature: sign(`azaman-e2ee-v1-device-bind|${identityPublicKey}|${signingPublicKey}`),
            signedPreKeyId: 2, signedPreKeyPublicKey,
            signedPreKeySignature: sign(`azaman-e2ee-v1-spk|2|${signedPreKeyPublicKey}`), isActive: true,
        } });
    };
    const approve = (own, peer, more = {}, client = prisma) => mode({
        prisma: client, friendshipId, userId: own.userId, approve: true, body: {
            deviceId: own.deviceId, identityPublicKey: own.identityPublicKey, signingPublicKey: own.signingPublicKey,
            peerDeviceId: peer.deviceId, peerIdentityPublicKey: peer.identityPublicKey, peerSigningPublicKey: peer.signingPublicKey,
            ...more,
        },
    });
    const open = async () => {
        expect((await approve(a, b)).status).toBe(200);
        expect((await approve(b, a)).body.data.ready).toBe(true);
    };
    const summary = user => mode({ prisma, friendshipId, userId: user.id });
    const sample = () => ({ localId: bytes(12), e2ee: {
        v: 1, deviceId: a.deviceId, ik: a.identityPublicKey,
        recipientDeviceId: b.deviceId, recipientIdentity: b.identityPublicKey,
        init: { ek: bytes(32), spkId: 2, otpkId: null },
        h: { dh: bytes(32), pn: 0, n: 0 }, nonce: bytes(12), ct: bytes(44),
    } });
    beforeAll(async () => {
        process.env.AZM_E2EE_ENABLED = 'true';
        [alice, bob, outsider] = await Promise.all([seedUser(prisma), seedUser(prisma), seedUser(prisma)]);
        [a,b] = await Promise.all([fixtureDevice(alice.id), fixtureDevice(bob.id)]);
        friendshipId = (await prisma.friendship.create({ data: {
            requesterId: bob.id, addresseeId: alice.id, status: 'ACCEPTED',
        } })).id;
    });
    afterAll(async () => {
        if (was == null) delete process.env.AZM_E2EE_ENABLED;
        else process.env.AZM_E2EE_ENABLED = was;
        await prisma.$disconnect();
    });
    test('a fresh directory can enroll its first signed device before any fingerprint lookup', async () => {
        // Generate on the client side without initializing the server protocol.
        const client = require('libsodium-wrappers');
        await client.ready;
        const keys = client.crypto_sign_keypair();
        const encode = value => Buffer.from(value).toString('base64');
        const sign = text => encode(client.crypto_sign_detached(Buffer.from(text), keys.privateKey));
        const signingPublicKey = encode(keys.publicKey);
        const identityPublicKey = encode(client.crypto_box_keypair().publicKey);
        const publicKey = encode(client.crypto_box_keypair().publicKey);
        const entry = await service.registerDevice({
            userId: outsider.id, deviceId: 'first-device', signingPublicKey, identityPublicKey,
            identityBindingSignature: sign(`azaman-e2ee-v1-device-bind|${identityPublicKey}|${signingPublicKey}`),
            signedPreKey: { keyId: 1, publicKey, signature: sign(`azaman-e2ee-v1-spk|1|${publicKey}`) },
        });
        expect(entry.deviceId).toBe('first-device');
    });
    test('the REST handler refuses an envelope while disabled even with ordinary content attached', async () => {
        process.env.AZM_E2EE_ENABLED = 'false';
        try {
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            await sendMessage({ params: { friendshipId }, user: alice, app: { get: () => prisma },
                body: { ...sample(), content: 'never relay' } }, res);
            expect(res.status).toHaveBeenCalledWith(503);
        } finally { process.env.AZM_E2EE_ENABLED = 'true'; }
    });
    test('reject mixed cleartext, invalid headers, missing ids and unregistered device changes', async () => {
        for (const patch of [{ content:'hello' }, { localId:'' }, { mediaUrl:'not allowed' }]) {
            expect((await send({ ...sample(), ...patch })).status).toBe(400);
        }
        const body = sample();
        body.e2ee.h.n = -1;
        expect((await send(body)).status).toBe(400);
        body.e2ee.h.n = 0;
        body.e2ee.recipientIdentity = bytes(32);
        expect((await send(body)).status).toBe(409);
        expect(await prisma.directMessage.count({ where: { friendshipId } })).toBe(0);
    });
    test('both participants must confirm the same active signed pair and the directory never claims a prekey', async () => {
        const claimed = await prisma.e2eeOneTimePreKey.count({ where: { claimedBy: alice.id } });
        expect((await summary(outsider)).status).toBe(403);
        expect((await approve({ ...a, userId: outsider.id }, b)).status).toBe(403);
        expect((await summary(alice)).body.data).toMatchObject({
            accountId: alice.id, peerId: bob.id, enabled: true, ready: false, required: false,
            peerDevice: { identityBindingSignature: b.bindingSignature, identityPublicKey: b.identityPublicKey },
        });
        expect((await approve(a, b, { peerSigningPublicKey: bytes(32) })).status).toBe(409);
        expect((await approve(a, b, { peerConsented: true })).status).toBe(400);
        const [one, two] = await Promise.all([approve(a, b), approve(a, b)]);
        for (const answer of [one, two]) {
            expect(answer.body.data).toMatchObject({ consented: true, peerConsented: false, required: false, ready: false });
        }
        for (const [user, pending] of [[alice, true], [bob, false]]) {
            const history = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            await getMessages({ params: { friendshipId }, app: { get: () => prisma }, user, query: {} }, history);
            expect(history.status).toHaveBeenCalledWith(200);
            expect(history.json).toHaveBeenCalledWith(expect.objectContaining({
                encryptionRequired: false, encryptionPending: pending,
            }));
        }
        expect((await send(sample())).body.code).toBe('E2EE_CONSENT_REQUIRED');
        expect(await prisma.e2eeOneTimePreKey.count({ where: { claimedBy: alice.id } })).toBe(claimed);
        await expect(prisma.friendship.update({ where: { id: friendshipId }, data: { encryptionRequired: true } })).rejects.toThrow();
        expect((await approve(b, a)).body.data).toMatchObject({ required: true, ready: true });
    });

    test('only a current peer can claim a key, and the key must belong to that device', async () => {
        await open();
        await prisma.e2eeOneTimePreKey.create({ data: {
            userId:bob.id, deviceId:b.deviceId, keyId:4, publicKey:bytes(32),
        } });
        await expect(service.fetchBundle(bob.id, { claimantId: outsider.id, friendshipId }))
            .rejects.toMatchObject({ statusCode:403 });
        const body = sample();
        body.e2ee.init.otpkId = 4;
        expect((await send(body)).status).toBe(409);
        const bundle = await service.fetchBundle(bob.id, { claimantId:alice.id, friendshipId });
        expect(bundle.bindingSignature).toBe(b.bindingSignature);
        expect(bundle.oneTimePreKey.keyId).toBe(4);
        expect((await send(body)).status).toBe(201);
    });
    test('retrying the same payload creates one record with no words or preview', async () => {
        await open();
        pushDirectMessage.mockClear();
        const body = sample();
        const [one, two] = await Promise.all([send(body),send(body)]);
        expect(one.status).toBe(201);
        expect(two.body).toEqual(one.body);
        expect(pushDirectMessage).toHaveBeenCalledTimes(1);
        expect(pushDirectMessage.mock.calls[0][0].line).toBe('New message');
        const row = await prisma.directMessage.findUnique({ where:{id:one.body.id} });
        expect(row.content).toBe('');
        expect(row.metadata.e2ee).toEqual(body.e2ee);
        expect(editRefusal(row,'TEXT','new message')).toBe('not_allowed');
        body.e2ee.ct = bytes(52);
        expect((await send(body)).status).toBe(409);
    });
    test('revocation refuses even a retry and reactivation cannot restore old approvals', async () => {
        await open();
        const packet = sample();
        expect((await send(packet)).status).toBe(201);
        await service.deactivateDevice({ userId: bob.id, deviceId: b.deviceId });
        expect((await send(packet)).body.code).toBe('E2EE_DEVICE_CHANGED');
        expect((await summary(alice)).body.data).toMatchObject({ required: true, ready: false, peerDevice: null });
        expect((await approve(a, b)).status).toBe(409);
        await prisma.e2eeDevice.update({ where: { id: b.id }, data: { isActive: true } });
        expect((await summary(bob)).body.data).toMatchObject({ required: true, ready: false, consented: false });
        expect((await approve(b, a)).body.data.ready).toBe(false);
        expect((await send(sample())).body.code).toBe('E2EE_CONSENT_REQUIRED');
        const renewed = await Promise.all([approve(a, b), approve(b, a)]);
        expect(renewed.map(r => r.status)).toEqual([200, 200]);
        expect((await summary(alice)).body.data.ready).toBe(true);
        await prisma.e2eeDevice.update({ where: { id: b.id }, data: { bindingSignature: bytes(64) } });
        expect((await send(sample())).body.code).toBe('E2EE_DEVICE_CHANGED');
        expect((await approve(a, b)).status).toBe(409);
        await prisma.e2eeDevice.update({ where: { id: b.id }, data: { bindingSignature: b.bindingSignature } });
    });

    test('old writers racing the second approval cannot persist a plaintext reply, and turning off the relay keeps that restriction', async () => {
        const peer = await seedUser(prisma);
        const peerDevice = await fixtureDevice(peer.id);
        const thread = await prisma.friendship.create({ data: {
            requesterId: alice.id, addresseeId: peer.id, status: 'ACCEPTED',
        } });
        const original = friendshipId;
        friendshipId = thread.id;
        const clear = { friendshipId, senderId: alice.id, receiverId: peer.id, content: 'ordinary before approval' };
        try {
            const old = await prisma.directMessage.create({ data: clear });
            // Keep the old writer on the side that has not approved yet.
            // Otherwise a first-approval lock alone could pass this test.
            await approve(peerDevice, a);
            // Begin an old writer while the second approval is still uncommitted.
            // A non-locking trigger would see the earlier public mode.
            let stale;
            await prisma.$transaction(async tx => {
                const confirmed = await approve(a, peerDevice, {}, { $transaction: work => work(tx) });
                expect(confirmed.body.data.ready).toBe(true);
                stale = prisma.directMessage.create({ data: clear }).then(() => 'saved', error => error.message);
            });
            expect(await stale).toContain('E2EE_REQUIRED');
            process.env.AZM_E2EE_ENABLED = 'false';
            expect((await summary(alice)).body.data).toMatchObject({
                required: true, enabled: false, ready: false, device: null, peerDevice: null,
            });
            expect((await approve(a, peerDevice)).status).toBe(503);
            await expect(prisma.friendship.update({ where: { id: friendshipId }, data: { encryptionRequired: false } })).rejects.toThrow();
            await expect(prisma.directMessage.create({ data: { ...clear, replyToText: 'exposed' } })).rejects.toThrow();
            await expect(prisma.directMessage.update({ where: { id: old.id }, data: { content: 'new' } })).rejects.toThrow();
            const req = { params: { friendshipId, id: old.id }, app: { get: () => prisma }, user: alice };
            for (const [handler, body] of [[sendMessage, { content: 'private', replyToText: 'quote' }], [editMessage, { newContent: 'changed' }]]) {
                const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
                await handler({ ...req, body }, res);
                expect(res.status).toHaveBeenCalledWith(409);
                expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'E2EE_REQUIRED' }));
            }
            expect(await edit({ prisma }, alice.id, { messageId: old.id, newContent: 'blocked', context: 'friend' }))
                .toMatchObject({ ok: false, reason: 'E2EE_REQUIRED' });
            const record = await prisma.directMessage.create({ data: { ...clear, messageType: 'BILL_PAY_REQUEST', content: 'Bill' } });
            expect(record.messageType).toBe('BILL_PAY_REQUEST');
            const history = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            await getMessages({ ...req, query: { view: 'transactions' } }, history);
            expect(history.status).toHaveBeenCalledWith(200);
            expect(history.json).toHaveBeenCalledWith(expect.objectContaining({
                encryptionRequired: true, view: 'transactions',
                messages: [expect.objectContaining({ id: record.id })],
            }));
            expect(await prisma.directMessage.count({ where: { friendshipId } })).toBe(2);
        } finally {
            process.env.AZM_E2EE_ENABLED = 'true';
            friendshipId = original;
        }
    });

    test('a block prevents both message and bundle reads for the sender', async () => {
        await open();
        await prisma.userBlock.create({data:{blockerId:bob.id, blockedId:alice.id}});
        expect((await send(sample())).status).toBe(403);
        expect((await summary(alice)).status).toBe(403);
        expect((await approve(b, a)).status).toBe(403);
        await expect(service.fetchBundle(bob.id,{claimantId:alice.id, friendshipId})).rejects.toMatchObject({statusCode:403});
    });
});
