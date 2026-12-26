// =============================================================================
// Blocking a person.
//
// A block in EITHER direction stops contact in BOTH. Every way one person can
// reach another directly is tried here from the blocker's side and from the
// blocked person's side: each must answer with the same neutral words and store
// and announce nothing. The same attempt with no block is not refused, so the
// refusal comes from the block and not from a broken setup.
//
// The real controllers and services run over an in-memory store that knows the
// columns and unique keys of schema.prisma (test-support/storeRewardsPrismaStub).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../services/fraudDetectionService', () => ({ evaluate: jest.fn(async () => ({ allowed: true, triggeredRules: [] })) }));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, _res, next) => { req.user = { id: 1, username: 'ama' }; next(); } }));
jest.mock('ws', () => {
    class Server {
        constructor() { this.handlers = {}; Server.last = this; }
        on(event, fn) { this.handlers[event] = fn; }
    }
    return { Server, OPEN: 1 };
});

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { sendPushNotification } = require('../utils/firebaseService');
const blocks = require('../services/userBlockService');
const blockCtrl = require('../controllers/blockController');
const dms = require('../controllers/directMessageController');
const friends = require('../controllers/friendController');
const peer = require('../controllers/peerTransferController');
const paymentRequests = require('../controllers/paymentRequestController');
const tickets = require('../controllers/ticketController');
const actions = require('../controllers/messageActionController');
const gifts = require('../controllers/azmGiftController');
const groupCtrl = require('../controllers/groupChatController');
const users = require('../controllers/userController');
const { GroupChatService } = require('../services/groupChatService');
const { GroupJoinRequestService: GroupJoinRequests } = require('../services/groups/groupJoinRequest.service');
const { ConversationMoneyService } = require('../services/conversationMoneyService');
const SusuInvites = require('../services/susu/susuInvite.service');
const externalPayments = require('../services/externalPaymentStore');
const { IdentityService } = require('../services/identity/identity.service');
const StoryService = require('../services/storyService');
const highlights = require('../services/storyHighlightService');
const NotificationService = require('../services/notificationService');
const FriendSocketService = require('../services/friendSocketService');
const ChatSocketService = require('../services/chatSocketService');
const TicketSocketService = require('../services/ticketSocketService');
const WebRTCSocketService = require('../services/webrtcSocketService');
const { createWsBridge } = require('../src/sockets/wsBridge');
const { setupSocketHandlers } = require('../src/sockets/connectionHandler');
const { DEFAULTS } = require('../services/privacyChoices');

const ME = 1;
const KOJO = 2; // a friend, and the other side of the block
const ESI = 3; // a friend with no block
const KOFI = 4; // no friendship; blocked together with Kojo
const NEUTRAL = { code: 'CANNOT_CONTACT', message: 'You cannot send this to them.' };
const PAST = new Date(Date.now() - 60_000);
const LATER = new Date(Date.now() + 3_600_000);

const DIRECTIONS = [
    ['I blocked them', [[ME, KOJO], [ME, KOFI]]],
    ['they blocked me', [[KOJO, ME], [KOFI, ME]]],
];

function world(pairs = []) {
    const person = (id, username) => ({
        id, username, displayName: null, profilePictureUrl: null, azamanId: `AZM-00000000${id}`, isDeleted: false,
        phoneNumber: `+23324400000${id}`, phoneVerified: true, discoverable: true, phoneHash: `hash-${id}`,
        fcmToken: `tok-${id}`, notificationPrefs: null, isOnline: true, lastSeenAt: PAST, azmBalance: 100, createdAt: PAST,
    });
    const message = (id, senderId, receiverId) => ({
        id, friendshipId: 'f-kojo', senderId, receiverId, content: `text ${id}`, messageType: 'TEXT', isRead: false,
        reactions: {}, deletedAt: null, expiresAt: null, createdAt: new Date(), isStarred: false, isPinned: false,
    });
    const friendship = (id, other) => ({
        id, requesterId: other, addresseeId: ME, status: 'ACCEPTED', createdAt: PAST, updatedAt: PAST, localNicknames: null,
    });
    const deal = { name: 'Deal', type: 'BUY', targetAmount: 5, targetCurrency: 'GHS', businessProfileId: null };
    const db = createStore({
        user: [person(ME, 'ama'), person(KOJO, 'kojo'), person(ESI, 'esi'), person(KOFI, 'kofi')],
        userBlock: pairs.map(([blockerId, blockedId], i) => ({ id: `b${i}`, blockerId, blockedId, createdAt: new Date(PAST.getTime() + i) })),
        friendship: [friendship('f-kojo', KOJO), friendship('f-esi', ESI)],
        directMessage: [message('mine', ME, KOJO), message('theirs', KOJO, ME)],
        ticket: [
            { ...deal, id: 't-friend', friendshipId: 'f-kojo', creatorId: KOJO, counterpartyId: ME, status: 'OPEN' },
            { ...deal, id: 't-closed', friendshipId: 'f-kojo', creatorId: KOJO, counterpartyId: ME, status: 'CLOSED' },
            { ...deal, id: 't-shop', friendshipId: null, businessProfileId: 'shop', creatorId: ME, counterpartyId: KOJO, status: 'OPEN' },
        ],
        groupChat: [{ id: 'g', name: 'Class of 08', createdById: ME, susuGroupId: null }],
        groupMember: [{ id: 'gm-me', groupId: 'g', userId: ME, role: 'ADMIN', removedAt: null }],
        susuGroup: [{ id: 's', status: 'CONFIGURING' }],
    });
    // Relations the store cannot follow.
    db.groupChat.findUnique = async () => ({ id: 'g', name: 'Class of 08', susuGroupId: null, members: db.tables.groupMember });
    const personal = { id: 'c-personal', type: 'PERSONAL', participants: [{ id: ME }, { id: KOJO }] };
    db.conversation = {
        findUnique: async ({ where }) => (where.id === 'c-personal' ? personal : null),
        findFirst: async () => null,
        create: async () => ({ ...personal }),
    };
    const emitted = [];
    const channel = (rooms) => ({
        to: (r) => channel(rooms.concat(r)), except: () => channel(rooms),
        emit: (event, payload) => emitted.push({ rooms, event, payload }),
    });
    const io = { to: (r) => channel([].concat(r)), in: () => ({ allSockets: async () => new Set() }), sockets: { emit: () => {} } };
    return { db, io, emitted };
}

const tables = (w) => JSON.stringify(w.db.tables);
const settle = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function call(handler, w, { body = {}, params = {}, query = {}, headers = {}, user = ME, services = {} } = {}) {
    const out = { status: 200, body: null };
    const res = { locals: {}, status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    const settings = { prisma: w.db, socketio: w.io, io: w.io, ...services };
    await handler({ app: { get: (k) => settings[k] }, prisma: w.db, user: { id: user, username: 'ama' }, body, params, query, headers }, res);
    return out;
}

/** What the sender is told, over REST or by a service that throws. */
const rest = (handler, options) => async (w) => {
    const out = await call(handler, w, typeof options === 'function' ? options(w) : options);
    return { status: out.status, code: out.body?.code, message: out.body?.message };
};
const thrown = async (promise) => {
    try { await promise; return { status: 200 }; } catch (e) { return { status: e.status ?? e.httpStatus, code: e.code, message: e.message }; }
};

function socketFor(user, rooms = []) {
    const handlers = {};
    const sent = [];
    const relayed = [];
    const relay = (room, except = []) => ({
        except: (e) => relay(room, except.concat(e)),
        emit: (event, payload) => relayed.push({ room, except, event, payload }),
    });
    return {
        sent, relayed,
        socket: {
            id: `s${user}`, user: { id: user }, rooms: new Set(rooms),
            on: (e, fn) => { (handlers[e] = handlers[e] || []).push(fn); },
            join(r) { this.rooms.add(r); }, leave(r) { this.rooms.delete(r); },
            emit: (event, payload) => sent.push({ event, payload }),
            to: (room) => relay(room), broadcast: relay('everyone'),
        },
        fire: async (event, data) => { for (const fn of handlers[event] || []) await fn(data); },
    };
}

/** A socket event; the refusal is the error event the sender gets. */
const socketPath = (register, event, data) => async (w) => {
    const s = socketFor(ME);
    register(w, s.socket);
    await s.fire(event, data);
    const error = s.sent.find((x) => x.event.endsWith('_error'));
    return { status: error ? 403 : 200, code: error?.payload.code, message: error?.payload.message };
};
const friendSocket = (w, socket) => new FriendSocketService(w.io, w.db).registerHandlers(socket);
const chatSocket = (w, socket) => new ChatSocketService(w.io, w.db).registerHandlers(socket);
const ticketSocket = (w, socket) => new TicketSocketService(w.io, w.db).registerHandlers(socket);
const callSocket = (w, socket) => new WebRTCSocketService(w.io, w.db).register(socket, ME);

const SECRET = 'ws_bridge_test_secret_32_characters__';
function bridge(w, onAnnounce = () => {}) {
    const all = (except = []) => ({ except: (e) => all(except.concat(e)), emit: (event, payload) => onAnnounce({ event, payload, except }) });
    createWsBridge({}, { prisma: w.db, JWT_SECRET: SECRET, io: { ...w.io, sockets: all() } });
    const server = WebSocket.Server.last;
    return (userId) => {
        const handlers = {};
        const sent = [];
        const ws = { readyState: 1, on: (e, fn) => { handlers[e] = fn; }, send: (m) => sent.push(JSON.parse(m)), close: () => {} };
        server.handlers.connection(ws, { url: `/ws?token=${jwt.sign({ id: userId }, SECRET)}` });
        return { sent, handlers, send: (type, payload) => handlers.message(Buffer.from(JSON.stringify({ type, payload }))) };
    };
}

const money = (data) => (w) => thrown(new ConversationMoneyService({ prisma: w.db, io: w.io }).sendMoney({
    user: { id: ME, username: 'ama' }, conv: { id: 'c-personal', type: 'PERSONAL', participants: [{ id: ME }, { id: KOJO }] },
    currency: 'USDC', clientRequestId: 'request-0001', ...data,
}));
const groupService = (w) => new GroupChatService(w.db, w.io, { sendNotification: async () => {} });
const inGroups = (body, params) => (w) => ({ body, params, services: { groupChatService: groupService(w) } });
const joinRequests = (w) => new GroupJoinRequests(w.db, { io: w.io, notificationService: { sendNotification: async () => {} } });
const susuInvite = (data) => (w) => thrown(new SusuInvites(w.db).createInvite({ susuGroupId: 's', inviterId: ME, ...data }));

async function throughConversationRoute(w, body) {
    const app = express();
    app.use(express.json());
    app.set('prisma', w.db);
    app.set('socketio', w.io);
    app.use('/api/conversations', require('../routes/conversationRoutes'));
    const res = await request(app).post('/api/conversations/c-personal/messages').send(body);
    return { status: res.status, code: res.body.code, message: res.body.message };
}

const pendingFromKofi = () => ({ id: 'f-kofi', requesterId: KOFI, addresseeId: ME, status: 'PENDING', createdAt: PAST, updatedAt: PAST });

const inChat = { params: { friendshipId: 'f-kojo' } };
const SEND_PATHS = [
    ['text message', rest(dms.sendMessage, { ...inChat, body: { content: 'hi' } })],
    ['picture', rest(dms.sendMessage, { ...inChat, body: { messageType: 'IMAGE', mediaUrl: 'http://localhost:3000/uploads/chat/images/a.jpg' } })],
    ['voice note', rest(dms.sendMessage, { ...inChat, body: { messageType: 'AUDIO', mediaUrl: 'http://localhost:3000/uploads/chat/audio/a.m4a' } })],
    ['sticker', rest(dms.sendMessage, { ...inChat, body: { messageType: 'STICKER', stickerAssetPath: 'assets/stickers/wave.json' } })],
    ['message edit', rest(dms.editMessage, { params: { id: 'mine' }, body: { newContent: 'new words' } })],
    ['message reaction', rest(dms.reactToMessage, { params: { id: 'theirs' }, body: { emoji: '🔥' } })],
    ['link preview on a sent message', rest(dms.updateLinkPreview, { params: { messageId: 'mine' }, body: { linkPreview: { title: 'x' } } })],
    ['forwarded message', rest(actions.forwardMessage, { body: { messageId: 'mine', fromContext: 'direct', toContext: 'direct', toConversationId: 'f-kojo' } })],
    ['message forwarded into a personal conversation', rest(actions.forwardMessage, { body: { messageId: 'mine', fromContext: 'direct', toContext: 'trade', toConversationId: 'c-personal' } })],
    ['friend request', rest(friends.sendFriendRequest, { body: { addresseeId: KOFI } })],
    ['friend request by Azaman ID', rest(friends.sendFriendRequest, { body: { addresseeAzamanId: 'AZM-000000004' } })],
    ['accepting a friend request', rest(friends.acceptFriendRequest, { params: { id: 'f-kofi' } }), (w) => w.db.tables.friendship.push(pendingFromKofi())],
    ['transfer in a friend chat', rest(peer.sendFunds, { body: { friendshipId: 'f-kojo', amount: '5' } })],
    ['transfer request in a friend chat', rest(peer.requestFunds, { body: { friendshipId: 'f-kojo', amount: '5' } })],
    ['cedi payment request', rest(paymentRequests.create, { body: { requestMode: 'DIRECT', recipientUserId: KOJO, amount: '5.00', currency: 'GHS' } })],
    ['payment record', (w) => {
        const tx = { ...w.db, $queryRaw: async (sql) => (sql.join('').includes('"Friendship"') ? [{ requesterId: KOJO, addresseeId: ME }] : []) };
        return thrown(externalPayments.create({ $transaction: (fn) => fn(tx) }, ME, { friendshipId: 'f-kojo', kind: 'SEND', amount: '5.00', clientRequestId: 'r1' }));
    }],
    ['ticket with a friend', rest(tickets.createTicket, { body: { friendshipId: 'f-kojo', name: 'Deal', type: 'BUY', targetAmount: 5, targetCurrency: 'GHS' } })],
    ['ticket message', rest(tickets.sendTicketMessage, { params: { id: 't-friend' }, body: { content: 'hi' } })],
    ['reopened ticket', rest(tickets.changeTicketStatus, { params: { id: 't-closed' }, body: { status: 'OPEN' } })],
    ['conversation text', (w) => throughConversationRoute(w, { type: 'TEXT', text: 'hi' })],
    ['encrypted conversation message', (w) => throughConversationRoute(w, { e2ee: { v: 1 } })],
    ['money in a conversation', money({ type: 'MONEY_SEND', moneyAmount: '5', recipientId: KOJO })],
    ['money request in a conversation', money({ type: 'MONEY_REQUEST', moneyAmount: '5', fromUserId: KOJO })],
    ['escrow ticket in a conversation', money({ type: 'ESCROW_TICKET', amount: '5', itemName: 'Phone' })],
    ['AZM gift', rest(gifts.sendGift, { body: { receiverId: KOJO, amount: 5, message: 'hi' }, headers: { 'idempotency-key': 'gift-key-0001' } })],
    ['new group with them in it', rest(groupCtrl.create, inGroups({ name: 'New', initialMemberIds: [KOJO, ESI] }))],
    ['adding them to a group', rest(groupCtrl.addMember, inGroups({ userId: KOJO }, { id: 'g' }))],
    ['adding them to a group by phone', rest(groupCtrl.addMember, inGroups({ phone: '+233244000002' }, { id: 'g' }))],
    ['proposing them for a group', (w) => thrown(joinRequests(w).propose({ groupId: 'g', proposerId: ME, targetUserIds: [ESI, KOJO] }))],
    ['direct add to a group', (w) => thrown(joinRequests(w).adminDirectAdd({ groupId: 'g', adminId: ME, targetUserId: KOJO }))],
    ['Susu invite to a friend', susuInvite({ channel: 'FRIEND', inviteeUserId: KOJO })],
    ['Susu invite by phone', susuInvite({ channel: 'PHONE', inviteePhone: '+233244000002' })],
    ['socket message', socketPath(friendSocket, 'send_friend_message', { friendshipId: 'f-kojo', content: 'hi', tempId: 'x' })],
    ['socket message, newer event', socketPath(friendSocket, 'send_friend_message_v2', { friendshipId: 'f-kojo', content: 'hi', localId: 'x' })],
    ['socket reaction', socketPath(chatSocket, 'react_to_message', { messageId: 'theirs', emoji: '🔥', context: 'friend' })],
    ['socket edit', socketPath(chatSocket, 'edit_message', { messageId: 'mine', newContent: 'new words', context: 'friend' })],
    ['new personal chat', socketPath(chatSocket, 'join_personal_chat', { otherUserId: KOJO })],
    ['transfer notice', socketPath(chatSocket, 'send_crypto_transfer', { receiverId: KOJO, amountUsdc: 5, conversationId: 'c-personal' })],
    ['call', socketPath(callSocket, 'webrtc_call_initiate', { calleeId: KOJO, type: 'audio' })],
    ['raw WebSocket message', async (w) => {
        const me = bridge(w)(ME);
        await me.send('message:send', { conversationId: 'c-personal', content: 'hi', text: 'hi', tempId: 'x' });
        const error = me.sent.find((m) => m.type === 'error' && m.payload.code);
        return { status: error ? 403 : 200, code: error?.payload.code, message: error?.payload.message };
    }],
];

describe.each(SEND_PATHS)('%s', (_name, attempt, prepare = () => {}) => {
    test.each(DIRECTIONS)('%s: refused in neutral words, with nothing stored, announced or pushed', async (_who, pairs) => {
        sendPushNotification.mockClear();
        const w = world(pairs);
        prepare(w);
        // Coming online over a socket is recorded; it is not part of the send.
        w.db.user.update = async () => ({});
        const before = tables(w);
        expect(await attempt(w)).toEqual({ status: 403, ...NEUTRAL });
        await settle();
        expect(tables(w)).toBe(before);
        expect(w.emitted).toEqual([]);
        expect(sendPushNotification).not.toHaveBeenCalled();
    });

    test('the same attempt is not refused when the blocks are with other people', async () => {
        const w = world([[KOJO, ESI], [KOFI, KOJO], [ME, 99]]);
        prepare(w);
        const outcome = await attempt(w);
        expect(outcome.code).not.toBe(NEUTRAL.code);
        expect(outcome.message).not.toBe(NEUTRAL.message);
    });
});

test('a failed block lookup refuses the send; it is never read as "not blocked"', async () => {
    const w = world();
    w.db.userBlock.findMany = async () => { throw new Error('connection lost'); };
    const out = await call(dms.sendMessage, w, { ...inChat, body: { content: 'hi' } });
    expect(out.status).toBe(500);
    expect(w.db.tables.directMessage).toHaveLength(2);
});

test('a database without the table yet has no blocks', async () => {
    const w = world();
    w.db.userBlock.findMany = async () => { throw Object.assign(new Error('no table'), { code: 'P2021' }); };
    expect((await call(dms.sendMessage, w, { ...inChat, body: { content: 'hi' } })).status).toBe(201);
});

describe.each(DIRECTIONS)('what is hidden: %s', (_who, pairs) => {
    const search = async (w, q) => (await call(friends.searchUsers, w, { query: { q } })).body.users.map((u) => u.id);

    test('people search, Azaman ID and phone contacts', async () => {
        expect(await search(world(), 'ko')).toEqual([KOFI, KOJO]);
        const w = world(pairs);
        expect(await search(w, 'ko')).toEqual([]);
        expect(await search(w, 'esi')).toEqual([ESI]);

        const identity = (x) => new IdentityService(x.db);
        await expect(identity(world()).lookupByAzamanId(ME, 'AZM-000000002')).resolves.toMatchObject({ azamanId: 'AZM-000000002' });
        const hidden = await thrown(identity(w).lookupByAzamanId(ME, 'AZM-000000002'));
        expect(hidden).toEqual(await thrown(identity(w).lookupByAzamanId(ME, 'AZM-000000099')));
        expect(hidden.code).toBe('USER_NOT_FOUND');
        const found = await identity(w).findVisibleByHashes(ME, ['hash-2', 'hash-3', 'hash-4']);
        expect(found.map((f) => f.user.id)).toEqual([ESI]);
    });

    test('a friend request from them waits unseen', async () => {
        for (const [w, shown] of [[world(), ['f-kofi']], [world(pairs), []]]) {
            w.db.tables.friendship.push(pendingFromKofi());
            const { body } = await call(friends.getPendingRequests, w);
            expect(body.requests.map((r) => r.id ?? r.friendshipId)).toEqual(shown);
            expect(w.db.tables.friendship.find((f) => f.id === 'f-kofi').status).toBe('PENDING');
        }
    });

    test('online state and last seen', async () => {
        const status = async (x) => (await call(users.getUserStatus, x, { params: { id: String(KOJO) } })).body;
        expect(await status(world())).toMatchObject({ isOnline: true, lastSeenAt: PAST });
        expect(await status(world(pairs))).toMatchObject({ success: true, isOnline: false, lastSeenAt: null });
    });

    test('coming and going is announced to everyone but them', async () => {
        const both = [`user_${KOJO}`, `user_${KOFI}`];
        const w = world(pairs);
        // Someone who shows it to everyone (services/privacyChoices.js).
        w.db.tables.privacyChoice.push({ ...DEFAULTS, userId: ME, lastSeen: 'EVERYONE' });
        const s = socketFor(ME);
        let connect;
        const quiet = { registerHandlers: () => {}, register: () => {}, attach: () => {} };
        const deps = new Proxy({ prisma: w.db, emitBalanceUpdate: async () => {} }, { get: (t, k) => (k in t ? t[k] : quiet) });
        setupSocketHandlers({ ...w.io, on: (_e, fn) => { connect = fn; } }, deps);
        connect(s.socket);
        await s.fire('disconnect');
        await settle(10);
        const seen = s.relayed.filter((r) => ['user_online', 'user_offline'].includes(r.event));
        expect(seen.map((r) => [r.event, r.except.sort()])).toEqual([['user_online', both], ['user_offline', both]]);

        const announced = [];
        bridge(w, (a) => announced.push(a))(ME).handlers.close();
        await settle(10);
        expect(announced.map((a) => [a.event, a.except.sort()])).toEqual([['user_online', both], ['user_offline', both]]);
    });

    test.each([
        ['typing_friend', friendSocket, { friendshipId: 'f-kojo', isTyping: true }, 'friend_chat_f-kojo'],
        ['typing (friend)', chatSocket, { context: 'friend', contextId: 'f-kojo', isTyping: true }, 'friend_chat_f-kojo'],
        ['typing (ticket)', chatSocket, { context: 'ticket', contextId: 't-friend', isTyping: true }, 'ticket_t-friend'],
        ['ticket_typing', ticketSocket, { ticketId: 't-friend', isTyping: true }, 'ticket_t-friend'],
        ['join_friend_chat', friendSocket, { friendshipId: 'f-kojo' }, 'nowhere'],
        ['leave_friend_chat', friendSocket, { friendshipId: 'f-kojo' }, 'friend_chat_f-kojo'],
    ])('%s says nothing to them', async (name, register, data, room) => {
        const relayed = async (w) => {
            const s = socketFor(ME, [room]);
            register(w, s.socket);
            await s.fire(name.split(' ')[0], data);
            return s.relayed.length;
        };
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }); // the typing auto-stop
        try {
            expect(await relayed(world())).toBeGreaterThan(0);
            expect(await relayed(world(pairs))).toBe(0);
        } finally { jest.useRealTimers(); }
    });

    test('typing over the raw WebSocket says nothing to them', async () => {
        for (const [w, heard] of [[world(), 1], [world(pairs), 0]]) {
            const connect = bridge(w);
            const kojo = connect(KOJO);
            await connect(ME).send('typing:start', { conversationId: 'c-personal' });
            expect(kojo.sent.filter((m) => m.type === 'typing:start')).toHaveLength(heard);
        }
    });

    test('reading their old messages sends no receipt, but still clears the unread count', async () => {
        const w = world(pairs);
        expect((await call(dms.markAsRead, w, inChat)).status).toBe(200);
        expect(w.db.tables.directMessage.find((m) => m.id === 'theirs').isRead).toBe(true);
        expect(w.emitted).toEqual([]);
        const open = world();
        await call(dms.markAsRead, open, inChat);
        expect(open.emitted.map((e) => e.event)).toContain('friend_messages_read');
    });

    test('ticket presence says nothing to them; a ticket with a shop goes on as before', async () => {
        const w = world(pairs);
        await call(tickets.pingPresence, w, { params: { id: 't-friend' }, body: { viewing: true } });
        expect(w.emitted).toEqual([]);
        await call(tickets.pingPresence, w, { params: { id: 't-shop' }, body: { viewing: true } });
        expect(w.emitted.length).toBeGreaterThan(0);
        const asked = await call(tickets.sendTicketMessage, w, { params: { id: 't-shop' }, body: { content: 'Is my order ready?' } });
        expect(asked.status).toBe(201);
    });

    describe('stories', () => {
        const story = (id, userId, businessProfileId = null) => ({
            id, userId, businessProfileId, mediaUrl: `https://media.example/${id}`, caption: null, createdAt: PAST, expiresAt: LATER, boostAzmSpent: 0,
        });
        function withStories(p) {
            const w = world(p);
            w.db.tables.story.push(story(10, KOJO), story(11, KOJO, 'shop'), story(12, ESI));
            const { findMany } = w.db.story;
            w.db.story.findMany = async ({ include, ...args }) => (await findMany(args)).map((s) => ({
                ...s, user: { id: s.userId }, businessProfile: s.businessProfileId && { id: s.businessProfileId }, views: [],
            }));
            return { ...w, svc: new StoryService(w.io, w.db) };
        }
        const feed = async (w) => (await w.svc.getFeed(ME)).flatMap((g) => g.stories.map((s) => s.id)).sort();

        test('their personal stories leave the feed; a story they posted for a business stays', async () => {
            expect(await feed(withStories([]))).toEqual([10, 11, 12]);
            expect(await feed(withStories(pairs))).toEqual([11, 12]);
        });

        test('a new story is not announced to them', async () => {
            const w = withStories(pairs);
            w.db.story.create = async ({ data }) => ({ id: 20, createdAt: PAST, ...data });
            await w.svc.create({ authorId: ME, mediaUrl: 'https://media.example/new' });
            expect(w.emitted.map((e) => e.rooms)).toEqual([[`user_${ESI}`]]);
        });

        test('a view of a story opened just before the block is neither kept nor told', async () => {
            const w = withStories(pairs);
            const kept = [];
            w.db.storyView.upsert = async ({ create }) => { kept.push(create.storyId); };
            await w.svc.markViewed('10', ME);
            expect([kept, w.emitted]).toEqual([[], []]);
            await w.svc.markViewed('11', ME);
            expect(kept).toEqual([11]);
        });

        test('their highlights read as not found', async () => {
            const w = world(pairs);
            w.db.storyHighlight.findUnique = async () => ({ id: 1, userId: KOJO, items: [] });
            // Highlights are for the author's friends, and the block still wins.
            w.db.friendship.findFirst = async () => ({ id: 'friends' });
            await expect(highlights.getHighlight(w.db, { highlightId: 1, requesterId: ME })).rejects.toThrow('Highlight not found');
            await expect(highlights.getHighlight(w.db, { highlightId: 1, requesterId: ESI })).resolves.toMatchObject({ id: 1 });
        });
    });
});

describe('pushes', () => {
    const pushes = async (w, actorId) => {
        sendPushNotification.mockClear();
        w.db.notification.create = async ({ data }) => { w.kept = (w.kept || 0) + 1; return { id: 'n', createdAt: PAST, ...data }; };
        await new NotificationService(w.db, w.io).sendNotification({
            userId: ME, actorId, title: 'Request Declined', body: 'kojo declined your request.', category: 'MONEY', actionPayload: { route: '/x' },
        });
        return sendPushNotification.mock.calls.length;
    };

    test('nothing the blocked person does reaches the blocker as a push; the record is still kept', async () => {
        const w = world([[ME, KOJO]]);
        expect(await pushes(w, KOJO)).toBe(0);
        expect(w.kept).toBe(1);
        expect(await pushes(w, ESI)).toBe(1);
        expect(await pushes(w)).toBe(1);
    });

    test('the blocked person still gets theirs, so nothing gives the block away', async () => {
        expect(await pushes(world([[KOJO, ME]]), KOJO)).toBe(1);
    });
});

describe('what a block leaves alone', () => {
    const app = (w) => {
        const a = express();
        a.use(express.json());
        a.set('prisma', w.db);
        a.use((req, _res, next) => { req.user = { id: ME }; next(); });
        a.get('/', blockCtrl.list);
        a.post('/', blockCtrl.block);
        a.delete('/:userId', blockCtrl.unblock);
        return a;
    };
    const blockedFlags = async (w, user) => {
        const { body } = await call(friends.getFriends, w, { user });
        return Object.fromEntries(body.friends.map((f) => [f.friendshipId, f.blockedByMe]));
    };

    test('the friendship, its messages and an open ticket; only the blocker\'s list says so; unblocking restores contact', async () => {
        const w = world();
        w.db.directMessage.groupBy = async () => [];
        const kept = () => JSON.stringify([w.db.tables.friendship, w.db.tables.directMessage, w.db.tables.ticket]);
        const before = kept();
        const send = async (user) => (await call(dms.sendMessage, w, { ...inChat, user, body: { content: 'hi' } })).status;

        for (let i = 0; i < 2; i += 1) {
            const res = await request(app(w)).post('/').send({ userId: KOJO });
            expect([res.status, res.body]).toEqual([200, { success: true, blocked: true }]);
        }
        expect(w.db.tables.userBlock).toHaveLength(1);
        expect(kept()).toBe(before);
        expect(w.emitted).toEqual([]);
        expect(await blockedFlags(w, ME)).toEqual({ 'f-kojo': true, 'f-esi': false });
        expect(await blockedFlags(w, KOJO)).toEqual({ 'f-kojo': false });
        expect([await send(ME), await send(KOJO)]).toEqual([403, 403]);
        expect(kept()).toBe(before);

        for (let i = 0; i < 2; i += 1) {
            const res = await request(app(w)).delete(`/${KOJO}`);
            expect([res.status, res.body]).toEqual([200, { success: true, blocked: false }]);
        }
        expect([await send(ME), await send(KOJO)]).toEqual([201, 201]);
        expect(await blockedFlags(w, ME)).toEqual({ 'f-kojo': false, 'f-esi': false });
    });

    test('an unblock lifts only my own block', async () => {
        const w = world([[ME, KOJO], [KOJO, ME]]);
        await request(app(w)).delete(`/${KOJO}`);
        expect(w.db.tables.userBlock).toMatchObject([{ blockerId: KOJO, blockedId: ME }]);
        expect(await blocks.isBlockedBetween(w.db, ME, KOJO)).toBe(true);
    });

    test('my list shows who I blocked, newest first, and never who blocked me', async () => {
        const w = world([[ME, KOJO], [KOFI, ME], [ME, ESI]]);
        const { body } = await request(app(w)).get('/');
        expect(body).toEqual({
            success: true,
            blocks: [[ESI, 'esi', 2], [KOJO, 'kojo', 0]].map(([id, username, i]) => ({
                user: { id, username, displayName: null, profilePictureUrl: null, teamBadge: null }, blockedAt: new Date(PAST.getTime() + i).toISOString(),
            })),
        });
    });

    test.each([
        [ME, 400, 'CANNOT_BLOCK_SELF'], [undefined, 400, 'INVALID_USER'], ['abc', 400, 'INVALID_USER'], [0, 400, 'INVALID_USER'],
        [{ id: 2 }, 400, 'INVALID_USER'], [9999999999, 400, 'INVALID_USER'], [77, 404, 'USER_NOT_FOUND'],
    ])('blocking %p answers %i %s', async (userId, status, code) => {
        const w = world();
        const res = await request(app(w)).post('/').send({ userId });
        expect([res.status, res.body.code]).toEqual([status, code]);
        expect(w.db.tables.userBlock).toEqual([]);
    });

    test('a deal already open can still be finished, with no chat card sent to them', async () => {
        const w = world([[KOJO, ME]]);
        const out = await call(tickets.changeTicketStatus, w, { params: { id: 't-friend' }, body: { status: 'CLOSED' } });
        expect(out.status).toBe(200);
        expect(w.db.tables.ticket.find((t) => t.id === 't-friend').status).toBe('CLOSED');
        expect(w.db.tables.directMessage).toHaveLength(2);
    });

    test('a group both are in: the message is delivered as before', async () => {
        const w = world([[ME, KOJO]]);
        w.db.tables.groupMember.push({ id: 'gm-kojo', groupId: 'g', userId: KOJO, role: 'MEMBER', removedAt: null });
        w.db.groupMember.findMany = async () => [];
        w.db.groupMessage.create = async ({ data }) => ({ id: 'gm1', ...data });
        await groupService(w).sendMessage({ groupId: 'g', senderId: KOJO, content: 'hello all' });
        expect(w.emitted.map((e) => [e.rooms, e.event])).toEqual([[['group_g'], 'new_group_message']]);
    });
});
