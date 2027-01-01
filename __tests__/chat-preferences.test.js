// =============================================================================
// Chat mute and archive (2026-12-08), Prisma faked (schema-checked).
//
//   • PUT /api/friends/:friendshipId/chat-preferences and
//     PUT /api/group-chats/:id/chat-preferences: booleans only, at least one,
//     400 with a code otherwise; 404 CONVERSATION_NOT_FOUND for anyone not in
//     the conversation (a stranger, a pending friendship, a removed member);
//     upserts and answers { success, muted, archived }.
//   • GET /api/friends and the group list carry muted / archived from one
//     extra query; no row reads as both false.
//   • A muted recipient gets no push (stored message, live delivery and
//     unread count unchanged); everyone else still does. One mute lookup per
//     message, and none at all when the receiver is online.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.headers['x-test-user']) }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (req, _res, next) => { req.user = { id: Number(req.headers['x-test-user']) }; next(); },
}));
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));
jest.mock('../middleware/idempotency', () => ({ idempotency: () => (_req, _res, next) => next() }));

const express = require('express');
const request = require('supertest');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { sendPushNotification } = require('../utils/firebaseService');

const ME = 11;
const FRIEND = 12;
const STRANGER = 99;
const FID = 'f-1';
const GID = 'g-1';

// A tiny in-memory ChatPreference table behind schema-checked handlers.
function prefTable(seed = []) {
    const rows = seed.map((r) => ({ id: `cp-${Math.random()}`, friendshipId: null, groupId: null, mutedAt: null, archivedAt: null, ...r }));
    const keyMatch = (where) => (r) => {
        if (where.userId_friendshipId) return r.userId === where.userId_friendshipId.userId && r.friendshipId === where.userId_friendshipId.friendshipId;
        if (where.userId_groupId) return r.userId === where.userId_groupId.userId && r.groupId === where.userId_groupId.groupId;
        return false;
    };
    const matches = (where) => (r) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && Array.isArray(v.in)) return v.in.includes(r[k]);
        if (v && typeof v === 'object' && 'not' in v) return r[k] !== v.not;
        return r[k] === v;
    });
    return {
        rows,
        findUnique: async ({ where }) => rows.find(keyMatch(where)) || null,
        findMany: async ({ where }) => rows.filter(matches(where)),
        create: async ({ data }) => { const row = { id: `cp-${rows.length + 1}`, friendshipId: null, groupId: null, mutedAt: null, archivedAt: null, ...data }; rows.push(row); return row; },
        update: async ({ where, data }) => { const row = rows.find(keyMatch(where)); Object.assign(row, data); return row; },
    };
}

function friendship(status = 'ACCEPTED') {
    return { id: FID, requesterId: ME, addresseeId: FRIEND, status };
}

function makeApp(db) {
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.use('/api/friends', require('../routes/friendRoutes'));
    app.use('/api/group-chats', require('../routes/groupChatRoutes'));
    return app;
}

describe('PUT /api/friends/:friendshipId/chat-preferences', () => {
    const setup = ({ status = 'ACCEPTED', seed = [] } = {}) => {
        const table = prefTable(seed);
        const db = schemaCheckedPrisma({
            friendship: { findUnique: async ({ where }) => (where.id === FID ? friendship(status) : null) },
            chatPreference: table,
        });
        return { db, table, app: makeApp(db) };
    };
    const put = (app, body, { user = ME, id = FID } = {}) => request(app)
        .put(`/api/friends/${id}/chat-preferences`).set('x-test-user', String(user)).send(body);

    test.each([
        [{}, 'CHAT_PREFERENCES_EMPTY'],
        [{ muted: 'true' }, 'CHAT_PREFERENCES_INVALID'],
        [{ archived: 1 }, 'CHAT_PREFERENCES_INVALID'],
        [{ muted: null }, 'CHAT_PREFERENCES_INVALID'],
        [{ muted: true, deleted: true }, 'CHAT_PREFERENCES_INVALID'],
    ])('body %j is refused with 400 %s and nothing is written', async (body, code) => {
        const { app, table } = setup();
        const res = await put(app, body);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code });
        expect(table.rows).toHaveLength(0);
    });

    test('an array body is refused with 400', async () => {
        const { app } = setup();
        const res = await put(app, [true]);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CHAT_PREFERENCES_INVALID');
    });

    test('someone outside the friendship gets 404 and nothing is written', async () => {
        const { app, table } = setup();
        const res = await put(app, { muted: true }, { user: STRANGER });
        expect(res.status).toBe(404);
        expect(res.body).toMatchObject({ success: false, code: 'CONVERSATION_NOT_FOUND' });
        expect(table.rows).toHaveLength(0);
    });

    test('a friendship that is not accepted answers 404', async () => {
        const { app, table } = setup({ status: 'PENDING' });
        const res = await put(app, { archived: true });
        expect(res.status).toBe(404);
        expect(table.rows).toHaveLength(0);
    });

    test('an unknown friendship answers 404', async () => {
        const { app } = setup();
        const res = await put(app, { muted: true }, { id: 'nope' });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('CONVERSATION_NOT_FOUND');
    });

    test('first mute creates the row; archive later updates it and keeps the mute', async () => {
        const { app, table } = setup();
        let res = await put(app, { muted: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, muted: true, archived: false });
        expect(table.rows).toHaveLength(1);
        expect(table.rows[0]).toMatchObject({ userId: ME, friendshipId: FID, groupId: null });
        const mutedAt = table.rows[0].mutedAt;
        expect(mutedAt).toBeInstanceOf(Date);

        res = await put(app, { archived: true });
        expect(res.body).toEqual({ success: true, muted: true, archived: true });
        expect(table.rows).toHaveLength(1);
        expect(table.rows[0].mutedAt).toBe(mutedAt);

        // Muting again keeps the original time.
        await put(app, { muted: true });
        expect(table.rows[0].mutedAt).toBe(mutedAt);

        res = await put(app, { muted: false, archived: false });
        expect(res.body).toEqual({ success: true, muted: false, archived: false });
        expect(table.rows[0]).toMatchObject({ mutedAt: null, archivedAt: null });
    });

    test('the addressee sets their own row, not the requester\'s', async () => {
        const { app, table } = setup({ seed: [{ userId: ME, friendshipId: FID, mutedAt: new Date() }] });
        const res = await put(app, { archived: true }, { user: FRIEND });
        expect(res.body).toEqual({ success: true, muted: false, archived: true });
        expect(table.rows.map((r) => r.userId).sort()).toEqual([ME, FRIEND]);
    });

    test('a lost create race (P2002) applies the change to the row the other tap made', async () => {
        const table = prefTable();
        const realCreate = table.create;
        let first = true;
        table.create = async (args) => {
            if (first) {
                first = false;
                await realCreate({ data: { userId: ME, friendshipId: FID, archivedAt: new Date() } });
                throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
            }
            return realCreate(args);
        };
        const db = schemaCheckedPrisma({
            friendship: { findUnique: async () => friendship() },
            chatPreference: table,
        });
        const res = await put(makeApp(db), { muted: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, muted: true, archived: true });
        expect(table.rows).toHaveLength(1);
    });
});

describe('PUT /api/group-chats/:id/chat-preferences', () => {
    const setup = (member) => {
        const table = prefTable();
        const db = schemaCheckedPrisma({
            groupMember: { findUnique: async ({ where }) => (where.groupId_userId.groupId === GID && where.groupId_userId.userId === ME ? member : null) },
            chatPreference: table,
        });
        return { table, app: makeApp(db) };
    };
    const put = (app, body, user = ME) => request(app)
        .put(`/api/group-chats/${GID}/chat-preferences`).set('x-test-user', String(user)).send(body);

    test('a current member mutes and archives the group', async () => {
        const { app, table } = setup({ removedAt: null });
        const res = await put(app, { muted: true, archived: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, muted: true, archived: true });
        expect(table.rows[0]).toMatchObject({ userId: ME, groupId: GID, friendshipId: null });
    });

    test('a removed member gets 404', async () => {
        const { app, table } = setup({ removedAt: new Date() });
        const res = await put(app, { muted: true });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('CONVERSATION_NOT_FOUND');
        expect(table.rows).toHaveLength(0);
    });

    test('a non-member gets 404', async () => {
        const { app } = setup({ removedAt: null });
        const res = await put(app, { muted: true }, STRANGER);
        expect(res.status).toBe(404);
    });

    test('a bad body is refused before membership is read', async () => {
        const { app } = setup({ removedAt: null });
        const res = await put(app, { muted: 'yes' }, STRANGER);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CHAT_PREFERENCES_INVALID');
    });
});

describe('lists carry muted / archived', () => {
    test('GET /api/friends: one extra query; absent row reads false', async () => {
        const table = prefTable([{ userId: ME, friendshipId: 'f-a', mutedAt: new Date() }, { userId: ME, friendshipId: 'f-b', archivedAt: new Date() }]);
        const findMany = jest.fn(table.findMany);
        const user = (id) => ({ id, username: `u${id}`, profilePictureUrl: null, tradesCompleted: 0, completionRate: 0, positiveReviews: 0, negativeReviews: 0, kycStatus: 'VERIFIED', role: 'USER' });
        const fr = (id, other) => ({ id, requesterId: ME, addresseeId: other, status: 'ACCEPTED', createdAt: new Date(), updatedAt: new Date(), requester: user(ME), addressee: user(other) });
        const db = schemaCheckedPrisma({
            friendship: { findMany: async () => [fr('f-a', 21), fr('f-b', 22), fr('f-c', 23)] },
            directMessage: { findMany: async () => [
                { friendshipId: 'f-a', messageType: 'TEXT', content: 'Private snippet', disappearAfterSeconds: 60 },
                { friendshipId: 'f-b', messageType: 'TRANSFER_COMPLETED', content: 'receipt', expiresAt: new Date() },
            ], groupBy: async () => [] },
            peerTransfer: { groupBy: async () => [] },
            ticket: { groupBy: async () => [] },
            chatPreference: { findMany },
        });
        const { getFriends } = require('../controllers/friendController');
        const out = {};
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
        await getFriends({ app: { get: (k) => (k === 'prisma' ? db : undefined) }, user: { id: ME }, query: {} }, res);
        expect(out.status).toBe(200);
        const byId = Object.fromEntries(out.body.friends.map((f) => [f.friendshipId, f]));
        expect(byId['f-a']).toMatchObject({ muted: true, archived: false });
        expect(byId['f-a'].latestMessage).toMatchObject({ messageType: 'DISAPPEARING', content: 'Disappearing message' });
        expect(byId['f-b'].latestMessage).toMatchObject({ messageType: 'TRANSFER_COMPLETED', content: '[TRANSFER COMPLETED]' });
        expect(byId['f-b']).toMatchObject({ muted: false, archived: true });
        expect(byId['f-c']).toMatchObject({ muted: false, archived: false });
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0][0].where).toEqual({ userId: ME, friendshipId: { in: ['f-a', 'f-b', 'f-c'] } });
    });

    test('GET /api/friends still answers when the preference lookup fails', async () => {
        const user = (id) => ({ id, username: `u${id}`, profilePictureUrl: null, tradesCompleted: 0, completionRate: 0, positiveReviews: 0, negativeReviews: 0, kycStatus: 'VERIFIED', role: 'USER' });
        const db = schemaCheckedPrisma({
            friendship: { findMany: async () => [{ id: 'f-a', requesterId: ME, addresseeId: 21, status: 'ACCEPTED', createdAt: new Date(), updatedAt: new Date(), requester: user(ME), addressee: user(21) }] },
            chatPreference: { findMany: async () => { throw new Error('relation "ChatPreference" does not exist'); } },
        });
        const { getFriends } = require('../controllers/friendController');
        const out = {};
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
        await getFriends({ app: { get: (k) => (k === 'prisma' ? db : undefined) }, user: { id: ME }, query: {} }, res);
        expect(out.status).toBe(200);
        expect(out.body.friends[0]).toMatchObject({ muted: false, archived: false });
    });

    test('group list: one extra query; each group carries its own flags', async () => {
        const table = prefTable([{ userId: ME, groupId: 'g-a', mutedAt: new Date(), archivedAt: new Date() }]);
        const findMany = jest.fn(table.findMany);
        const db = schemaCheckedPrisma({
            groupChat: { findMany: async () => [{ id: 'g-a', name: 'A', members: [] }, { id: 'g-b', name: 'B', members: [] }] },
            chatPreference: { findMany },
        });
        const { GroupChatService } = require('../services/groupChatService');
        const groups = await new GroupChatService(db, null, null).listForUser(ME);
        expect(groups).toEqual([
            { id: 'g-a', name: 'A', members: [], muted: true, archived: true },
            { id: 'g-b', name: 'B', members: [], muted: false, archived: false },
        ]);
        expect(findMany).toHaveBeenCalledTimes(1);
    });
});

// ── pushes ──────────────────────────────────────────────────────────────────

function fakeIo(online = new Set()) {
    const emitted = [];
    return {
        emitted,
        to: (room) => ({ emit: (event, payload) => [room].flat().forEach(target => emitted.push({ room: target, event, payload })) }),
        in: (room) => ({ allSockets: async () => (online.has(room) ? new Set(['s']) : new Set()),
            fetchSockets: async () => [room].flat().filter(key => online.has(key))
                .map(key => ({ rooms: new Set([key]), handshake: { headers: {} }, data: {} })) }),
    };
}

function fakeSocket(user) {
    const handlers = {};
    const sent = [];
    return {
        sent,
        socket: {
            id: `sock-${user.id}`, user, rooms: new Set(),
            on: (event, fn) => { handlers[event] = fn; },
            join: () => {}, leave: () => {},
            emit: (event, payload) => sent.push({ event, payload }),
            to: () => ({ emit: () => {} }),
        },
        fire: (event, data) => handlers[event](data),
    };
}

const sender = { id: ME, username: 'me', profilePictureUrl: null };

function dmPrisma(prefs) {
    const table = prefTable(prefs);
    const lookups = jest.fn(table.findMany);
    const created = [];
    const db = schemaCheckedPrisma({
        friendship: {
            findUnique: async () => ({
                ...friendship(),
                requester: { id: ME, fcmToken: 'tok-me' },
                addressee: { id: FRIEND, fcmToken: 'tok-friend' },
            }),
            update: async () => ({}),
        },
        directMessage: { findFirst: async () => null, create: async ({ data }) => { created.push(data); return { id: 'dm-1', createdAt: new Date(), sender, ...data }; } },
        user: { findUnique: async () => ({ fcmToken: 'tok-friend' }) },
        chatPreference: { findMany: lookups },
    });
    return { db, lookups, created };
}

describe('mute skips the push and nothing else', () => {
    const FriendSocketService = require('../services/friendSocketService');
    const GroupChatSocketService = require('../services/groupChatSocketService');
    const dms = require('../controllers/directMessageController');

    beforeEach(() => sendPushNotification.mockClear());

    test.each(['send_friend_message', 'send_friend_message_v2'])(
        '%s refuses a mixed encrypted request without saving or broadcasting the text', async event => {
            const { db, created } = dmPrisma([]);
            const io = fakeIo();
            const s = fakeSocket({ id: ME });
            new FriendSocketService(io, db).registerHandlers(s.socket);
            await s.fire(event, { friendshipId: FID, content: 'must not send', localId: 'l1', e2ee: {} });
            expect(created).toHaveLength(0);
            expect(io.emitted).toHaveLength(0);
            expect(sendPushNotification).not.toHaveBeenCalled();
        },
    );

    test.each([
        ['send_friend_message', { friendshipId: FID, content: 'hi' }],
        ['send_friend_message_v2', { friendshipId: FID, content: 'hi', localId: 'l1' }],
    ])('%s: muted receiver gets no push but the message is stored and delivered live', async (event, data) => {
        const { db, lookups, created } = dmPrisma([{ userId: FRIEND, friendshipId: FID, mutedAt: new Date() }]);
        const io = fakeIo();
        const s = fakeSocket({ id: ME });
        new FriendSocketService(io, db).registerHandlers(s.socket);
        await s.fire(event, data);
        expect(created).toHaveLength(1);
        expect(io.emitted.some((e) => e.room === `user_${FRIEND}`)).toBe(true);
        expect(sendPushNotification).not.toHaveBeenCalled();
        expect(lookups).toHaveBeenCalledTimes(1);
        expect(lookups.mock.calls[0][0].where).toEqual({ friendshipId: FID, userId: { in: [FRIEND] }, mutedAt: { not: null } });
    });

    test.each([
        ['send_friend_message', { friendshipId: FID, content: 'hi' }],
        ['send_friend_message_v2', { friendshipId: FID, content: 'hi', localId: 'l1' }],
    ])('%s: a receiver who only archived (or whose friend muted) still gets the push', async (event, data) => {
        const { db } = dmPrisma([
            { userId: FRIEND, friendshipId: FID, archivedAt: new Date() },
            { userId: ME, friendshipId: FID, mutedAt: new Date() },
        ]);
        const s = fakeSocket({ id: ME });
        new FriendSocketService(fakeIo(), db).registerHandlers(s.socket);
        await s.fire(event, data);
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
        expect(sendPushNotification.mock.calls[0][0]).toBe('tok-friend');
    });

    test('an online receiver: no push and no mute lookup', async () => {
        const { db, lookups } = dmPrisma([]);
        const s = fakeSocket({ id: ME });
        new FriendSocketService(fakeIo(new Set([`user_${FRIEND}`])), db).registerHandlers(s.socket);
        await s.fire('send_friend_message', { friendshipId: FID, content: 'hi' });
        expect(sendPushNotification).not.toHaveBeenCalled();
        expect(lookups).not.toHaveBeenCalled();
    });

    test('a failed mute lookup sends the push as before', async () => {
        const { db } = dmPrisma([]);
        db.chatPreference.findMany = async () => { throw new Error('boom'); };
        const s = fakeSocket({ id: ME });
        new FriendSocketService(fakeIo(), db).registerHandlers(s.socket);
        await s.fire('send_friend_message', { friendshipId: FID, content: 'hi' });
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
    });

    test.each([[true, 0], [false, 1]])('POST /api/friends/chat/:friendshipId/messages, muted=%s: pushes %i, stores and emits', async (muted, pushes) => {
        const { db, created } = dmPrisma(muted ? [{ userId: FRIEND, friendshipId: FID, mutedAt: new Date() }] : []);
        const io = fakeIo();
        const out = {};
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
        await dms.sendMessage({
            app: { get: (k) => ({ prisma: db, socketio: io }[k]) },
            params: { friendshipId: FID }, user: { id: ME }, body: { content: 'hello' },
        }, res);
        expect(out.status).toBe(201);
        expect(created).toHaveLength(1);
        expect(io.emitted.some((e) => e.room === `user_${FRIEND}` && e.event === 'friend_message')).toBe(true);
        expect(sendPushNotification).toHaveBeenCalledTimes(pushes);
    });

    test('group message: muted members get no push, others do, with one lookup for all', async () => {
        const table = prefTable([
            { userId: 21, groupId: GID, mutedAt: new Date() },
            { userId: 22, groupId: GID, archivedAt: new Date() },
            { userId: 23, groupId: 'g-other', mutedAt: new Date() },
        ]);
        const lookups = jest.fn(table.findMany);
        const created = [];
        const db = schemaCheckedPrisma({
            groupMember: {
                findFirst: async () => ({ id: 'gm', role: 'MEMBER' }),
                findMany: async () => [21, 22, 23, 24].map((id) => ({ userId: id, user: { id, fcmToken: `tok-${id}` } })),
            },
            groupMessage: { findFirst: async () => null, create: async ({ data }) => { created.push(data); return { id: 'm-1', createdAt: new Date(), sender, ...data }; } },
            groupChat: { update: async () => ({}) },
            chatPreference: { findMany: lookups },
        });
        const io = fakeIo(new Set(['user_24']));
        const s = fakeSocket({ id: ME });
        new GroupChatSocketService(io, db).registerHandlers(s.socket);
        await s.fire('send_group_message', { groupId: GID, content: 'hey', localId: 'l1' });

        expect(created).toHaveLength(1);
        expect(io.emitted.some((e) => e.room === `group_${GID}` && e.event === 'new_group_message')).toBe(true);
        expect(sendPushNotification.mock.calls.map((c) => c[0]).sort()).toEqual(['tok-22', 'tok-23']);
        expect(lookups).toHaveBeenCalledTimes(1);
        expect(lookups.mock.calls[0][0].where).toEqual({ groupId: GID, userId: { in: [21, 22, 23] }, mutedAt: { not: null } });
    });
});
