// =============================================================================
// Work, business, ticket and trade chats take no stickers.
//
// Personal friend and group chats keep them. Every other send path either
// stored a sticker it had no column to picture (trade socket, raw WebSocket
// bridge, forwarding) or dropped the picture and sent the text (REST). They
// now answer STICKERS_NOT_ALLOWED, and nothing is stored or announced.
//
// Stub Prisma only; no database is used.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/chatOfflinePush', () => ({ pushDirectMessage: jest.fn(), pushGroupMessage: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => {
    const real = jest.requireActual('../middleware/authMiddleware');
    return { ...real, protect: (req, _res, next) => { req.user = { id: 11, username: 'ama' }; next(); } };
});
jest.mock('../middleware/banGuardMiddleware', () => {
    const real = jest.requireActual('../middleware/banGuardMiddleware');
    const signedIn = (req, _res, next) => { req.user = { id: 11, username: 'ama' }; next(); };
    return { ...real, protectActive: signedIn, checkBan: signedIn };
});
jest.mock('ws', () => {
    class Server {
        constructor() { this.handlers = {}; Server.last = this; }
        on(event, fn) { this.handlers[event] = fn; }
    }
    return { Server, OPEN: 1 };
});

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const WebSocket = require('ws');
const { carriesSticker } = require('../services/ordinaryChatMessage');
const { forwardMessage } = require('../controllers/messageActionController');
const ChatSocketService = require('../services/chatSocketService');
const { createWsBridge } = require('../src/sockets/wsBridge');

const ME = 11;
const PEER = 12;
const ASSET = 'assets/stickers/static/wave.png';
const STICKERS = [
    ['a sticker', { type: 'STICKER', stickerAssetPath: ASSET }],
    ['a lower case messageType', { messageType: ' sticker ' }],
    ['a sticker attached to a text', { type: 'TEXT', stickerAssetPath: ASSET }],
    ['a sticker named as the media type', { type: 'IMAGE', mediaType: 'STICKER', mediaUrl: 'https://media.example/a.png' }],
    ['a sticker in the metadata', { type: 'TEXT', metadata: { stickerAssetPath: ASSET } }],
];

function fakeIo() {
    const emitted = [];
    const channel = { to: () => channel, emit: (event, payload) => emitted.push({ event, payload }) };
    return { emitted, to: () => channel, in: () => ({ allSockets: async () => new Set(['online']) }), sockets: { emit: () => {} } };
}

function fakePrisma(convType = 'TRADE') {
    const created = [];
    const create = async ({ data }) => {
        created.push(data);
        return { id: 'new', createdAt: new Date(), ...data, sender: { id: ME, username: 'ama' } };
    };
    const conversation = { id: 'c1', type: convType, tradeId: convType === 'TRADE' ? '7' : null, participants: [{ id: ME }, { id: PEER }] };
    const trade = { id: 7, userId: ME, vendorId: PEER };
    return {
        created,
        message: { create, findFirst: async () => null },
        directMessage: { create, findFirst: async () => null },
        groupMessage: { create, findFirst: async () => null },
        ticketMessage: { create },
        businessTeamMessage: { create },
        trade: { findUnique: async () => trade },
        conversation: { findUnique: async ({ include }) => ({ ...conversation, ...(include?.trade ? { trade: convType === 'TRADE' ? trade : null } : {}) }) },
        ticket: { findUnique: async () => ({ id: 'k1', status: 'OPEN', creatorId: ME, counterpartyId: PEER }), update: async () => ({}) },
        user: { update: async () => ({}) },
    };
}

describe('what counts as a sticker', () => {
    test.each(STICKERS)('%s', (_what, body) => expect(carriesSticker(body)).toBe(true));

    test.each([
        ['plain text', { type: 'TEXT', text: 'sticker' }],
        ['empty sticker fields', { type: 'TEXT', stickerAssetPath: null, stickerIsAnimated: null, metadata: null }],
        ['an image', { type: 'IMAGE', mediaType: 'image', mediaUrl: 'https://media.example/a.png' }],
        ['no body', undefined],
    ])('not %s', (_what, body) => expect(carriesSticker(body)).toBe(false));
});

describe('REST sends', () => {
    const ROUTES = [
        ['trade chat', '../routes/chatRoutes', '/send', { tradeId: 7 }],
        ['ticket', '../routes/ticketRoutes', '/k1/messages', {}],
        ['team chat', '../routes/businessOSTeamChatRoutes', '/employees/team/m1/messages', { requestId: 'r1' }],
        ['business inbox reply', '../routes/businessDirectMessageRoutes', '/send', { businessId: 'b1', userId: PEER }],
        ['customer reply to a business', '../routes/businessDirectMessageRoutes', '/my-thread', { businessId: 'b1' }],
        ['product question', '../routes/businessDirectMessageRoutes', '/product-question', { businessId: 'b1', productId: 'p1' }],
        ['trip question', '../routes/businessDirectMessageRoutes', '/trip-question', { businessId: 'b1', tripId: 't1' }],
        ['business conversation', '../routes/businessOSRoutes', '/messages/c1/send', {}],
        ['stay front desk', '../routes/stayRoutes', '/r1/front-desk', {}],
        ['trade conversation', '../routes/conversationRoutes', '/c1/messages', {}, 'TRADE'],
        ['business conversation by id', '../routes/conversationRoutes', '/c1/messages', {}, 'BUSINESS'],
    ];
    const post = async (route, path, body, convType) => {
        const prisma = fakePrisma(convType); const io = fakeIo();
        const app = express();
        app.use(express.json());
        app.set('prisma', prisma);
        app.set('socketio', io);
        app.use(require(route));
        const res = await request(app).post(path).send(body);
        return { res, prisma, io };
    };

    describe.each(ROUTES)('%s', (_name, route, path, base, convType) => {
        test.each(STICKERS)('refuses %s', async (_what, sticker) => {
            const { res, prisma, io } = await post(route, path, { ...base, text: 'hi', content: 'hi', ...sticker }, convType);
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ success: false, code: 'STICKERS_NOT_ALLOWED', message: 'Stickers cannot be sent in this chat.' });
            expect(prisma.created).toEqual([]);
            expect(io.emitted).toEqual([]);
        });
    });

    test.each(ROUTES.filter(([name]) => ['trade chat', 'ticket', 'trade conversation', 'business conversation by id'].includes(name)))(
        '%s still sends text', async (...row) => {
            const [, route, path, base, convType] = row;
            const { res, prisma } = await post(route, path, { ...base, type: 'TEXT', text: 'hi', content: 'hi', stickerAssetPath: null }, convType);
            expect(res.status).toBe(201);
            expect(prisma.created).toEqual([expect.objectContaining({ content: 'hi' })]);
        },
    );
});

describe('send_trade_message', () => {
    const send = async (body) => {
        const prisma = fakePrisma(); const io = fakeIo(); const handlers = {}; const sent = [];
        const service = new ChatSocketService(io, prisma);
        service.registerHandlers({
            id: 's', user: { id: ME }, rooms: new Set(), join: () => {},
            on: (e, fn) => { handlers[e] = fn; }, emit: (event, payload) => sent.push({ event, payload }),
        });
        await handlers.send_trade_message({ tradeId: 7, localId: 'l1', ...body });
        return { created: prisma.created, emitted: io.emitted, sent };
    };

    test.each([...STICKERS.map(([what, s]) => [what, { content: 'hi', ...s }]), ['a sticker with no text', { messageType: 'STICKER', stickerAssetPath: ASSET }]])(
        'refuses %s and names the message', async (_what, body) => {
            const r = await send(body);
            expect(r.sent).toEqual([{ event: 'message_error', payload: { reason: 'STICKERS_NOT_ALLOWED', localId: 'l1' } }]);
            expect(r.created).toEqual([]);
            expect(r.emitted).toEqual([]);
        },
    );

    test('text still goes through', async () => {
        const r = await send({ content: 'paid', messageType: 'TEXT' });
        expect(r.created).toEqual([expect.objectContaining({ content: 'paid', messageType: 'TEXT' })]);
    });
});

describe('raw WebSocket bridge message:send', () => {
    const SECRET = 'work_chat_stickers_test_secret_32_chars';
    const send = async (convType, payload) => {
        const prisma = fakePrisma(convType); const io = fakeIo(); const handlers = {}; const sent = [];
        createWsBridge({}, { prisma, JWT_SECRET: SECRET, io });
        WebSocket.Server.last.handlers.connection(
            { readyState: 1, on: (e, fn) => { handlers[e] = fn; }, send: (m) => sent.push(JSON.parse(m)), close: () => {} },
            { url: `/ws?token=${jwt.sign({ id: ME }, SECRET)}` },
        );
        await handlers.message(Buffer.from(JSON.stringify({ type: 'message:send', payload: { conversationId: 'c1', tempId: 'l1', ...payload } })));
        return { created: prisma.created, emitted: io.emitted, sent };
    };
    const refusal = { type: 'error', payload: { code: 'STICKERS_NOT_ALLOWED', message: 'Stickers cannot be sent in this chat.', tempId: 'l1' } };

    describe.each(['TRADE', 'BUSINESS'])('%s', (convType) => {
        test.each([...STICKERS.map(([what, s]) => [what, { text: 'hi', ...s }]), ['a sticker with no text', { messageType: 'STICKER' }]])('refuses %s', async (_what, payload) => {
            const r = await send(convType, payload);
            expect(r.sent).toContainEqual(refusal);
            expect(r.created).toEqual([]);
            expect(r.emitted).toEqual([]);
        });

        test('text still goes through', async () => {
            expect((await send(convType, { text: 'hi' })).created).toEqual([expect.objectContaining({ content: 'hi', messageType: 'TEXT' })]);
        });
    });

    test.each(['https://example.org/a.json', 'assets/private.png', ''])('refuses an unknown personal sticker %s', async (text) => {
        const r = await send('PERSONAL', { text, messageType: 'STICKER' });
        expect(r.sent).toContainEqual(refusal);
        expect(r.created).toEqual([]);
    });

    test('a personal chat is not refused', async () => {
        const r = await send('PERSONAL', { text: ASSET, messageType: 'STICKER' });
        expect(r.sent).not.toContainEqual(refusal);
        expect(r.created).toEqual([expect.objectContaining({ messageType: 'STICKER' })]);
    });
});

describe('forwarding', () => {
    const forward = async ({ convType, toContext = 'trade', source = {}, user = ME }) => {
        const prisma = fakePrisma(convType); const io = fakeIo();
        prisma.directMessage.findUnique = async () => ({
            id: 'src', friendshipId: 'f1', senderId: user, receiverId: PEER, content: '', messageType: 'STICKER', stickerAssetPath: ASSET, stickerIsAnimated: false, ...source,
        });
        prisma.friendship = { findFirst: async () => ({ id: 'f2', requesterId: ME, addresseeId: PEER }), update: async () => ({}) };
        prisma.groupMember = { findFirst: async () => ({ id: 'gm' }) };
        prisma.groupChat = { update: async () => ({}), findUnique: async () => ({ disappearAfterSeconds: null }) };
        const out = {};
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
        await forwardMessage({
            app: { get: (k) => ({ prisma, socketio: io }[k]) }, user: { id: user, username: 'ama' },
            body: { messageId: 'src', fromContext: 'friend', toContext, toConversationId: 'dst' },
        }, res);
        return { ...out, created: prisma.created, emitted: io.emitted };
    };

    test.each(['TRADE', 'BUSINESS', 'PERSONAL'])('a sticker is not forwarded into a %s conversation', async (convType) => {
        const r = await forward({ convType });
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('STICKERS_NOT_ALLOWED');
        expect(r.created).toEqual([]);
        expect(r.emitted).toEqual([]);
    });

    test('someone outside the target is told that, not the sticker rule', async () => {
        const r = await forward({ convType: 'BUSINESS', user: 99 });
        expect(r.status).toBe(403);
        expect(r.body.code).toBeUndefined();
    });

    test('text still forwards into a trade chat', async () => {
        const r = await forward({ convType: 'TRADE', source: { messageType: 'TEXT', content: 'hi', stickerAssetPath: null, stickerIsAnimated: null } });
        expect(r.body.success).toBe(true);
        expect(r.created).toEqual([expect.objectContaining({ content: 'hi', messageType: 'TEXT' })]);
    });

    test.each(['friend', 'group'])('a sticker still forwards into a %s chat with its picture', async (toContext) => {
        const r = await forward({ toContext });
        expect(r.body.success).toBe(true);
        expect(r.created).toEqual([expect.objectContaining({ stickerAssetPath: ASSET, stickerIsAnimated: false })]);
    });
});
