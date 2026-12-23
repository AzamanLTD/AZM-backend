/**
 * Chat mute and archive on real PostgreSQL, through the real routers (only
 * sign-in is stood in for, and the push sender is recorded instead of sent).
 *
 * WHAT THIS PROVES
 *   • PUT /api/friends/:friendshipId/chat-preferences and
 *     PUT /api/group-chats/:id/chat-preferences write one row per person per
 *     conversation, and GET /api/friends and GET /api/group-chats read the
 *     caller's own flags back (the other person's stay false);
 *   • a stranger, a pending friendship and a removed member get 404 with
 *     nothing written;
 *   • the database refuses a row naming no conversation or both
 *     (ck_chatpreference_one_conversation) and a second row for the same
 *     person and conversation; deleting the friendship or group removes it;
 *   • a muted receiver gets no push for a new direct message; the message is
 *     still stored and counted unread;
 *   • infra/lib/chatPreferenceDdl.js on a database without the table creates
 *     the names `prisma db push` gives, and a re-run takes no lock on User,
 *     Friendship or GroupChat.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        req.user = global.__CP_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__CP_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { PrismaClient } = require('@prisma/client');
const { CHAT_PREFERENCE_DDL } = require('../infra/lib/chatPreferenceDdl');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[chat-preferences] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('chat mute and archive (real PostgreSQL)', () => {
    const friendRoutes = require('../routes/friendRoutes');
    const groupChatRoutes = require('../routes/groupChatRoutes');
    const { GroupChatService } = require('../services/groupChatService');
    const FriendSocketService = require('../services/friendSocketService');
    const { sendPushNotification } = require('../utils/firebaseService');

    const USER = 'chatpref-user';
    let db;
    let app;
    let seq = 0;
    const asUser = (user) => { global.__CP_USER__ = user ? { id: user.id } : null; };

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('groupChatService', new GroupChatService(db, null, null));
        app.use('/api/friends', friendRoutes);
        app.use('/api/group-chats', groupChatRoutes);
    });

    async function cleanup() {
        global.__CP_USER__ = null;
        const users = await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } });
        const ids = users.map((u) => u.id);
        if (ids.length) {
            await db.chatPreference.deleteMany({ where: { userId: { in: ids } } });
            await db.directMessage.deleteMany({ where: { OR: [{ senderId: { in: ids } }, { receiverId: { in: ids } }] } });
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: { in: ids } }, { addresseeId: { in: ids } }] } });
            await db.groupMessage.deleteMany({ where: { group: { createdById: { in: ids } } } });
            await db.groupMember.deleteMany({ where: { group: { createdById: { in: ids } } } });
            await db.groupChat.deleteMany({ where: { createdById: { in: ids } } });
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`,
                email: `chatpref-${tag}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(600000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
                fcmToken: `tok-${tag}-${stamp}`,
            },
        });
    }

    const friends = (a, b, status = 'ACCEPTED') => db.friendship.create({ data: { requesterId: a.id, addresseeId: b.id, status } });

    async function group(admin, members = [], removed = []) {
        const g = await db.groupChat.create({ data: { name: 'Chat pref group', createdById: admin.id } });
        await db.groupMember.create({ data: { groupId: g.id, userId: admin.id, role: 'ADMIN' } });
        for (const m of members) await db.groupMember.create({ data: { groupId: g.id, userId: m.id } });
        for (const m of removed) await db.groupMember.create({ data: { groupId: g.id, userId: m.id, removedAt: new Date() } });
        return g;
    }

    const putFriend = (user, friendshipId, body) => { asUser(user); return request(app).put(`/api/friends/${friendshipId}/chat-preferences`).send(body); };
    const putGroup = (user, groupId, body) => { asUser(user); return request(app).put(`/api/group-chats/${groupId}/chat-preferences`).send(body); };
    const listFriends = async (user) => { asUser(user); return (await request(app).get('/api/friends')).body.friends; };
    const listGroups = async (user) => { asUser(user); return (await request(app).get('/api/group-chats')).body.groups; };

    test('direct chat: mute, archive, unmute; the list reads back only the caller\'s own flags', async () => {
        const me = await seedUser('me');
        const pal = await seedUser('pal');
        const other = await seedUser('other');
        const f = await friends(me, pal);
        const f2 = await friends(me, other);

        let res = await putFriend(me, f.id, { muted: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, muted: true, archived: false });

        res = await putFriend(me, f.id, { archived: true });
        expect(res.body).toEqual({ success: true, muted: true, archived: true });
        expect(await db.chatPreference.count({ where: { friendshipId: f.id } })).toBe(1);

        let mine = Object.fromEntries((await listFriends(me)).map((x) => [x.friendshipId, x]));
        expect(mine[f.id]).toMatchObject({ muted: true, archived: true });
        expect(mine[f2.id]).toMatchObject({ muted: false, archived: false });
        const theirs = await listFriends(pal);
        expect(theirs[0]).toMatchObject({ friendshipId: f.id, muted: false, archived: false });

        res = await putFriend(me, f.id, { muted: false });
        expect(res.body).toEqual({ success: true, muted: false, archived: true });
        mine = Object.fromEntries((await listFriends(me)).map((x) => [x.friendshipId, x]));
        expect(mine[f.id]).toMatchObject({ muted: false, archived: true });
    });

    test('a stranger and a pending friendship get 404 with nothing written; a bad body gets 400', async () => {
        const me = await seedUser('me');
        const pal = await seedUser('pal');
        const stranger = await seedUser('x');
        const f = await friends(me, pal);
        const pending = await friends(me, stranger, 'PENDING');

        let res = await putFriend(stranger, f.id, { muted: true });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('CONVERSATION_NOT_FOUND');
        res = await putFriend(me, pending.id, { muted: true });
        expect(res.status).toBe(404);
        res = await putFriend(me, f.id, { muted: 'yes' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CHAT_PREFERENCES_INVALID');
        res = await putFriend(me, f.id, {});
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CHAT_PREFERENCES_EMPTY');
        expect(await db.chatPreference.count({ where: { userId: { in: [me.id, stranger.id] } } })).toBe(0);
    });

    test('group chat: members set their own flags; removed members and outsiders get 404', async () => {
        const admin = await seedUser('adm');
        const member = await seedUser('mem');
        const gone = await seedUser('gone');
        const outsider = await seedUser('out');
        const g = await group(admin, [member], [gone]);

        let res = await putGroup(member, g.id, { muted: true, archived: true });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, muted: true, archived: true });
        expect((await listGroups(member)).find((x) => x.id === g.id)).toMatchObject({ muted: true, archived: true });
        expect((await listGroups(admin)).find((x) => x.id === g.id)).toMatchObject({ muted: false, archived: false });

        res = await putGroup(gone, g.id, { muted: true });
        expect(res.status).toBe(404);
        res = await putGroup(outsider, g.id, { muted: true });
        expect(res.status).toBe(404);
        expect(await db.chatPreference.count({ where: { groupId: g.id } })).toBe(1);
    });

    test('the database keeps one conversation per row, one row per person, and cascades', async () => {
        const me = await seedUser('me');
        const pal = await seedUser('pal');
        const f = await friends(me, pal);
        const g = await group(me);

        await expect(db.$executeRawUnsafe(
            'INSERT INTO "ChatPreference" ("id", "userId", "updatedAt") VALUES (\'cp-none\', $1, now())', me.id,
        )).rejects.toThrow(/ck_chatpreference_one_conversation/);
        await expect(db.$executeRawUnsafe(
            'INSERT INTO "ChatPreference" ("id", "userId", "friendshipId", "groupId", "updatedAt") VALUES (\'cp-both\', $1, $2, $3, now())',
            me.id, f.id, g.id,
        )).rejects.toThrow(/ck_chatpreference_one_conversation/);

        await db.chatPreference.create({ data: { userId: me.id, friendshipId: f.id, mutedAt: new Date() } });
        await expect(db.chatPreference.create({ data: { userId: me.id, friendshipId: f.id } }))
            .rejects.toMatchObject({ code: 'P2002' });
        await db.chatPreference.create({ data: { userId: me.id, groupId: g.id, archivedAt: new Date() } });

        await db.friendship.delete({ where: { id: f.id } });
        await db.groupMember.deleteMany({ where: { groupId: g.id } });
        await db.groupChat.delete({ where: { id: g.id } });
        expect(await db.chatPreference.count({ where: { userId: me.id } })).toBe(0);
    });

    test('a muted receiver gets no push; the message is stored and counted unread', async () => {
        const me = await seedUser('me');
        const pal = await seedUser('pal');
        const f = await friends(me, pal);
        const io = {
            to: () => ({ emit: () => {} }),
            in: () => ({ allSockets: async () => new Set() }), // receiver offline
        };
        const handlers = {};
        const socket = { id: 's', user: { id: me.id }, rooms: new Set(), on: (e, fn) => { handlers[e] = fn; }, emit: () => {}, join: () => {}, leave: () => {}, to: () => ({ emit: () => {} }) };
        new FriendSocketService(io, db).registerHandlers(socket);

        sendPushNotification.mockClear();
        await handlers.send_friend_message({ friendshipId: f.id, content: 'before mute' });
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
        expect(sendPushNotification.mock.calls[0][0]).toBe(pal.fcmToken);

        expect((await putFriend(pal, f.id, { muted: true })).status).toBe(200);
        sendPushNotification.mockClear();
        await handlers.send_friend_message({ friendshipId: f.id, content: 'after mute' });
        await handlers.send_friend_message_v2({ friendshipId: f.id, content: 'after mute v2', localId: 'l-1' });
        expect(sendPushNotification).not.toHaveBeenCalled();

        expect(await db.directMessage.count({ where: { friendshipId: f.id, receiverId: pal.id, isRead: false } })).toBe(3);
        const palList = await listFriends(pal);
        expect(palList[0]).toMatchObject({ unreadCount: 3, muted: true, archived: false });
    });
});

run('chat preference DDL on a database without the table (real PostgreSQL)', () => {
    const SCHEMA = 'chat_pref_ddl_rehearsal';
    const TABLES = ['User', 'Friendship', 'GroupChat'];
    let db;

    const inScratch = (fn) => db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${SCHEMA}`);
        return fn(tx);
    });
    const applyDdl = (tx) => CHAT_PREFERENCE_DDL.reduce((prev, s) => prev.then(() => tx.$executeRawUnsafe(s)), Promise.resolve());
    const tableLocks = (tx) => tx.$queryRawUnsafe(
        `SELECT c.relname AS relation, l.mode AS mode
           FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE l.pid = pg_backend_pid() AND n.nspname = $1 AND c.relname = ANY($2::text[])`,
        SCHEMA, TABLES,
    );

    beforeAll(async () => {
        db = new PrismaClient({ datasources: { db: { url } } });
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await db.$executeRawUnsafe(`CREATE SCHEMA ${SCHEMA}`);
        await inScratch(async (tx) => {
            await tx.$executeRawUnsafe('CREATE TABLE "User" ("id" SERIAL PRIMARY KEY)');
            await tx.$executeRawUnsafe('CREATE TABLE "Friendship" ("id" TEXT PRIMARY KEY)');
            await tx.$executeRawUnsafe('CREATE TABLE "GroupChat" ("id" TEXT PRIMARY KEY)');
        });
    });
    afterAll(async () => {
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await db.$disconnect();
    });

    test('creates the table, indexes, foreign keys and CHECK under the db push names; a re-run takes no lock', async () => {
        await inScratch(applyDdl);

        const indexes = await db.$queryRawUnsafe(
            'SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname', SCHEMA, 'ChatPreference',
        );
        expect(indexes.map((i) => i.indexname)).toEqual([
            'ChatPreference_pkey',
            'ChatPreference_userId_friendshipId_key',
            'ChatPreference_userId_groupId_key',
            'ChatPreference_userId_idx',
        ]);
        expect(indexes.find((i) => i.indexname === 'ChatPreference_userId_friendshipId_key').indexdef).toMatch(/CREATE UNIQUE INDEX/);

        const constraints = await db.$queryRawUnsafe(
            `SELECT c.conname, c.contype, pg_get_constraintdef(c.oid) AS def
               FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
              WHERE n.nspname = $1 AND t.relname = 'ChatPreference' AND c.contype IN ('f', 'c') ORDER BY c.conname`, SCHEMA,
        );
        expect(constraints.map((c) => c.conname)).toEqual([
            'ChatPreference_friendshipId_fkey',
            'ChatPreference_groupId_fkey',
            'ChatPreference_userId_fkey',
            'ck_chatpreference_one_conversation',
        ]);
        for (const c of constraints.filter((x) => x.contype === 'f')) expect(c.def).toMatch(/ON UPDATE CASCADE ON DELETE CASCADE/);

        const locks = await inScratch(async (tx) => { await applyDdl(tx); return tableLocks(tx); });
        expect(locks).toEqual([]);
    });
});
