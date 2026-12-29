'use strict';

const { randomBytes } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { seedUser } = require('./helpers/factories');
const { E2EEKeyService } = require('../services/e2ee/keyService');
const { relay } = require('../services/e2ee/friendRelay');
const { editRefusal } = require('../services/chat/messageActs');
const { sendMessage } = require('../controllers/directMessageController');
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
    const fakeDevice = userId => prisma.e2eeDevice.create({ data: {
        userId, deviceId: bytes(9).replace(/[^a-zA-Z0-9]/g, 'a'), identityPublicKey: bytes(32),
        signingPublicKey: bytes(32), signedPreKeyId: 2, signedPreKeyPublicKey: bytes(32),
        signedPreKeySignature: bytes(64), bindingSignature: bytes(64), isActive: true,
    } });
    const sample = () => ({ localId: bytes(12), e2ee: {
        v: 1, deviceId: a.deviceId, ik: a.identityPublicKey,
        recipientDeviceId: b.deviceId, recipientIdentity: b.identityPublicKey,
        init: { ek: bytes(32), spkId: 2, otpkId: null },
        h: { dh: bytes(32), pn: 0, n: 0 }, nonce: bytes(12), ct: bytes(44),
    } });
    beforeAll(async () => {
        process.env.AZM_E2EE_ENABLED = 'true';
        [alice, bob, outsider] = await Promise.all([seedUser(prisma), seedUser(prisma), seedUser(prisma)]);
        [a,b] = await Promise.all([fakeDevice(alice.id), fakeDevice(bob.id)]);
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
    test('only a current peer can claim a key, and the key must belong to that device', async () => {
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
    test('a block prevents both message and bundle reads for the sender', async () => {
        await prisma.userBlock.create({data:{blockerId:bob.id, blockedId:alice.id}});
        expect((await send(sample())).status).toBe(403);
        await expect(service.fetchBundle(bob.id,{claimantId:alice.id, friendshipId})).rejects.toMatchObject({statusCode:403});
    });
});
