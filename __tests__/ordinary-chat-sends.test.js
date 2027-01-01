// =============================================================================
// Ordinary direct and group sends cannot create an event card.
//
// The app draws transfer, bill, ticket, Susu and system cards from a message's
// type and metadata. Every ordinary send path took both from the client, so a
// person could post "transfer completed" for a transfer that never happened.
// The paths now accept only what a person writes or attaches, and never store
// client metadata (services/ordinaryChatMessage.js).
//
// Also: a group message sent over REST went out as `group:message`, which no
// app listens for. It goes out as `new_group_message`, and keeps its reply and
// sticker fields.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('ws', () => {
    class Server {
        constructor() { this.handlers = {}; Server.last = this; }
        on(event, fn) { this.handlers[event] = fn; }
    }
    return { Server, OPEN: 1 };
});

const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const dms = require('../controllers/directMessageController');
const messageActs = require('../services/chat/messageActs');
const groups = require('../controllers/groupChatController');
const { GroupChatService } = require('../services/groupChatService');
const FriendSocketService = require('../services/friendSocketService');
const GroupChatSocketService = require('../services/groupChatSocketService');
const { createWsBridge } = require('../src/sockets/wsBridge');
const { attachFinancialCorrelation } = require('../src/sockets/financialCorrelation');

const ME = 11;
const FRIEND = 12;
const SENDER = { id: ME, username: 'ama', profilePictureUrl: null };

function fakeIo() {
    const emitted = [];
    const target = (room, except = null) => ({
        except: (r) => target(room, r),
        emit: (event, payload) => emitted.push({ room, except, event, payload }),
    });
    return { emitted, to: (room) => target(room), in: () => ({ allSockets: async () => new Set(['online']) }) };
}

function fakePrisma(encryptionRequired = false, encryptionConsent = null) {
    const created = [];
    const create = jest.fn(async ({ data }) => {
        created.push(data);
        return { id: 'server-id', createdAt: new Date(), metadata: null, ...data, sender: SENDER };
    });
    return {
        created,
        directMessage: { create, findFirst: async () => null, findMany: async () => [{ id: 'm0', content: 'Lunch?' }] },
        groupMessage: { create, findFirst: async () => null, findMany: async () => [{ id: 'm0', content: 'Lunch?' }] },
        friendship: {
            findUnique: async ({ select }) => ({
                requesterId: ME, addresseeId: FRIEND, status: 'ACCEPTED', encryptionRequired, requester: {}, addressee: {},
                encryptionConsent: select?.encryptionConsent?.select?.requesterApproved ? encryptionConsent : null,
            }),
            update: async () => ({}),
        },
        groupMember: { findUnique: async () => ({ removedAt: null }), findFirst: async () => ({ id: 'gm' }), findMany: async () => [] },
        groupChat: { findUnique: async () => ({ disappearAfterSeconds: null }), update: async () => ({}) },
    };
}

function response() {
    const out = {};
    return { out, status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
}

// Each path takes one common message and reports what was stored, what was
// emitted and whether the sender was told it was refused.
async function directRest(body, encrypted = false, consent = null) {
    const prisma = fakePrisma(encrypted, consent); const io = fakeIo(); const res = response();
    const { type, ...rest } = body;
    await dms.sendMessage({
        app: { get: (k) => ({ prisma, socketio: io }[k]) }, params: { friendshipId: 'f1' }, user: { id: ME },
        body: { messageType: type, ...rest },
    }, res);
    return { created: prisma.created, emitted: io.emitted, refusal: res.out.status === 400 ? res.out.body.code : null, res: res.out };
}

async function groupRest(body) {
    const prisma = fakePrisma(); const io = fakeIo(); const res = response();
    const { mediaUrl, mediaType, linkPreview, ...rest } = body;
    const svc = new GroupChatService(prisma, io, null);
    await groups.sendMessage({
        app: { get: () => svc }, params: { id: 'g1' }, user: { id: ME },
        body: { ...rest, ...(mediaUrl ? { media: { url: mediaUrl, type: mediaType, linkPreview } } : {}) },
    }, res);
    return { created: prisma.created, emitted: io.emitted, refusal: res.out.status === 400 ? res.out.body.code : null, res: res.out };
}

const socketPath = (Service, event, shape) => async (body, encrypted = false, consent = null) => {
    const prisma = fakePrisma(encrypted, consent); const io = fakeIo(); const handlers = {}; const sent = [];
    new Service(io, prisma).registerHandlers({
        id: 's', user: { id: ME }, rooms: new Set(),
        on: (e, fn) => { handlers[e] = fn; }, emit: (e, payload) => sent.push({ event: e, payload }),
    });
    await handlers[event](body && shape(body));
    const error = sent.find((s) => s.event.endsWith('_error'));
    return { created: prisma.created, emitted: io.emitted, sent, refusal: error ? error.payload.reason : null };
};
const friendV1 = socketPath(FriendSocketService, 'send_friend_message', ({ type, ...b }) => ({ friendshipId: 'f1', tempId: 'l1', messageType: type, ...b }));
// The shipped app names the type `messageType` on this event.
const friendV2 = socketPath(FriendSocketService, 'send_friend_message_v2', ({ type, ...b }) => ({ friendshipId: 'f1', localId: 'l1', messageType: type, ...b }));
const friendV2Older = socketPath(FriendSocketService, 'send_friend_message_v2', (b) => ({ friendshipId: 'f1', localId: 'l1', ...b }));
const groupSocket = socketPath(GroupChatSocketService, 'send_group_message', (b) => ({ groupId: 'g1', localId: 'l1', ...b }));

test.each([['original', friendV1], ['current', friendV2], ['legacy type', friendV2Older]])(
    '%s socket cannot send ordinary text or a quote after both friends have opted in', async (_name, send) => {
        const result = await send({ type: 'TEXT', content: 'private', replyToId: 'before', replyToText: 'old' }, true);
        expect(result.refusal).toBe('E2EE_REQUIRED');
        expect(result.created).toHaveLength(0);
        expect(result.emitted).toHaveLength(0);
    },
);

describe('the sender has confirmed a private phone but the other person has not', () => {
    test.each([['REST', directRest], ['original socket', friendV1], ['current socket', friendV2], ['older type', friendV2Older]])(
        '%s pauses only the approving sender', async (_name, send) => {
            const text = { type: 'TEXT', content: 'hello' };
            const pending = await send(text, false, { requesterApproved: true, addresseeApproved: false });
            expect(pending.res?.body?.code ?? pending.refusal).toBe('E2EE_REQUIRED');
            expect(pending.created).toHaveLength(0);
            expect(pending.emitted).toHaveLength(0);
            const other = await send(text, false, { requesterApproved: false, addresseeApproved: true });
            expect(other.created).toHaveLength(1);
            expect(other.created[0].content).toBe('hello');
        },
    );

    test('edits and delayed previews respect the original sender pending approval', async () => {
        const prisma = fakePrisma();
        const io = fakeIo();
        const preview = jest.fn();
        prisma.directMessage.update = jest.fn();
        prisma.directMessage.findUnique = jest.fn(async ({ select, include }) => {
            const mode = (select ?? include).friendship.select;
            return {
                id: 'm1', senderId: ME, receiverId: FRIEND, messageType: 'TEXT', createdAt: new Date(),
                content: 'https://example.com/', friendshipId: 'f1',
                friendship: {
                    requesterId: FRIEND, addresseeId: ME, encryptionRequired: false,
                    encryptionConsent: { addresseeApproved: mode.encryptionConsent.select.addresseeApproved },
                },
            };
        });
        const req = {
            app: { get: key => ({ prisma, socketio: io, linkPreviewService: { fetch: preview } }[key]) },
            prisma, user: { id: ME }, params: { id: 'm1', messageId: 'm1' },
            body: { newContent: 'a correction', linkPreview: { url: 'https://example.com/' } },
        };
        for (const run of [dms.editMessage, dms.updateLinkPreview]) {
            const res = response();
            await run(req, res);
            expect([res.out.status, res.out.body.code]).toEqual([409, 'E2EE_REQUIRED']);
        }
        const edit = await messageActs.edit({ prisma, io }, ME, { context: 'friend', messageId: 'm1', newContent: 'a correction' });
        expect(edit).toMatchObject({ ok: false, reason: 'E2EE_REQUIRED' });
        expect(prisma.directMessage.update).not.toHaveBeenCalled();
        expect(preview).not.toHaveBeenCalled();
        expect(io.emitted).toHaveLength(0);
    });
});

const PATHS = [
    ['direct REST', directRest], ['group REST', groupRest],
    ['send_friend_message', friendV1], ['send_friend_message_v2', friendV2],
    ['send_friend_message_v2 (type)', friendV2Older], ['send_group_message', groupSocket],
];
const RICH_PATHS = PATHS.filter(([name]) => name !== 'send_friend_message');
const CARD_TYPES = [
    'TRANSFER_SENT', 'TRANSFER_REQUEST', 'TRANSFER_COMPLETED', 'TRANSFER_DECLINED', 'PAYMENT_TRANSFER',
    'BILL_PAY_REQUEST', 'FINANCE_MOMENT', 'TICKET_LINK', 'SUSU_EVENT', 'SYSTEM', 'SYSTEM_URGENCY',
    'ADMIN_INTERVENTION', 'transfer_completed', ' SYSTEM ', 'SOME_FUTURE_CARD', { toString: () => 'SYSTEM' },
];
const FORGED = { transferId: 't1', payRequestId: 'p1', ticketId: 'k1', financeMoment: 'receipt', amount: 500, status: 'COMPLETED' };

describe.each(PATHS)('%s', (_name, send) => {
    test.each(CARD_TYPES)('refuses the card type %p and stores nothing', async (type) => {
        const r = await send({ type, content: 'You received GH₵500', metadata: FORGED });
        expect(r.refusal).toBe('MESSAGE_TYPE_NOT_ALLOWED');
        expect(r.created).toEqual([]);
        expect(r.emitted).toEqual([]);
    });

    test('an ordinary text is delivered without the client metadata', async () => {
        const r = await send({ type: 'TEXT', content: 'hello', metadata: FORGED });
        expect(r.refusal).toBeNull();
        expect(r.created).toHaveLength(1);
        expect(r.created[0]).not.toHaveProperty('metadata');
        expect(r.emitted.length).toBeGreaterThan(0);
        for (const e of r.emitted) expect(e.payload.metadata ?? null).toBeNull();
    });

    test.each([[undefined, 'TEXT'], ['', 'TEXT'], ['text', 'TEXT']])('an older client sending type %p is stored as %s', async (type, stored) => {
        const r = await send({ type, content: 'hello' });
        expect(r.created[0].messageType || r.created[0].type).toBe(stored);
    });
});

describe.each(RICH_PATHS)('%s keeps what people attach', (_name, send) => {
    test.each(['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT'])('%s', async (type) => {
        const r = await send({ type, content: '', mediaUrl: '/uploads/chat/file', mediaType: type });
        expect(r.created[0].messageType || r.created[0].type).toBe(type);
        expect(r.created[0]).toEqual(expect.objectContaining({ mediaUrl: '/uploads/chat/file', mediaType: type }));
        expect(r.emitted[0].payload.mediaUrl).toBe('/uploads/chat/file');
    });

    test('a shared marketplace link keeps its address and preview', async () => {
        const link = 'https://azaman.tech/business/BIZ-1?product=p1';
        // The app's own card is kept for our own pages, with only the fields a
        // card has; for any other link the server makes it (link-cards.test.js).
        const linkPreview = { url: link, title: 'Kente bag', description: 'GHS 120.00', image: null, favicon: null, siteName: 'Azaman', status: 'OK' };
        const r = await send({ type: 'LINK', content: link, mediaUrl: link, mediaType: 'LINK', linkPreview });
        expect(r.created[0].messageType || r.created[0].type).toBe('LINK');
        expect(r.created[0]).toEqual(expect.objectContaining({ content: link, mediaUrl: link, linkPreview }));
        expect(r.emitted[0].payload.linkPreview).toEqual(linkPreview);
    });

    test('a reply keeps its quote', async () => {
        const reply = { replyToId: 'm0', replyToText: 'Lunch?', replyToSenderName: 'kofi' };
        const r = await send({ type: 'TEXT', content: 'yes', ...reply });
        expect(r.created[0]).toEqual(expect.objectContaining(reply));
        expect(r.emitted[0].payload).toEqual(expect.objectContaining(reply));
    });

    test.each(['BoysClub-01','BoysClub-30','ResistanceDog-01','ResistanceDog-27'])('keeps the animated pack identifier %s',async id=>{
        const sticker = {stickerAssetPath:'assets/stickers/packs/'+id+'.tgs',stickerIsAnimated:true};
        const r=await send({type:'STICKER',...sticker});
        expect(r.created[0]).toEqual(expect.objectContaining(sticker));
        expect(r.emitted[0].payload).toEqual(expect.objectContaining(sticker));
    });
    test('a sticker keeps its asset', async () => {
        const sticker = { stickerAssetPath: 'assets/stickers/wave.png', stickerIsAnimated: true };
        const r = await send({ type: 'STICKER', ...sticker });
        expect(r.created[0].messageType || r.created[0].type).toBe('STICKER');
        expect(r.created[0]).toEqual(expect.objectContaining(sticker));
        expect(r.emitted[0].payload).toEqual(expect.objectContaining(sticker));
    });

    test.each([
        ['an image with no file', { type: 'IMAGE', content: 'x' }],
        ['a missing pack entry', {type:'STICKER',stickerAssetPath:'assets/stickers/packs/ResistanceDog-28.tgs'}],
        ['an external sticker', { type: 'STICKER', stickerAssetPath: 'https://example.org/remote.json' }],
        ['an unrelated asset', { type: 'STICKER', stickerAssetPath: 'assets/other.png' }],
        ['a sticker with an external file', { type: 'STICKER', stickerAssetPath: 'assets/stickers/static/wave.png', mediaUrl: 'https://example.org/art' }],
        ['a sticker with no asset', { type: 'STICKER', content: 'x' }],
        ['an empty text', { type: 'TEXT', content: '  ' }],
        ['only metadata', { type: 'TEXT', metadata: FORGED }],
        ['content that is not text', { type: 'TEXT', content: { a: 1 } }],
    ])('refuses %s', async (_what, body) => {
        const r = await send(body);
        expect(r.created).toEqual([]);
        // Direct REST reports some of these with its original message and no code.
        expect(r.refusal === undefined || r.refusal === 'INVALID_MESSAGE').toBe(true);
    });
});

describe('the sender is told', () => {
    test('the refused socket message is named, so the app can mark that bubble failed', async () => {
        for (const send of [friendV2, groupSocket]) {
            const r = await send({ type: 'SYSTEM', content: 'x' });
            expect(r.sent).toEqual([{ event: 'message_error', payload: { reason: 'MESSAGE_TYPE_NOT_ALLOWED', localId: 'l1' } }]);
        }
        const v1 = await friendV1({ type: 'SYSTEM', content: 'x' });
        expect(v1.sent[0]).toEqual({ event: 'friend_message_error', payload: { reason: 'MESSAGE_TYPE_NOT_ALLOWED', tempId: 'l1' } });
    });

    test('an event with no payload is ignored rather than thrown', async () => {
        for (const send of [friendV1, friendV2, groupSocket]) {
            const r = await send(null);
            expect(r.created).toEqual([]);
        }
    });

    test('send_friend_message: an older client sends a picture as its address in content', async () => {
        const r = await friendV1({ type: 'IMAGE', content: 'https://cdn.example/a.jpg' });
        expect(r.created[0]).toEqual(expect.objectContaining({ messageType: 'IMAGE', content: 'https://cdn.example/a.jpg' }));
    });
});

describe('group REST live delivery', () => {
    test('goes out once, as new_group_message, to everyone but the sender', async () => {
        const r = await groupRest({ type: 'TEXT', content: 'hello' });
        expect(r.res.status).toBe(201);
        expect(r.emitted).toHaveLength(1);
        expect(r.emitted[0]).toEqual(expect.objectContaining({ room: 'group_g1', except: `user_${ME}`, event: 'new_group_message' }));
        // The fields the app's ChatMessage.fromJson reads.
        expect(r.emitted[0].payload).toEqual(expect.objectContaining({ id: 'server-id', groupId: 'g1', type: 'TEXT', content: 'hello', senderId: ME, sender: SENDER }));
    });

    test('the real Socket.IO server accepts the room and the exclusion', async () => {
        const { Server } = require('socket.io');
        const io = new Server();
        attachFinancialCorrelation(io);
        const broadcast = jest.spyOn(io.of('/').adapter, 'broadcast').mockImplementation(() => {});
        await new GroupChatService(fakePrisma(), io, null).sendMessage({ groupId: 'g1', senderId: ME, content: 'hello' });
        expect(broadcast).toHaveBeenCalledTimes(1);
        const [packet, opts] = broadcast.mock.calls[0];
        expect(packet.data[0]).toBe('new_group_message');
        expect([...opts.rooms]).toEqual(['group_g1']);
        expect([...opts.except]).toEqual([`user_${ME}`]);
    });

    test('the server still writes and announces its own system card, with metadata', async () => {
        const prisma = fakePrisma(); const io = fakeIo();
        await new GroupChatService(prisma, io, null)._systemMessage('g1', 'Member added', { kind: 'MEMBER_ADDED' });
        expect(prisma.created[0]).toEqual({ groupId: 'g1', senderId: null, type: 'SYSTEM', content: 'Member added', metadata: { kind: 'MEMBER_ADDED' } });
        expect(io.emitted[0]).toEqual(expect.objectContaining({ room: 'group_g1', except: null, event: 'new_group_message' }));
    });
});

describe('raw WebSocket bridge message:send', () => {
    const SECRET = 'ordinary_sends_test_secret_32_chars__';
    async function send(convType, payload) {
        const created = [];
        const prisma = {
            conversation: { findUnique: async () => ({ id: 'c1', type: convType, participants: [{ id: ME }, { id: FRIEND }] }) },
            message: { findFirst: async () => null, create: async ({ data }) => { created.push(data); return { id: 'm1', createdAt: new Date(), ...data, sender: SENDER }; } },
            user: { update: () => Promise.resolve() },
        };
        const io = { ...fakeIo(), sockets: { emit: () => {} } };
        createWsBridge({}, { prisma, JWT_SECRET: SECRET, io });
        const handlers = {}; const sent = [];
        WebSocket.Server.last.handlers.connection(
            { readyState: 1, on: (e, fn) => { handlers[e] = fn; }, send: (m) => sent.push(JSON.parse(m)), close: () => {} },
            { url: `/ws?token=${jwt.sign({ id: ME }, SECRET)}` },
        );
        await handlers.message(Buffer.from(JSON.stringify({ type: 'message:send', payload: { conversationId: 'c1', tempId: 'l1', ...payload } })));
        return { created, sent, emitted: io.emitted };
    }

    test.each(['PAYMENT_TRANSFER', 'MONEY_REQUEST', 'ESCROW_TICKET', 'ADMIN_INTERVENTION', 'TICKET_LINK'])('refuses %s in a personal chat', async (messageType) => {
        const r = await send('PERSONAL', { text: 'x', messageType });
        expect(r.created).toEqual([]);
        expect(r.emitted).toEqual([]);
        expect(r.sent).toContainEqual({ type: 'error', payload: expect.objectContaining({ code: 'MESSAGE_TYPE_NOT_ALLOWED', tempId: 'l1' }) });
    });

    test('ordinary text still goes through, and trade chats keep their payment proof', async () => {
        expect((await send('PERSONAL', { text: 'hi' })).created[0].messageType).toBe('TEXT');
        expect((await send('TRADE', { text: 'proof', messageType: 'IMAGE_PROOF' })).created[0].messageType).toBe('IMAGE_PROOF');
    });
});
