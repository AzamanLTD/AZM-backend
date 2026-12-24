/**
 * One message per localId on real PostgreSQL, through the real routes and
 * socket services (only sign-in is stood in for, and the push sender is
 * recorded instead of sent).
 *
 * WHAT THIS PROVES
 *   • several sends of one localId at the same moment, over HTTP and over the
 *     socket together, leave one row, one unread message and one push, and
 *     every one of them is answered with that row's id;
 *   • the same holds in a group, a ticket and a trade or personal conversation;
 *   • the same localId from another person, or in another chat, is a different
 *     message; without a localId every send is stored, as before;
 *   • old rows that repeat a localId are allowed, and a retry finds the oldest.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__SO_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__SO_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[chat-send-once] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('a chat message is stored once (real PostgreSQL)', () => {
    const { sendPushNotification } = require('../utils/firebaseService');
    const { GroupChatService } = require('../services/groupChatService');
    const FriendSocketService = require('../services/friendSocketService');
    const GroupChatSocketService = require('../services/groupChatSocketService');
    const USER = 'sendonce-user';
    let db;
    let app;
    let io;
    let emitted;
    let seq = 0;

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        const target = () => ({ to: target, except: target, emit: (event, payload) => emitted.push({ event, payload }) });
        io = { to: target, in: () => ({ allSockets: async () => new Set() }) };
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('socketio', io);
        app.set('groupChatService', new GroupChatService(db, io, null));
        app.use('/api/friends', require('../routes/friendRoutes'));
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
        app.use('/api/conversations', require('../routes/conversationRoutes'));
        app.post('/api/tickets/:id/messages', require('../middleware/authMiddleware').protect, require('../controllers/ticketController').sendTicketMessage);
    });

    async function cleanup() {
        const ids = (await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } })).map((u) => u.id);
        if (ids.length) {
            const mine = { in: ids };
            await db.conversation.deleteMany({ where: { participants: { some: { id: mine } } } });
            await db.ticket.deleteMany({ where: { creatorId: mine } });
            await db.groupChat.deleteMany({ where: { createdById: mine } });
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: mine }, { addresseeId: mine }] } });
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => { await cleanup(); emitted = []; sendPushNotification.mockClear(); });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`, email: `sendonce-${tag}${stamp}@t.test`, password: 'x', fcmToken: `tok-${tag}`,
                azamanId: `AZM-${String(800000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function chats() {
        const ama = await seedUser('ama');
        const kojo = await seedUser('kojo');
        global.__SO_USER__ = { id: ama.id, username: ama.username };
        const friendship = await db.friendship.create({ data: { requesterId: ama.id, addresseeId: kojo.id, status: 'ACCEPTED' } });
        const group = await db.groupChat.create({ data: { name: 'Send once', createdById: ama.id, members: { create: [{ userId: ama.id }, { userId: kojo.id }] } } });
        const ticket = await db.ticket.create({
            data: { friendshipId: friendship.id, creatorId: ama.id, counterpartyId: kojo.id, name: 'Order', type: 'ESCROW', targetAmount: '1', targetCurrency: 'GHS' },
        });
        const conversation = await db.conversation.create({ data: { type: 'PERSONAL', participants: { connect: [{ id: ama.id }, { id: kojo.id }] } } });
        return { ama, kojo, friendship, group, ticket, conversation };
    }

    /** The id the sender was told, over HTTP. */
    const post = async (path, body) => {
        const res = await request(app).post(path).send(body);
        expect([path, res.status, res.body.success]).toEqual([path, 201, true]);
        return (res.body.message?.id ? res.body.message : res.body.data).id;
    };
    /** The id the sender was told, over the socket. */
    const fire = async (Service, event, user, body) => {
        const handlers = {}; const sent = [];
        new Service(io, db).registerHandlers({
            id: 's', user: { id: user.id }, rooms: new Set(), join: () => {},
            on: (e, fn) => { handlers[e] = fn; }, emit: (e, payload) => sent.push({ event: e, payload }),
        });
        await handlers[event](body);
        const ack = sent.find((s) => s.event === 'message_ack');
        expect(sent.filter((s) => /error/.test(s.event))).toEqual([]);
        expect(ack.payload.localId).toBe(body.localId);
        return ack.payload.id;
    };
    const oneOf = (ids) => { expect(new Set(ids).size).toBe(1); return ids[0]; };

    test('a direct message sent six times at once, by HTTP and socket, is one message, one unread and one push', async () => {
        const { ama, kojo, friendship } = await chats();
        const path = `/api/friends/chat/${friendship.id}/messages`;
        const overHttp = () => post(path, { content: 'hello', localId: 'k1' });
        const overSocket = () => fire(FriendSocketService, 'send_friend_message_v2', ama, { friendshipId: friendship.id, content: 'hello', localId: 'k1' });
        const id = oneOf(await Promise.all([overHttp(), overSocket(), overHttp(), overSocket(), overHttp(), overSocket()]));

        const rows = await db.directMessage.findMany({ where: { friendshipId: friendship.id } });
        expect(rows).toMatchObject([{ id, localId: 'k1', sendOnceId: 'k1', senderId: ama.id, receiverId: kojo.id }]);
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
        expect(new Set(emitted.map((e) => e.payload.id))).toEqual(new Set([id]));
        const heard = emitted.length;

        expect(await overHttp()).toBe(id);
        expect(await overSocket()).toBe(id);
        expect([emitted.length, sendPushNotification.mock.calls.length]).toEqual([heard, 1]);

        global.__SO_USER__ = { id: kojo.id, username: kojo.username };
        expect((await request(app).get('/api/friends/chat/unread-count')).body.unreadCount).toBe(1);
        const history = (await request(app).get(path)).body.messages;
        expect(history).toMatchObject([{ id, localId: 'k1', content: 'hello' }]);
    });

    test('so are a group message, a ticket message and a conversation message', async () => {
        const { ama, group, ticket, conversation } = await chats();
        const groupSocket = () => fire(GroupChatSocketService, 'send_group_message', ama, { groupId: group.id, content: 'hi', localId: 'k1' });
        const groupHttp = () => post(`/api/group-chats/${group.id}/messages`, { content: 'hi', localId: 'k1' });
        oneOf(await Promise.all([groupSocket(), groupHttp(), groupSocket(), groupHttp()]));
        expect(await db.groupMessage.count({ where: { groupId: group.id } })).toBe(1);

        oneOf(await Promise.all([1, 2, 3].map(() => post(`/api/tickets/${ticket.id}/messages`, { content: 'hi', localId: 'k1' }))));
        expect(await db.ticketMessage.count({ where: { ticketId: ticket.id } })).toBe(1);

        oneOf(await Promise.all([1, 2, 3].map(() => post(`/api/conversations/${conversation.id}/messages`, { text: 'hi', localId: 'k1' }))));
        expect(await db.message.count({ where: { conversationId: conversation.id } })).toBe(1);
    });

    test('another person, another chat and no localId are different messages', async () => {
        const { ama, kojo, friendship } = await chats();
        const third = await seedUser('esi');
        const other = await db.friendship.create({ data: { requesterId: ama.id, addresseeId: third.id, status: 'ACCEPTED' } });
        const send = (chat, body) => post(`/api/friends/chat/${chat.id}/messages`, { content: 'hello', ...body });

        const ids = [await send(friendship, { localId: 'k1' }), await send(other, { localId: 'k1' }), await send(friendship, {}), await send(friendship, {})];
        global.__SO_USER__ = { id: kojo.id, username: kojo.username };
        ids.push(await send(friendship, { localId: 'k1' }));
        expect(new Set(ids).size).toBe(5);
        expect(await db.directMessage.count({ where: { friendshipId: friendship.id } })).toBe(4);
    });

    test('rows from before the rule may repeat a localId, and a retry finds the oldest', async () => {
        const { ama, kojo, friendship } = await chats();
        const old = (minute) => db.directMessage.create({
            data: { friendshipId: friendship.id, senderId: ama.id, receiverId: kojo.id, content: 'hello', messageType: 'TEXT', localId: 'k1', createdAt: new Date(Date.UTC(2026, 11, 1, 9, minute)) },
        });
        await old(5);
        const oldest = await old(1);
        expect(await post(`/api/friends/chat/${friendship.id}/messages`, { content: 'hello', localId: 'k1' })).toBe(oldest.id);
        expect(await db.directMessage.count({ where: { friendshipId: friendship.id } })).toBe(2);
    });
});
