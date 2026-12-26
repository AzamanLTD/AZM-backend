/**
 * The disappearing timer of a chat on real PostgreSQL, through the real
 * routers (only sign-in and the push sender are stood in for).
 *
 *   • either friend sets it, it holds for both, and the chat says who did;
 *   • what either of them sends next expires, whatever their app asked for;
 *   • in a group only an admin sets it, and a stranger learns nothing;
 *   • turned off, new messages stay;
 *   • a message past its time is neither found by search nor among the starred.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__CT_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__CT_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { PrismaClient } = require('@prisma/client');
const { expiryOf } = require('../services/chat/disappearing');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[chat-timer] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

test('the chat decides; an older app\'s own choice counts only where the chat has none', () => {
    const at = 1_000_000;
    expect(expiryOf({ disappearAfterSeconds: 60 }, 3600, at)).toEqual({ disappearAfterSeconds: 60, expiresAt: new Date(at + 60000) });
    expect(expiryOf({ disappearAfterSeconds: null }, 3600, at).disappearAfterSeconds).toBe(3600);
    for (const bad of [undefined, null, 0, -5, '60', 1.5, NaN]) {
        expect(expiryOf({}, bad, at)).toEqual({});
    }
    expect(expiryOf({}, 10 ** 12, at).disappearAfterSeconds).toBe(604800);
});

run('the disappearing timer (real PostgreSQL)', () => {
    const { GroupChatService } = require('../services/groupChatService');
    const USER = 'chattimer-user';
    let db;
    let app;
    let told;
    let seq = 0;

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        const io = {
            to(rooms) {
                const channel = { emit: (event, payload) => told.push({ rooms, event, payload }), except: () => channel };
                return channel;
            },
            in: () => ({ allSockets: async () => new Set(['x']) }),
        };
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('socketio', io);
        app.set('groupChatService', new GroupChatService(db, io, null));
        app.use('/api/friends', require('../routes/friendRoutes'));
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
        app.use('/api/messages', require('../routes/messageActionRoutes'));
    });

    async function cleanup() {
        const ids = (await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } })).map((u) => u.id);
        await db.friendship.deleteMany({ where: { requesterId: { in: ids } } });
        await db.groupChat.deleteMany({ where: { createdById: { in: ids } } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
    }
    beforeEach(async () => { told = []; await cleanup(); });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    const person = (displayName) => {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${stamp}`, displayName, email: `chattimer-${stamp}@t.test`, password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    };
    const as = (user, method, path, body) => {
        global.__CT_USER__ = { id: user.id, username: user.username };
        return request(app)[method](`/api${path}`).send(body);
    };

    test('a friend sets it for both, and the chat says so once', async () => {
        const [ama, kofi, stranger] = [await person('Ama'), await person('Kofi'), await person('Yaw')];
        const f = await db.friendship.create({ data: { requesterId: ama.id, addresseeId: kofi.id, status: 'ACCEPTED' } });
        const path = `/friends/${f.id}/disappearing`;

        expect((await as(stranger, 'put', path, { seconds: 60 })).status).toBe(404);
        expect((await as(ama, 'put', path, { seconds: 61 })).body.code).toBe('INVALID_TIMER');
        expect((await as(ama, 'put', path, { seconds: 86400 })).body).toEqual({ success: true, seconds: 86400 });
        expect((await as(kofi, 'put', path, { seconds: 86400 })).body).toEqual({ success: true, seconds: 86400 });

        const change = told.find((e) => e.event === 'chat_timer_changed');
        expect(change.payload).toEqual({ context: 'friend', contextId: f.id, seconds: 86400, byId: ama.id });
        expect(change.rooms).toEqual([`friend_chat_${f.id}`, `user_${ama.id}`, `user_${kofi.id}`]);

        // The other friend's message goes too.
        const sent = (await as(kofi, 'post', `/friends/chat/${f.id}/messages`, { content: 'hello' })).body.message;
        const left = new Date(sent.expiresAt) - Date.now();
        expect(left).toBeGreaterThan(86000 * 1000);
        expect(left).toBeLessThanOrEqual(86400 * 1000);

        const read = (await as(kofi, 'get', `/friends/chat/${f.id}/messages`)).body;
        expect(read.disappearAfterSeconds).toBe(86400);
        const lines = read.messages.filter((m) => m.messageType === 'SYSTEM');
        expect(lines.map((m) => [m.content, m.expiresAt])).toEqual([['Ama set new messages to disappear after 24 hours', null]]);
        // A line in the chat is not something unread.
        expect(await db.directMessage.count({ where: { friendshipId: f.id, receiverId: kofi.id, isRead: false } })).toBe(0);

        expect((await as(kofi, 'put', path, { seconds: 0 })).body).toEqual({ success: true, seconds: null });
        const stays = (await as(ama, 'post', `/friends/chat/${f.id}/messages`, { content: 'stays' })).body.message;
        expect(stays.expiresAt).toBeNull();
    });

    test('in a group its admins set it', async () => {
        const [ama, kofi] = [await person('Ama'), await person('Kofi')];
        const g = await db.groupChat.create({
            data: {
                name: 'Timer', createdById: ama.id,
                members: { create: [{ userId: ama.id, role: 'ADMIN' }, { userId: kofi.id }] },
            },
        });
        const path = `/group-chats/${g.id}/disappearing`;
        expect((await as(kofi, 'put', path, { seconds: 3600 })).body.code).toBe('ADMIN_ONLY');
        expect((await as(ama, 'put', path, { seconds: 3600 })).body).toEqual({ success: true, seconds: 3600 });
        const sent = (await as(kofi, 'post', `/group-chats/${g.id}/messages`, { content: 'hi' })).body.message;
        expect(sent.disappearAfterSeconds).toBe(3600);
        for (const list of ['messages', 'messages-v2']) {
            expect((await as(kofi, 'get', `/group-chats/${g.id}/${list}`)).body.disappearAfterSeconds).toBe(3600);
        }
        const line = await db.groupMessage.findFirst({ where: { groupId: g.id, type: 'SYSTEM' } });
        expect(line).toMatchObject({ senderId: null, expiresAt: null, content: 'Ama set new messages to disappear after 1 hour' });
    });

    test('what is past its time, taken back or written by the server is not found', async () => {
        const [ama, kofi] = [await person('Ama'), await person('Kofi')];
        const f = await db.friendship.create({ data: { requesterId: ama.id, addresseeId: kofi.id, status: 'ACCEPTED' } });
        const g = await db.groupChat.create({
            data: { name: 'Found', createdById: ama.id, members: { create: [{ userId: ama.id, role: 'ADMIN' }, { userId: kofi.id }] } },
        });
        const past = new Date(Date.now() - 1000);
        const later = new Date(Date.now() + 60000);
        const direct = { friendshipId: f.id, senderId: kofi.id, receiverId: ama.id };
        const inGroup = { groupId: g.id, senderId: kofi.id };
        const kinds = [
            ['harbour stays', {}], ['harbour later', { expiresAt: later }],
            ['harbour past', { expiresAt: past }], ['harbour gone', { deletedAt: past }],
        ];
        for (const [content, more] of kinds) {
            const d = await db.directMessage.create({ data: { ...direct, content, ...more } });
            const m = await db.groupMessage.create({ data: { ...inGroup, type: 'TEXT', content, ...more } });
            await db.messageStar.createMany({ data: [{ userId: ama.id, directMessageId: d.id }, { userId: ama.id, groupMessageId: m.id }] });
        }
        await db.directMessage.create({ data: { ...direct, content: 'harbour line', messageType: 'SYSTEM' } });
        await db.groupMessage.create({ data: { ...inGroup, type: 'SYSTEM', content: 'harbour line' } });

        const found = (await as(ama, 'post', '/messages/search', { query: ' Harbour ' })).body.data;
        const starred = (await as(ama, 'get', '/messages/starred')).body.data;
        for (const rows of [found, starred]) {
            expect(rows.map((m) => `${m.context} ${m.content}`).sort()).toEqual([
                'direct harbour later', 'direct harbour stays', 'group harbour later', 'group harbour stays',
            ]);
        }
        expect((await as(ama, 'post', '/messages/search', { query: { contains: 'x' } })).body.data).toEqual([]);
    });
});
