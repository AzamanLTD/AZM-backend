// =============================================================================
// The raw WebSocket bridge (/ws) acts only inside conversations the sender is
// part of.
//
// message:send already checked that the sender is a participant. message:read
// and typing:start / typing:stop did not: anyone could mark any
// conversation's messages read (and send read receipts to their senders, for
// message ids from any conversation), and show "typing" in any conversation.
// Now both need the sender to be a participant, read marks only messages
// others sent in that conversation, and receipts go only for messages in it.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('ws', () => {
    class Server {
        constructor() { this.handlers = {}; Server.last = this; }
        on(event, fn) { this.handlers[event] = fn; }
    }
    return { Server, OPEN: 1 };
});

const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { createWsBridge } = require('../src/sockets/wsBridge');

const SECRET = 'ws_bridge_test_secret_32_characters__';
const ALICE = 11;
const BOB = 12;
const MALLORY = 99;

function fakeWs() {
    const handlers = {};
    const sent = [];
    return {
        readyState: 1, sent, handlers,
        on: (event, fn) => { handlers[event] = fn; },
        send: (m) => sent.push(JSON.parse(m)),
        close: jest.fn(),
    };
}

function bridge() {
    const conv = { id: 'conv-1', type: 'PERSONAL', participants: [{ id: ALICE }, { id: BOB }] };
    const prisma = {
        conversation: { findUnique: jest.fn(async ({ where }) => (where.id === conv.id ? conv : null)) },
        message: {
            updateMany: jest.fn(async () => ({ count: 1 })),
            findMany: jest.fn(async () => [{ id: 'm1', senderId: BOB }]),
        },
        user: { update: jest.fn(() => Promise.resolve()) },
    };
    const emitted = [];
    const io = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }), sockets: { emit: () => {} } };
    createWsBridge({}, { prisma, JWT_SECRET: SECRET, io });
    const server = WebSocket.Server.last;
    const connect = (userId) => {
        const ws = fakeWs();
        const token = jwt.sign({ id: userId }, SECRET);
        server.handlers.connection(ws, { url: `/ws?token=${token}` });
        const send = (type, payload) => ws.handlers.message(Buffer.from(JSON.stringify({ type, payload })));
        return { ws, send };
    };
    return { prisma, emitted, connect };
}

describe('message:read', () => {
    test('someone outside the conversation marks nothing read and sends no receipt', async () => {
        const b = bridge();
        const bob = b.connect(BOB);
        const mallory = b.connect(MALLORY);
        await mallory.send('message:read', { conversationId: 'conv-1', messageIds: ['m1'] });
        expect(b.prisma.message.updateMany).not.toHaveBeenCalled();
        expect(b.emitted).toEqual([]);
        expect(bob.ws.sent.filter((m) => m.type === 'message:read')).toEqual([]);
    });

    test('a participant marks only messages others sent in that conversation, and receipts stay in it', async () => {
        const b = bridge();
        const bob = b.connect(BOB);
        const alice = b.connect(ALICE);
        await alice.send('message:read', { conversationId: 'conv-1', messageIds: ['m1'] });
        expect(b.prisma.message.updateMany).toHaveBeenCalledWith({
            where: { id: { in: ['m1'] }, conversationId: 'conv-1', senderId: { not: ALICE } },
            data: { status: 'read' },
        });
        expect(b.prisma.message.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['m1'] }, conversationId: 'conv-1' } }));
        expect(bob.ws.sent).toContainEqual(expect.objectContaining({ type: 'message:read', payload: expect.objectContaining({ id: 'm1' }) }));
    });
});

describe('typing', () => {
    test.each(['typing:start', 'typing:stop'])('%s from someone outside the conversation reaches nobody', async (type) => {
        const b = bridge();
        const bob = b.connect(BOB);
        const mallory = b.connect(MALLORY);
        await mallory.send(type, { conversationId: 'conv-1' });
        expect(bob.ws.sent.filter((m) => m.type.startsWith('typing'))).toEqual([]);
        expect(b.emitted).toEqual([]);
    });

    test('a participant\'s typing reaches the other participant', async () => {
        const b = bridge();
        const bob = b.connect(BOB);
        const alice = b.connect(ALICE);
        await alice.send('typing:start', { conversationId: 'conv-1' });
        expect(bob.ws.sent).toContainEqual(expect.objectContaining({ type: 'typing:start', payload: expect.objectContaining({ conversationId: 'conv-1', isTyping: true }) }));
    });
});
