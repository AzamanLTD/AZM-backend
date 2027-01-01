// =============================================================================
// The raw WebSocket bridge (/ws) shares one HTTP server with Socket.IO.
//
// Two faults are covered, over real loopback sockets and an in-memory account
// table:
// - The bridge answered 400 to every upgrade that was not its own, so
//   Socket.IO's WebSocket transport failed.
// - The bridge checked only the token's signature. A banned or deleted account,
//   or one whose token had been superseded, still got a live connection.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const http = require('http');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { Server } = require('socket.io');
const { createSocketAuthMiddleware } = require('../src/sockets/socketAuth');
const { createWsBridge, MESSAGE_LIMIT } = require('../src/sockets/wsBridge');

const SECRET = 'ws_bridge_test_secret_32_characters__';
const ACTIVE = 1;
const BANNED = 2;
const DELETED = 3;
const ROTATED = 4;
const MISSING = 5;
const PENDING = 6;

let server, io, bridge, prisma, port, clients;

beforeEach(async () => {
    clients = [];
    const users = {
        [ACTIVE]: { tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false },
        [BANNED]: { tokenVersion: 0, banStatus: 'BANNED', isDeleted: false },
        [DELETED]: { tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: true },
        [PENDING]: { tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, onboardingStep: -1 },
        [ROTATED]: { tokenVersion: 3, banStatus: 'ACTIVE', isDeleted: false },
    };
    prisma = {
        user: {
            findUnique: jest.fn(async ({ where }) => users[where.id] || null),
            update: jest.fn(async () => ({})),
        },
        conversation: { findUnique: jest.fn(async () => null) },
    };
    // Same order as server.js: Socket.IO first, then the bridge.
    server = http.createServer();
    io = new Server(server);
    io.use(createSocketAuthMiddleware(SECRET, prisma));
    bridge = createWsBridge(server, { prisma, JWT_SECRET: SECRET, io });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
});

afterEach(async () => {
    for (const c of clients) c.terminate();
    for (const c of bridge.wss.clients) c.terminate();
    await new Promise((resolve) => io.close(resolve));
});

const sign = (id, claims = {}) => jwt.sign({ id, ...claims }, SECRET);

function open(path) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    clients.push(ws);
    ws.frames = [];
    ws.waiting = [];
    ws.on('message', (raw) => {
        ws.frames.push(raw.toString());
        ws.waiting.forEach((check) => check());
    });
    ws.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    ws.failed = new Promise((resolve) => ws.on('error', resolve));
    return ws;
}

// Resolves with the first frame that matches; rejects if the socket ends first.
function frame(ws, match) {
    return new Promise((resolve, reject) => {
        const check = () => {
            const found = ws.frames.find(match);
            if (found) resolve(found);
        };
        ws.waiting.push(check);
        ws.failed.then(reject);
        ws.closed.then((c) => reject(new Error(`closed ${c.code} ${c.reason}`)));
        check();
    });
}

const bridgeClient = (token) => open(token === undefined ? '/ws' : `/ws?token=${token}`);
const online = (ws) => frame(ws, (f) => f.includes('presence:online'));

// Speaks the Engine.IO v4 protocol directly over the WebSocket transport.
async function socketIo(token) {
    const ws = open('/socket.io/?EIO=4&transport=websocket');
    await frame(ws, (f) => f.startsWith('0{'));
    ws.send(`40${JSON.stringify({ token })}`);
    return { ws, reply: await frame(ws, (f) => f.startsWith('40') || f.startsWith('44')) };
}

function expectNoAccess() {
    expect(bridge.wsClients.size).toBe(0);
    expect(prisma.user.update).not.toHaveBeenCalled();
}

describe('one server, two protocols', () => {
    test('Socket.IO connects over WebSocket while the bridge is attached', async () => {
        const { reply } = await socketIo(sign(ACTIVE));
        expect(reply).toMatch(/^40\{"sid"/);
        expect(bridge.wsClients.size).toBe(0);
    });

    test('both paths stay connected and usable side by side', async () => {
        const raw = bridgeClient(sign(ACTIVE));
        await online(raw);
        const { ws: sio, reply } = await socketIo(sign(ACTIVE));
        expect(reply).toMatch(/^40\{"sid"/);

        // Longer than the second Socket.IO allows an unanswered foreign upgrade.
        await new Promise((resolve) => setTimeout(resolve, 1200));

        bridge.sendToUser(ACTIVE, 'probe', { ok: true });
        await frame(raw, (f) => f.includes('"probe"'));
        io.emit('probe', { ok: true });
        await frame(sio, (f) => f.startsWith('42["probe"'));
    });

    test('an upgrade to a path nobody owns does not open', async () => {
        const ws = open('/ws-other');
        expect((await ws.failed).message).toMatch(/hang up|ECONNRESET/);
        expectNoAccess();
    });
});

describe('/ws sign-in', () => {
    test('an active account with a current token gets in', async () => {
        const ws = bridgeClient(sign(ROTATED, { tokenVersion: 3 }));
        await online(ws);
        expect(bridge.wsClients.get(String(ROTATED)).size).toBe(1);
    });

    test.each([
        ['an unfinished registration', () => sign(PENDING), 'Finish account setup before connecting'],
        ['a banned account', () => sign(BANNED), 'Account is banned'],
        ['a deleted account', () => sign(DELETED), 'User no longer exists'],
        ['an account that does not exist', () => sign(MISSING), 'User no longer exists'],
        ['an older token version', () => sign(ROTATED, { tokenVersion: 2 }), 'Token superseded. Please refresh'],
        ['a token without a version after a rotation', () => sign(ROTATED), 'Token superseded. Please refresh'],
        ['an expired token', () => sign(ACTIVE, { exp: 1 }), 'Token expired'],
        ['a token signed with another secret', () => jwt.sign({ id: ACTIVE }, 'other'), 'Invalid token'],
        ['a token without a user', () => jwt.sign({}, SECRET), 'Invalid token structure'],
        ['no token', () => undefined, 'Authentication required'],
    ])('%s is refused', async (_name, token, reason) => {
        const ws = bridgeClient(token());
        expect(await ws.closed).toEqual({ code: 4001, reason });
        expect(ws.frames.some((f) => f.includes('presence:online'))).toBe(false);
        expectNoAccess();
    });

    test('a failed account lookup refuses the connection and asks to try later', async () => {
        prisma.user.findUnique.mockRejectedValue(new Error('database down'));
        const ws = bridgeClient(sign(ACTIVE));
        expect(await ws.closed).toEqual({ code: 1013, reason: 'Authentication unavailable' });
        expectNoAccess();
    });
});

describe('/ws sign-in by the first message', () => {
    const opened = (ws) => new Promise((resolve) => ws.on('open', resolve));
    const say = (ws, type, payload) => ws.send(JSON.stringify({ type, payload }));

    test('the token stays out of the address, and what was sent with it is handled', async () => {
        const ws = bridgeClient();
        await opened(ws);
        say(ws, 'authenticate', { token: sign(ACTIVE) });
        say(ws, 'message:send', { conversationId: 'c1', text: 'hi', tempId: 't1' });
        await online(ws);
        await frame(ws, (f) => f.includes('Conversation not found'));
        expect(bridge.wsClients.get(String(ACTIVE)).size).toBe(1);
    });

    test.each([
        ['a banned account', 'authenticate', () => ({ token: sign(BANNED) })],
        ['a first message that is not a sign-in', 'message:send', () => ({ conversationId: 'c1', text: 'hi' })],
        ['a sign-in without a token', 'authenticate', () => ({})],
    ])('%s is refused', async (_name, type, payload) => {
        const ws = bridgeClient();
        await opened(ws);
        say(ws, type, payload());
        expect((await ws.closed).code).toBe(4001);
        expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
        expectNoAccess();
    });
});

describe('/ws message limit', () => {
    test('past the limit messages are dropped with one word about it, and a flood ends the connection', async () => {
        const ws = bridgeClient(sign(ACTIVE));
        await online(ws);
        const read = JSON.stringify({ type: 'typing:start', payload: { conversationId: 'c1' } });
        for (let i = 0; i <= MESSAGE_LIMIT.close; i += 1) ws.send(read);
        expect(await ws.closed).toEqual({ code: 1008, reason: 'Too many messages' });
        expect(prisma.conversation.findUnique).toHaveBeenCalledTimes(MESSAGE_LIMIT.max);
        expect(ws.frames.filter((f) => f.includes('TOO_FAST'))).toHaveLength(1);
    });

    test('a second connection does not give the same person a second allowance', async () => {
        const [one, two] = [bridgeClient(sign(ACTIVE)), bridgeClient(sign(ACTIVE))];
        await Promise.all([online(one), online(two)]);
        const read = JSON.stringify({ type: 'typing:start', payload: { conversationId: 'c1' } });
        for (let i = 0; i < MESSAGE_LIMIT.max; i += 1) one.send(read);
        await new Promise((resolve) => setTimeout(resolve, 300));
        two.send(read);
        await frame(two, (f) => f.includes('TOO_FAST'));
    });
});

describe('while the account lookup is running', () => {
    // Holds the lookup until the returned function is called.
    function holdLookup() {
        let release;
        prisma.user.findUnique.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
        return (user) => release(user);
    }
    const early = JSON.stringify({ type: 'message:send', payload: { conversationId: 'c1', text: 'hi', tempId: 't1' } });
    const opened = (ws) => new Promise((resolve) => ws.on('open', resolve));

    test('the client has no access, and an early message is handled once admitted, even after a slow lookup', async () => {
        const release = holdLookup();
        const ws = bridgeClient(sign(ACTIVE));
        await opened(ws);
        ws.send(early);
        await new Promise((resolve) => setTimeout(resolve, 1200));
        expectNoAccess();
        expect(prisma.conversation.findUnique).not.toHaveBeenCalled();

        release({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false });
        await online(ws);
        await frame(ws, (f) => f.includes('Conversation not found'));
    });

    test('an early message from a refused client is never handled', async () => {
        const release = holdLookup();
        const ws = bridgeClient(sign(BANNED));
        await opened(ws);
        ws.send(early);
        release({ tokenVersion: 0, banStatus: 'BANNED', isDeleted: false });
        expect((await ws.closed).code).toBe(4001);
        expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
        expectNoAccess();
    });

    test('a client that leaves early is not left registered', async () => {
        const release = holdLookup();
        const ws = bridgeClient(sign(ACTIVE));
        await opened(ws);
        ws.terminate();
        await ws.closed;
        release({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false });
        for (let i = 0; i < 100 && (bridge.wss.clients.size || bridge.wsClients.size); i++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(bridge.wss.clients.size).toBe(0);
        expect(bridge.wsClients.size).toBe(0);
    });
});
