/**
 * Looking people up (real PostgreSQL): by name or Azaman ID and never by the
 * account's number, a stranger's profile is a short one and only so many a day,
 * so many phone numbers a day, and only friends ring each other.
 */
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { EventEmitter } = require('events');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { PrismaClient } = require('@prisma/client');
const allowance = require('../services/dailyAllowance');
const WebRTCSocketService = require('../services/webrtcSocketService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('looking people up (real PostgreSQL)', () => {
    const TAG = 'lookup-user';
    let db;
    let app;
    let seq = 0;
    let me;

    const cleanup = async () => {
        const ids = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        const mine = { in: ids };
        await db.callLog.deleteMany({ where: { callerId: mine } });
        await db.userBlock.deleteMany({ where: { blockerId: mine } });
        await db.friendship.deleteMany({ where: { requesterId: mine } });
        await db.message.deleteMany({ where: { senderId: mine } });
        await db.conversation.deleteMany({ where: { participants: { some: { id: mine } } } });
        await db.groupChat.deleteMany({ where: { createdById: mine } });
        await db.user.deleteMany({ where: { id: mine } });
    };
    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/friends', require('../routes/friendRoutes'));
        app.use('/api/contacts', require('../routes/contactRoutes'));
        app.use('/api/users', require('../routes/userRoutes'));
    });
    beforeEach(async () => { allowance.__forgetForTest(); await cleanup(); me = await person(); });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function person(over = {}) {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x', positiveReviews: 7, negativeReviews: 3, ...over } });
    }
    const as = (user) => ({ Authorization: `Bearer ${jwt.sign({ id: user.id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}` });
    const search = async (q) => (await request(app).get('/api/friends/search').query({ q }).set(as(me))).body.users.map((u) => u.id);
    const profile = (id, user = me) => request(app).get(`/api/friends/profile/${id}`).set(as(user));
    const befriend = (a, b, status = 'ACCEPTED') => db.friendship.create({ data: { requesterId: a.id, addresseeId: b.id, status } });

    it('search finds a name or an Azaman ID, never the account number', async () => {
        const id = 500000000 + Math.floor(Math.random() * 1e8);
        const other = await person({ id, azamanId: `AZM-${String(id + 1).padStart(9, '0')}` });
        expect(await search(String(other.id))).toEqual([]);
        expect(await search(other.username)).toEqual([other.id]);
        expect(await search(other.azamanId)).toEqual([other.id]);
        expect(await search(other.azamanId.slice(4))).toEqual([other.id]);
    });

    it('search treats an underscore literally and never combines an ID with username results', async () => {
        const digits = String(600000000 + Math.floor(Math.random() * 1e8));
        const named = await person({ username: `${TAG}_Ama`, azamanId: `AZM-${digits}` });
        await person({ username: `${TAG}xAma` });
        await person({ username: `${TAG}-${digits}` });
        expect(await search(`@${TAG}_ama`)).toEqual([named.id]);
        expect(await search(digits)).toEqual([named.id]);
        expect(await search(named.email)).toEqual([]);
    });

    const FULL = { positiveReviews: 7, negativeReviews: 3, memberSince: expect.any(String) };
    const SHORT = { positiveReviews: 7, negativeReviews: null, loyaltyTier: null, memberSince: null };

    it('a stranger shows the short profile, with every field the app reads', async () => {
        const other = await person();
        const res = await profile(other.id);
        expect(res.status).toBe(200);
        expect(res.body.profile).toEqual({
            id: other.id, username: other.username, displayName: null, profilePictureUrl: null, bio: null, teamBadge: null, tradesCompleted: 0,
            completionRate: expect.anything(), isVerified: false, ...SHORT,
        });
    });

    it.each([
        ['a friend', (o) => befriend(me, o)],
        ['someone who asked to be my friend', (o) => befriend(o, me, 'PENDING')],
        ['someone who wrote to me', (o) => db.conversation.create({ data: { type: 'PERSONAL', participants: { connect: [{ id: me.id }, { id: o.id }] }, messages: { create: { senderId: o.id, content: 'hi' } } } })],
        ['someone in a group with me', (o) => db.groupChat.create({ data: { name: 'g', createdById: me.id, members: { create: [{ userId: me.id }, { userId: o.id }] } } })],
    ])('%s shows the full one', async (_who, tie) => {
        const other = await person();
        await tie(other);
        expect((await profile(other.id)).body.profile).toMatchObject(FULL);
    });

    it.each([
        ['asking them to be friends', (o) => befriend(me, o, 'PENDING')],
        ['writing to them', (o) => db.conversation.create({ data: { type: 'PERSONAL', participants: { connect: [{ id: me.id }, { id: o.id }] }, messages: { create: { senderId: me.id, content: 'hi' } } } })],
        ['a group they have left', (o) => db.groupChat.create({ data: { name: 'g', createdById: me.id, members: { create: [{ userId: me.id }, { userId: o.id, removedAt: new Date() }] } } })],
    ])('%s does not open it', async (_what, tie) => {
        const other = await person();
        await tie(other);
        expect((await profile(other.id)).body.profile).toMatchObject(SHORT);
    });

    it('says what stands between the two, and shows the words they wrote about themselves', async () => {
        const [none, friend, asked, asking] = [await person({ bio: 'Tailor in Kumasi' }), await person(), await person(), await person()];
        const accepted = await befriend(friend, me);
        const mine = await befriend(me, asked, 'PENDING');
        const theirs = await befriend(asking, me, 'PENDING');
        const between = async (o) => (await profile(o.id)).body.friendship;
        expect((await profile(none.id)).body).toMatchObject({ friendship: null, profile: { bio: 'Tailor in Kumasi' } });
        expect(await between(friend)).toEqual({ id: accepted.id, status: 'ACCEPTED', sentByMe: false });
        expect(await between(asked)).toEqual({ id: mine.id, status: 'PENDING', sentByMe: true });
        expect(await between(asking)).toEqual({ id: theirs.id, status: 'PENDING', sentByMe: false });
        expect(await between(me)).toBeNull();
    });

    it('a block in either direction reads as nobody', async () => {
        const [a, b] = [await person(), await person()];
        await db.userBlock.create({ data: { blockerId: me.id, blockedId: a.id } });
        await db.userBlock.create({ data: { blockerId: b.id, blockedId: me.id } });
        const answers = [await profile(a.id), await profile(b.id), await profile(2147483000)];
        expect(answers.map((r) => [r.status, r.body])).toEqual(Array(3).fill([404, { success: false, message: 'User not found.' }]));
    });

    it('strangers are counted for the day, friends are not', async () => {
        const [stranger, friend] = [await person(), await person()];
        await befriend(me, friend);
        await allowance.takeAllowance('strangerProfiles', me.id, allowance.ALLOWANCES.strangerProfiles - 1);
        expect((await profile(stranger.id)).status).toBe(200);
        expect((await profile(stranger.id)).body.code).toBe('TOO_MANY_PROFILES');
        expect((await profile(friend.id)).status).toBe(200);
        expect((await profile(stranger.id, friend)).status).toBe(200);
    });

    it('phone numbers are counted for the account, over both routes', async () => {
        const numbers = (n, from) => Array.from({ length: n }, (_, i) => `+23324${String(from + i).padStart(7, '0')}`);
        await allowance.takeAllowance('phoneNumbers', me.id, allowance.ALLOWANCES.phoneNumbers - 150);
        const discover = (phones, user = me) => request(app).post('/api/users/discover').set(as(user)).send({ phones });
        expect((await discover(numbers(100, 0))).status).toBe(200);
        const refused = await discover(numbers(100, 200));
        expect([refused.status, refused.body.errorCode]).toEqual([429, 'DISCOVERY_DAY_LIMIT']);
        const older = await request(app).post('/api/contacts/sync').set(as(me)).send({ hashedPhones: numbers(100, 400) });
        expect([older.status, older.body.errorCode]).toEqual([429, 'DISCOVERY_DAY_LIMIT']);
        expect((await discover(numbers(50, 600))).status).toBe(200);
        // Somebody else at the same address is not held up.
        expect((await discover(numbers(100, 0), await person())).status).toBe(200);
    });

    it('only friends ring each other, and a refusal says no more than a block does', async () => {
        const [stranger, friend, blocked] = [await person(), await person(), await person()];
        await befriend(friend, me);
        await befriend(me, blocked);
        await db.userBlock.create({ data: { blockerId: blocked.id, blockedId: me.id } });

        const rung = [];
        const io = { to: (room) => ({ emit: (event) => rung.push([room, event]) }) };
        const service = new WebRTCSocketService(io, db);
        const ring = async (calleeId) => {
            const socket = new EventEmitter();
            const answers = [];
            service.register(socket, me.id);
            const [handler] = socket.listeners('webrtc_call_initiate');
            socket.emit = (event, payload) => { answers.push([event, payload]); return true; };
            await handler({ calleeId, type: 'VOICE' });
            return answers;
        };
        const refusal = await ring(blocked.id);
        expect(refusal[0][0]).toBe('webrtc_call_error');
        expect(await ring(stranger.id)).toEqual(refusal);
        expect(rung).toEqual([]);
        expect(await db.callLog.count({ where: { callerId: me.id } })).toBe(0);

        expect(await ring(String(friend.id))).toEqual([]);
        expect(rung).toEqual([[`user_${friend.id}`, 'webrtc_incoming_call']]);
    });
});
