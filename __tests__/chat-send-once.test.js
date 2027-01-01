// =============================================================================
// A chat message sent twice with the same localId is one message.
//
// The app keeps a message until the server confirms it, and sends it again with
// the same localId when the answer was lost. Every send path is run for real
// here over an in-memory table that enforces the unique rule of schema.prisma,
// and each must answer the repeat with the first message and tell nobody else.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../middleware/authMiddleware', () => ({ protect: (_req, _res, next) => next(), adminOnly: (_req, _res, next) => next() }));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (_req, _res, next) => next() }));
jest.mock('ws', () => {
    class Server {
        constructor() { this.handlers = {}; Server.last = this; }
        on(event, fn) { this.handlers[event] = fn; }
    }
    return { Server, OPEN: 1 };
});

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const WebSocket = require('ws');
const { sendPushNotification } = require('../utils/firebaseService');
const { GroupChatService } = require('../services/groupChatService');
const { readLocalId, MAX_LOCAL_ID_LENGTH } = require('../services/chat/sendOnce');
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');

const ME = 11;
const FRIEND = 12;
const SECRET = 'send_once_test_secret_32_characters__';
const LOCAL = '0b8f6a52-6f0a-4a4f-9d0f-5a0a3d7f1c11';

// The columns the unique rule covers, as schema.prisma states them.
const UNIQUE = {
    directMessage: ['friendshipId', 'senderId', 'sendOnceId'],
    groupMessage: ['groupId', 'senderId', 'sendOnceId'],
    message: ['conversationId', 'senderId', 'sendOnceId'],
    ticketMessage: ['ticketId', 'senderId', 'sendOnceId'],
};

/** One message table. `beforeCreate` lets a test hold two sends at the same point. */
function table(name, world) {
    const model = SCHEMA[name[0].toUpperCase() + name.slice(1)];
    const known = (keys) => { for (const k of keys) if (!model.fields[k]) throw new Error(`Unknown field ${name}.${k}`); };
    const rows = world.rows[name] = [];
    const withSender = (row, include) => ({ ...row, ...(include?.sender ? { sender: { id: row.senderId, username: 'ama', profilePictureUrl: null } } : {}) });
    return {
        findMany: async () => [{ id: 'q1', content: 'Lunch?' }, { id: 'timed', content: 'Private', disappearAfterSeconds: 60 }],
        findFirst: jest.fn(async ({ where, include }) => {
            known(Object.keys(where));
            const row = rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v));
            return row ? withSender(row, include) : null;
        }),
        create: jest.fn(async ({ data, include }) => {
            known(Object.keys(data));
            await world.beforeCreate();
            const key = UNIQUE[name];
            const taken = data.sendOnceId != null && rows.some((r) => key.every((k) => r[k] === data[k]));
            if (taken) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: key } });
            const row = {
                id: `${name}-${rows.length + 1}`, createdAt: new Date(Date.UTC(2026, 11, 24, 9, rows.length)),
                localId: null, sendOnceId: null, metadata: null, deletedAt: null, isRead: false, ...data,
            };
            rows.push(row);
            return withSender(row, include);
        }),
    };
}

function world() {
    const w = { rows: {}, emitted: [], blocked: false, ticketStatus: 'OPEN', beforeCreate: async () => {} };
    const target = (rooms) => ({
        to: (r) => target([].concat(rooms, r)), except: () => target(rooms),
        emit: (event) => w.emitted.push({ rooms: [].concat(rooms), event }),
    });
    w.io = { to: (r) => target(r), in: () => ({ allSockets: async () => new Set() }), sockets: { emit: () => {}, except: () => ({ emit: () => {} }) } };
    const people = [{ id: ME, username: 'ama' }, { id: FRIEND, username: 'kojo' }];
    const update = jest.fn(async () => ({}));
    w.prisma = {
        directMessage: table('directMessage', w),
        groupMessage: table('groupMessage', w),
        message: table('message', w),
        ticketMessage: table('ticketMessage', w),
        friendship: {
            findUnique: async () => ({ id: 'f1', requesterId: ME, addresseeId: FRIEND, status: 'ACCEPTED', requester: { id: ME }, addressee: { id: FRIEND, fcmToken: 'tok' } }),
            update,
        },
        groupMember: {
            findUnique: async () => ({ removedAt: null }), findFirst: async () => ({ id: 'gm' }),
            findMany: async () => [{ userId: FRIEND, user: { id: FRIEND, fcmToken: 'tok' } }],
        },
        groupChat: { update, findUnique: async () => ({ name: 'Group' }) },
        ticket: {
            findUnique: async () => ({ id: 'k1', creatorId: ME, counterpartyId: FRIEND, friendshipId: 'f1', status: w.ticketStatus }),
            update,
        },
        trade: { findUnique: async () => ({ id: 7, userId: ME, vendorId: FRIEND }) },
        conversation: { findUnique: async () => ({ id: 'c1', type: 'PERSONAL', participants: people }) },
        chatPreference: { findMany: async () => [] },
        user: { findUnique: async () => ({ fcmToken: 'tok' }), findMany: async () => [], update: async () => ({}) },
        userBlock: { findMany: async () => (w.blocked ? [{ blockerId: FRIEND, blockedId: ME }] : []) },
    };
    return w;
}

// ── The ways to send. Each returns what the sender was told. ─────────────────

const rest = (mount, url, body) => async (w, localId, extra = {}) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: ME, username: 'ama' }; next(); });
    app.set('prisma', w.prisma);
    app.set('socketio', w.io);
    app.set('groupChatService', new GroupChatService(w.prisma, w.io, null));
    mount(app);
    const res = await request(app).post(url).send({ ...body, ...(localId === undefined ? {} : { localId }), ...extra });
    const message = res.body.message?.id ? res.body.message : res.body.data;
    return { ok: res.status === 201, id: message?.id, code: res.body.code, answer: res.body };
};

const socket = (file, event, body, { key = 'localId', ack = 'message_ack' } = {}) => async (w, localId, extra = {}) => {
    const Service = require(file);
    const handlers = {}; const sent = [];
    new Service(w.io, w.prisma).registerHandlers({
        id: 's', user: { id: ME }, rooms: new Set(),
        on: (e, fn) => { handlers[e] = fn; }, emit: (e, payload) => sent.push({ event: e, payload }), join: () => {},
    });
    await handlers[event]({ ...body, ...(localId === undefined ? {} : { [key]: localId }), ...extra });
    const acked = sent.find((s) => s.event === ack);
    const error = sent.find((s) => /error/.test(s.event));
    return { ok: Boolean(acked), id: acked?.payload.id, echoedId: acked?.payload[key], code: error?.payload.reason, answer: sent, error };
};

const bridge = async (w, localId, extra = {}) => {
    const { createWsBridge } = require('../src/sockets/wsBridge');
    createWsBridge({}, { prisma: w.prisma, JWT_SECRET: SECRET, io: w.io });
    const handlers = {}; const sent = [];
    WebSocket.Server.last.handlers.connection(
        { readyState: 1, on: (e, fn) => { handlers[e] = fn; }, send: (m) => sent.push(JSON.parse(m)), close: () => {} },
        { url: `/ws?token=${jwt.sign({ id: ME }, SECRET)}` },
    );
    const payload = { conversationId: 'c1', text: 'hello', ...(localId === undefined ? {} : { tempId: localId }), ...extra };
    await handlers.message(Buffer.from(JSON.stringify({ type: 'message:send', payload })));
    const acked = sent.find((s) => s.type === 'message:ack');
    const error = sent.find((s) => s.type === 'error');
    return { ok: Boolean(acked), id: acked?.payload.id, echoedId: acked?.payload.localId, code: error?.payload.code, answer: sent, error };
};

const PATHS = {
    'send_friend_message_v2': ['directMessage', socket('../services/friendSocketService', 'send_friend_message_v2', { friendshipId: 'f1', content: 'hello', messageType: 'TEXT' })],
    'send_friend_message (tempId)': ['directMessage', socket('../services/friendSocketService', 'send_friend_message', { friendshipId: 'f1', content: 'hello' }, { key: 'tempId', ack: 'friend_message_saved' })],
    'send_group_message': ['groupMessage', socket('../services/groupChatSocketService', 'send_group_message', { groupId: 'g1', content: 'hello', messageType: 'TEXT' })],
    'send_trade_message': ['message', socket('../services/chatSocketService', 'send_trade_message', { tradeId: 7, content: 'hello', messageType: 'TEXT' })],
    'raw WebSocket bridge (tempId)': ['message', bridge],
    'POST /friends/chat/:id/messages': ['directMessage', rest((app) => app.post('/m/:friendshipId', require('../controllers/directMessageController').sendMessage), '/m/f1', { content: 'hello' })],
    'POST /group-chats/:id/messages': ['groupMessage', rest((app) => app.post('/m/:id', require('../controllers/groupChatController').sendMessage), '/m/g1', { content: 'hello' })],
    'POST /tickets/:id/messages': ['ticketMessage', rest((app) => app.post('/m/:id', require('../controllers/ticketController').sendTicketMessage), '/m/k1', { content: 'hello' })],
    'POST /chat/send': ['message', rest((app) => app.post('/m', require('../controllers/chatController').sendMessage), '/m', { tradeId: 7, text: 'hello' })],
    'POST /conversations/:id/messages': ['message', rest((app) => app.use('/m', require('../routes/conversationRoutes')), '/m/c1/messages', { text: 'hello' })],
};
const SENDS = Object.entries(PATHS).map(([name, [tableName, send]]) => [name, tableName, send]);
const only = (...names) => SENDS.filter(([name]) => names.includes(name));

// What a send does apart from the answer to its sender.
const settle = () => new Promise((r) => { setImmediate(() => setImmediate(r)); });
const heard = async (w) => { await settle(); return { emitted: w.emitted.length, pushes: sendPushNotification.mock.calls.length }; };

beforeEach(() => sendPushNotification.mockClear());

test.each(only('send_group_message', 'POST /group-chats/:id/messages'))(
    '%s keeps the dimensions and verified caption together',
    async (_name, tableName, send) => {
        const w = world();
        w.prisma.groupMember.findMany = async ({ where }) => where.user
            ? [{ userId: FRIEND, user: { username: 'kojo' } }] : [];
        const url = '/uploads/chat/file';
        const size = { width: 480, height: 640 };
        await send(w, LOCAL, {
            type: 'IMAGE', content: 'Hi @kojo!', mediaUrl: url, mediaWidth: size.width, mediaHeight: size.height,
            media: { ...size, url, type: 'IMAGE' },
        });
        expect(w.rows[tableName][0].metadata).toEqual({
            media: size, mentionsV1: [{ userId: FRIEND, handle: 'kojo' }],
        });
    },
);

test.each(only('send_group_message', 'POST /group-chats/:id/messages'))(
    '%s binds a group handle once, including retries after it changes hands',
    async (name, tableName, send) => {
        const w = world();
        const lookup = jest.fn(async () => [{ userId: FRIEND, user: { username: 'Kojo' } }]);
        w.prisma.groupMember.findMany = (query) => query.where.user ? lookup(query) : [];
        const body = { content: 'Hello @KoJo!', metadata: { mentionsV1: [{ userId: ME, handle: 'kojo' }] } };
        const expected = { mentionsV1: [{ userId: FRIEND, handle: 'kojo' }] };
        const first = await send(w, LOCAL, body);
        expect(w.rows[tableName][0].metadata).toEqual(expected);
        lookup.mockResolvedValue([{ userId: 999, user: { username: 'kojo' } }]);
        const again = await send(w, LOCAL, body);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(again.id).toBe(first.id);
        if (name === 'send_group_message') {
            expect(first.answer[0].payload.metadata).toEqual(expected);
            expect(again.answer.map((entry) => entry.payload.metadata)).toEqual([expected, expected]);
        } else {
            expect(first.answer.message.metadata).toEqual(expected);
            expect(again.answer.message.metadata).toEqual(expected);
        }
    },
);

test('an online recipient alone does not confirm delivery of a direct message', async () => {
    const w = world();
    w.io.in = () => ({ allSockets: async () => new Set(['online']) });
    const result = await PATHS.send_friend_message_v2[1](w, LOCAL);
    expect(result.ok).toBe(true);
    expect(w.emitted.map((e) => e.event)).not.toContain('message_delivered');
});

describe.each(SENDS)('%s', (_name, tableName, send) => {
    test('a repeat gets the first message back, in the same shape, and tells nobody else', async () => {
        const w = world();
        const first = await send(w, LOCAL);
        expect(first).toMatchObject({ ok: true, id: `${tableName}-1` });
        const after = await heard(w);
        expect(after.emitted).toBeGreaterThan(0);

        const again = await send(w, LOCAL);
        expect(again).toMatchObject({ ok: true, id: first.id });
        // JSON, as on the wire. The socket paths add an echo, checked below.
        const strip = (r) => JSON.parse(JSON.stringify(Array.isArray(r.answer) ? r.answer.find((e) => /ack|saved/.test(e.event || e.type)) : r.answer));
        expect(strip(again)).toEqual(strip(first));
        expect(w.rows[tableName]).toHaveLength(1);
        expect(await heard(w)).toEqual(after);
    });

    test('two sends at the same moment store one message, and both senders get it', async () => {
        const w = world();
        // Both have looked and found nothing before either is stored.
        let waiting = 0; let release;
        const both = new Promise((r) => { release = r; });
        w.beforeCreate = () => { waiting += 1; if (waiting === 2) release(); return both; };
        const [a, b] = await Promise.all([send(w, LOCAL), send(w, LOCAL)]);
        expect(waiting).toBe(2);
        expect([a.ok, b.ok]).toEqual([true, true]);
        expect(a.id).toBe(b.id);
        expect(w.rows[tableName]).toHaveLength(1);

        const single = world();
        sendPushNotification.mockClear();
        await send(single, LOCAL);
        expect(w.emitted).toHaveLength((await heard(single)).emitted);
    });

    test('another localId is another message, and so is another sender', async () => {
        const w = world();
        await send(w, LOCAL);
        w.rows[tableName].push({ ...w.rows[tableName][0], id: 'theirs', senderId: FRIEND, localId: 'theirs', sendOnceId: 'theirs' });
        expect((await send(w, 'theirs')).id).not.toBe('theirs');
        expect((await send(w, 'another')).ok).toBe(true);
        expect(w.rows[tableName]).toHaveLength(4);
    });

    test.each([[undefined], [null], ['']])('an app that sends localId %p posts every time, as before', async (localId) => {
        const w = world();
        const first = await send(w, localId);
        const second = await send(w, localId);
        expect([first.ok, second.ok]).toEqual([true, true]);
        expect(first.id).not.toBe(second.id);
        expect(w.rows[tableName].map((r) => r.sendOnceId)).toEqual([null, null]);
    });

    test('a message stored before the unique column existed is found by its localId', async () => {
        const w = world();
        const first = await send(w, LOCAL);
        w.rows[tableName][0].sendOnceId = null;
        expect((await send(w, LOCAL)).id).toBe(first.id);
        expect(w.rows[tableName]).toHaveLength(1);
    });

    test('a failure that is not a repeat is still reported', async () => {
        const w = world();
        w.beforeCreate = async () => { throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }); };
        const r = await send(w, LOCAL);
        expect([r.ok, r.id]).toEqual([false, undefined]);
        expect(w.emitted).toEqual([]);
    });
});

describe.each(SENDS.filter(([name]) => name !== 'send_friend_message (tempId)'))('%s refuses a localId it cannot keep', (_name, tableName, send) => {
    test.each([[42], [{ a: 1 }], [['x']], [true], ['x'.repeat(MAX_LOCAL_ID_LENGTH + 1)], ['a\u0000b'], ['é']])('%p', async (localId) => {
        const w = world();
        expect(await send(w, localId)).toMatchObject({ ok: false, code: 'INVALID_LOCAL_ID' });
        expect(w.rows[tableName]).toEqual([]);
    });
});

test('the older friend event sends without a tempId it cannot keep, as it always did', async () => {
    const w = world();
    const [[, , send]] = only('send_friend_message (tempId)');
    expect(await send(w, 1735000000000)).toMatchObject({ ok: true, echoedId: 1735000000000 });
    expect(w.rows.directMessage[0]).toMatchObject({ localId: null, sendOnceId: null });
});

test('readLocalId keeps the id as sent, up to the limit', () => {
    const longest = 'x'.repeat(MAX_LOCAL_ID_LENGTH);
    expect(readLocalId(longest)).toEqual({ ok: true, localId: longest });
    expect(readLocalId(LOCAL)).toEqual({ ok: true, localId: LOCAL });
});

describe('what the sender hears on a socket', () => {
    test.each([
        ['send_friend_message_v2', 'directMessage'],
        ['send_group_message', 'groupMessage'],
    ])('%s discards a timed quote on write and on repeat', async (name, tableName) => {
        const w = world();
        const [[, , send]] = only(name);
        const reply = { replyToId: 'timed', replyToText: 'Private', replyToSenderName: 'Kojo' };
        await send(w, LOCAL, reply);
        expect(w.rows[tableName][0]).toMatchObject({ replyToId: 'timed', replyToText: null });
        // Reproduce a row saved by the previous writer.
        w.rows[tableName][0].replyToText = 'Private';
        const again = await send(w, LOCAL, reply);
        expect(again.answer[1].payload).toMatchObject({ replyToId: 'timed', replyToText: null });
        expect(w.rows[tableName]).toHaveLength(1);
    });
    test.each([
        ['send_friend_message_v2', 'new_friend_message', 'directMessage'],
        ['send_group_message', 'new_group_message', 'groupMessage'],
        ['send_trade_message', 'new_trade_message', 'message'],
    ])('%s: the repeat is acknowledged and echoed to that connection only', async (name, event, tableName) => {
        const w = world();
        const [[, , send]] = only(name);
        const full = {
            replyToId: 'q1', replyToText: 'Lunch?', replyToSenderName: 'kojo', mediaUrl: 'http://localhost:3000/uploads/chat/images/a.jpg', mediaType: 'image',
            mediaMimeType: 'image/jpeg', mediaSize: 10, mediaWidth: 40, mediaHeight: 30, messageType: 'IMAGE',
        };
        const broadcast = [];
        const to = w.io.to;
        w.io.to = (room) => ({ ...to(room), emit: (e, payload) => { broadcast.push({ e, payload }); } });
        await send(w, LOCAL, full);
        const again = await send(w, LOCAL, full);
        expect(again.answer.map((s) => s.event)).toEqual(['message_ack', event]);
        expect(again.answer[0].payload).toMatchObject({ localId: LOCAL, id: `${tableName}-1`, status: 'sent' });
        // The echo is what the room was sent the first time.
        const first = broadcast.filter((b) => b.e === event);
        expect(first.length).toBeGreaterThan(0);
        expect(again.answer[1].payload).toEqual(first[0].payload);
        expect(again.answer[1].payload).toMatchObject({ localId: LOCAL, replyToText: 'Lunch?', mediaUrl: full.mediaUrl });
    });

    test('a first message deleted since is acknowledged, and its words are not sent again', async () => {
        const w = world();
        const [[, , send]] = only('send_friend_message_v2');
        await send(w, LOCAL);
        w.rows.directMessage[0].deletedAt = new Date();
        expect((await send(w, LOCAL)).answer.map((s) => s.event)).toEqual(['message_ack']);
        const [[, , post]] = only('POST /friends/chat/:id/messages');
        expect((await post(w, LOCAL)).answer.message).toMatchObject({ id: 'directMessage-1', content: '' });
    });

    test.each([
        ['send_friend_message_v2', 'friend_error', 'not_found', (p) => { p.friendship.findUnique = async () => null; }],
        ['send_friend_message_v2', 'friend_error', 'not_friends', (p) => { p.friendship.findUnique = async () => ({ requesterId: ME, addresseeId: FRIEND, status: 'PENDING' }); }],
        ['send_friend_message_v2', 'friend_error', 'not_participant', (p) => { p.friendship.findUnique = async () => ({ requesterId: 98, addresseeId: 99, status: 'ACCEPTED' }); }],
        ['send_group_message', 'group_error', 'not_member', (p) => { p.groupMember.findFirst = async () => null; }],
        ['send_trade_message', 'chat_error', 'not_participant', (p) => { p.trade.findUnique = async () => ({ userId: 98, vendorId: 99 }); }],
    ])('%s: %s %s names the refused message', async (name, event, reason, arrange) => {
        const w = world();
        arrange(w.prisma);
        const [[, tableName, send]] = only(name);
        expect((await send(w, LOCAL)).answer).toEqual([{ event, payload: { reason, localId: LOCAL } }]);
        expect(w.rows[tableName]).toEqual([]);
    });
});

describe('a message that was stored is not reported as refused afterwards', () => {
    test.each(only('send_friend_message_v2', 'raw WebSocket bridge (tempId)', 'POST /friends/chat/:id/messages', 'POST /conversations/:id/messages'))(
        '%s: when one of the two has blocked the other since', async (_name, tableName, send) => {
            const w = world();
            const first = await send(w, LOCAL);
            w.blocked = true;
            expect(await send(w, LOCAL)).toMatchObject({ ok: true, id: first.id });
            expect(await send(w, 'a-new-one')).toMatchObject({ ok: false, code: 'CANNOT_CONTACT' });
            expect(w.rows[tableName]).toHaveLength(1);
        },
    );

    test('a ticket message, when the ticket was closed since', async () => {
        const w = world();
        const [[, , send]] = only('POST /tickets/:id/messages');
        const first = await send(w, LOCAL);
        w.ticketStatus = 'CLOSED';
        expect(await send(w, LOCAL)).toMatchObject({ ok: true, id: first.id });
        expect((await send(w, 'a-new-one')).ok).toBe(false);
    });
});

test('the migration, run as written on PostgreSQL: old repeats stay, a new one is refused', () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/chat-send-once-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
    const result = JSON.parse(out.split('RESULT ')[1]);
    expect(Object.keys(result).sort()).toEqual(['DirectMessage', 'GroupMessage', 'Message', 'TicketMessage']);
    for (const [name, facts] of Object.entries(result)) {
        expect([name, facts]).toEqual([name, {
            oldRowsKept: 2, nullable: 'YES',
            first: 'accepted', again: '23505', otherSender: 'accepted', otherChat: 'accepted', noId: 'accepted', noIdAgain: 'accepted',
        }]);
    }
    for (const [name, key] of Object.entries(UNIQUE)) {
        expect(SCHEMA[name[0].toUpperCase() + name.slice(1)].fields.sendOnceId).toBeDefined();
        expect(key).toContain('sendOnceId');
    }
});
