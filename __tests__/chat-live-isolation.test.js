// =============================================================================
// Who may hold a live chat connection, checked on the real server.js wiring.
//
//  a. The socket sign-in check refuses banned, deleted and unknown accounts and
//     superseded tokens. It used to look for the database on io.app, which
//     nothing sets, so every one of those checks was skipped once the server
//     was running.
//  b. A removed group member's open socket leaves the live room. It used to
//     stay there and receive every later post.
//
// server.js runs whole, over a real Socket.IO connection on loopback. Only the
// database client is replaced, so no database is needed. Installers cannot run:
// server.js skips them under NODE_ENV=test, and the release step is replaced by
// one that throws.
// =============================================================================

process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.SENTRY_DSN = '';

const mockUsers = new Map();
const mockMembers = [];
let mockUserLookupFails = false;
let mockHoldMemberRead = null;

jest.mock('../src/config/logger', () => {
    const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), fatal: jest.fn(), trace: jest.fn() };
    quiet.child = () => quiet;
    return quiet;
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../infra/autoRelease', () => ({
    autoRelease: () => { throw new Error('The release step must not run in a test'); },
}));
jest.mock('@prisma/client', () => {
    const actual = jest.requireActual('@prisma/client');
    const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
    // The read is taken first and handed back late when a test holds it, as a
    // slow query would be.
    const readMember = async (where) => {
        const row = mockMembers.find((m) => matches(m, where));
        const seen = row ? { ...row } : null;
        if (mockHoldMemberRead) await mockHoldMemberRead();
        return seen;
    };
    const models = {
        user: {
            findUnique: async ({ where }) => {
                if (mockUserLookupFails && typeof where.id === 'number') throw new Error('database is down');
                return mockUsers.get(where.id) || null;
            },
        },
        groupMember: {
            findUnique: async ({ where }) => readMember(where.groupId_userId || where),
            findFirst: async ({ where }) => readMember(where),
            findMany: async ({ where }) => mockMembers.filter((m) => matches(m, where)),
            update: async ({ where, data }) => Object.assign(mockMembers.find((m) => m.id === where.id), data),
            updateMany: async ({ where, data }) => {
                const rows = mockMembers.filter((m) => matches(m, where));
                rows.forEach((m) => Object.assign(m, data));
                return { count: rows.length };
            },
        },
        groupMessage: { create: async ({ data }) => ({ id: `msg-${data.content}`, createdAt: new Date(), ...data }) },
    };
    const answers = { findMany: [], groupBy: [], count: 0, updateMany: { count: 0 }, deleteMany: { count: 0 } };
    const model = (known = {}) => new Proxy(known, {
        get: (t, method) => t[method] || (async () => (method in answers ? answers[method] : null)),
    });
    class PrismaClient {
        constructor() {
            const client = new Proxy({}, {
                get: (_t, name) => {
                    if (name === 'then' || typeof name === 'symbol') return undefined;
                    if (name === '$transaction') return async (work) => (typeof work === 'function' ? work(client) : Promise.all(work));
                    if (name === '$extends') return () => client;
                    if (String(name).startsWith('$')) return async () => [];
                    return model(models[name]);
                },
            });
            return client;
        }
    }
    return { ...actual, PrismaClient };
});

const jwt = require('jsonwebtoken');

const ADMIN = 1;
const MEMBER = 2;
const LEAVER = 3;
const GROUP = 'group-1';
const ROOM = `group_${GROUP}`;

let app;
let io;
let httpServer;
let port;
const open = [];

const until = async (ready, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const value = ready();
        if (value) return value;
        await new Promise((ok) => setTimeout(ok, 10));
    }
    return null;
};
const settle = () => new Promise((ok) => setTimeout(ok, 150));
const token = (id, claims = { tokenVersion: 0 }) => jwt.sign({ id, ...claims }, process.env.JWT_SECRET, { expiresIn: '5m' });

// A small Socket.IO client over HTTP long polling: 0 open, 40 connect,
// 44 refused, 42 event, 2/3 ping and pong. Polling, because the raw /ws bridge
// on the same HTTP server answers 400 to every other WebSocket upgrade.
function connect(auth) {
    const base = `http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`;
    const stop = new AbortController();
    const events = [];
    let url = base;
    let sending = Promise.resolve();
    const send = (packet) => {
        sending = sending.then(() => fetch(url, { method: 'POST', body: packet, headers: { 'content-type': 'text/plain' }, signal: stop.signal })).catch(() => {});
        return sending;
    };
    let answer;
    const opened = new Promise((ok) => { answer = ok; });
    (async () => {
        while (!stop.signal.aborted) {
            const res = await fetch(url, { signal: stop.signal });
            if (!res.ok) return answer({ connected: false, reason: `HTTP ${res.status}` });
            for (const text of (await res.text()).split('\x1e')) {
                if (text.startsWith('0')) {
                    url = `${base}&sid=${JSON.parse(text.slice(1)).sid}`;
                    await send(`40${JSON.stringify(auth)}`);
                } else if (text === '2') send('3');
                else if (text.startsWith('40')) answer({ connected: true, id: JSON.parse(text.slice(2)).sid });
                else if (text.startsWith('44')) answer({ connected: false, reason: JSON.parse(text.slice(2)).message });
                else if (text.startsWith('42')) {
                    const [name, data] = JSON.parse(text.slice(2));
                    events.push({ name, data });
                }
            }
        }
        return undefined;
    })().catch((e) => answer({ connected: false, reason: e.message }));
    open.push(stop);
    return {
        opened,
        emit: (name, data) => send(`42${JSON.stringify([name, data])}`),
        got: (name, match = () => true) => events.filter((e) => e.name === name && match(e.data)),
    };
}
const inRoom = (id) => Boolean(io.sockets.adapter.rooms.get(ROOM)?.has(id));

async function joined(userId, payload = { groupId: GROUP }) {
    const c = connect({ token: token(userId) });
    c.id = (await c.opened).id;
    expect(c.id).toBeTruthy();
    c.emit('join_group', payload);
    expect(await until(() => inRoom(c.id))).toBe(true);
    return c;
}

beforeAll(async () => {
    app = require('../server');
    io = app.get('socketio');
    httpServer = io.httpServer;
    await new Promise((ok) => httpServer.listen(0, '127.0.0.1', ok));
    port = httpServer.address().port;
}, 120000);

beforeEach(() => {
    mockUserLookupFails = false;
    mockHoldMemberRead = null;
    mockUsers.clear();
    for (const id of [ADMIN, MEMBER, LEAVER]) {
        mockUsers.set(id, { id, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false });
    }
    mockMembers.length = 0;
    for (const id of [ADMIN, MEMBER, LEAVER]) {
        mockMembers.push({ id: `gm-${id}`, groupId: GROUP, userId: id, role: id === ADMIN ? 'ADMIN' : 'MEMBER', removedAt: null, vouchedById: ADMIN });
    }
});

afterEach(() => { for (const client of open.splice(0)) client.abort(); });

afterAll(async () => {
    if (httpServer) await new Promise((ok) => io.close(ok));
});

describe('a. opening a socket on the running server', () => {
    const attempt = async (auth) => connect(auth).opened;

    test('an active account with a current token connects', async () => {
        expect(await attempt({ token: token(MEMBER) })).toEqual(expect.objectContaining({ connected: true }));
    });

    test.each(['BANNED_24H', 'BANNED_1W', 'BANNED_INDEF'])('an account that is %s is refused', async (banStatus) => {
        mockUsers.get(MEMBER).banStatus = banStatus;
        expect(await attempt({ token: token(MEMBER) })).toEqual({ connected: false, reason: 'Authentication failed: Account is banned.' });
    });

    test('a deleted account is refused', async () => {
        mockUsers.get(MEMBER).isDeleted = true;
        expect(await attempt({ token: token(MEMBER) })).toEqual({ connected: false, reason: 'Authentication failed: User no longer exists.' });
    });

    test('an account that does not exist is refused', async () => {
        expect(await attempt({ token: token(404) })).toEqual({ connected: false, reason: 'Authentication failed: User no longer exists.' });
    });

    test('a superseded token is refused, with or without a version claim; the new one connects', async () => {
        mockUsers.get(MEMBER).tokenVersion = 2;
        const refused = { connected: false, reason: 'Authentication failed: Token superseded. Please refresh.' };
        expect(await attempt({ token: token(MEMBER, { tokenVersion: 1 }) })).toEqual(refused);
        expect(await attempt({ token: token(MEMBER, {}) })).toEqual(refused);
        expect((await attempt({ token: token(MEMBER, { tokenVersion: 2 }) })).connected).toBe(true);
    });

    test('nobody connects while the account cannot be looked up', async () => {
        mockUserLookupFails = true;
        expect(await attempt({ token: token(MEMBER) })).toEqual({ connected: false, reason: 'Authentication unavailable. Try again.' });
    });

    test('the check cannot be set up without a database', () => {
        const { createSocketAuthMiddleware } = require('../src/sockets/socketAuth');
        expect(() => createSocketAuthMiddleware('secret')).toThrow(/database/);
    });
});

describe('b. live posts after leaving a group', () => {
    const post = (content) => app.get('groupChatService').sendMessage({ groupId: GROUP, senderId: ADMIN, content });
    const isPost = (content) => (d) => d.content === content;

    test('a removed member hears nothing more, on any of their devices; the others do', async () => {
        const stays = await joined(MEMBER);
        const phone = await joined(LEAVER);
        const tablet = await joined(LEAVER);
        await post('before');
        for (const c of [stays, phone, tablet]) {
            expect(await until(() => c.got('new_group_message', isPost('before')).length)).toBe(1);
        }

        await app.get('groupChatService').removeMember(ADMIN, GROUP, LEAVER);
        await post('after');
        expect(await until(() => stays.got('new_group_message', isPost('after')).length)).toBe(1);
        expect(stays.got('new_group_message', isPost('Member removed'))).toHaveLength(1);
        await settle();
        for (const c of [phone, tablet]) {
            expect(c.got('new_group_message')).toHaveLength(1);
            expect(inRoom(c.id)).toBe(false);
        }
    });

    test('a refused removal leaves the member where they were', async () => {
        const c = await joined(LEAVER);
        await expect(app.get('groupChatService').removeMember(MEMBER, GROUP, LEAVER)).rejects.toThrow('Admin only');
        expect(inRoom(c.id)).toBe(true);
    });

    test('only that group\'s room is left', async () => {
        mockMembers.push({ id: 'gm-other', groupId: 'group-2', userId: LEAVER, role: 'MEMBER', removedAt: null });
        const c = await joined(LEAVER);
        c.emit('join_group', { groupId: 'group-2' });
        expect(await until(() => io.sockets.adapter.rooms.get('group_group-2')?.has(c.id))).toBe(true);
        await app.get('groupChatService').removeMember(ADMIN, GROUP, LEAVER);
        expect(inRoom(c.id)).toBe(false);
        expect(io.sockets.adapter.rooms.get('group_group-2').has(c.id)).toBe(true);
        expect(io.sockets.adapter.rooms.get(`user_${LEAVER}`).has(c.id)).toBe(true);
    });

    test.each([['an object', { groupId: GROUP }], ['a bare id', GROUP]])(
        'a join sent as %s checks membership only before and after the join',
        async (_name, payload) => {
            mockHoldMemberRead = jest.fn();
            const c = await joined(MEMBER, payload);
            expect(await until(() => mockHoldMemberRead.mock.calls.length >= 2)).toBe(true);
            expect(mockHoldMemberRead).toHaveBeenCalledTimes(2);
            await c.emit('leave_group', payload);
            expect(await until(() => !inRoom(c.id))).toBe(true);
        },
    );

    // The app sends an object; older clients send the bare id, which a second
    // listener in connectionHandler.js answers.
    test.each([['an object', { groupId: GROUP }], ['a bare id', GROUP]])(
        'a join sent as %s and still being checked during the removal does not let them back in',
        async (_name, payload) => {
            const c = connect({ token: token(LEAVER) });
            c.id = (await c.opened).id;
            let release;
            let reading = false;
            const held = new Promise((ok) => { release = ok; });
            mockHoldMemberRead = () => { reading = true; return held; };
            c.emit('join_group', payload);
            expect(await until(() => reading)).toBe(true);
            mockHoldMemberRead = null;
            await app.get('groupChatService').removeMember(ADMIN, GROUP, LEAVER);
            release();
            await settle();
            expect(inRoom(c.id)).toBe(false);
            expect(c.got('group_joined')).toHaveLength(0);
        },
    );

    test('a removed member cannot join again; a member added back can', async () => {
        await app.get('groupChatService').removeMember(ADMIN, GROUP, LEAVER);
        const c = connect({ token: token(LEAVER) });
        c.id = (await c.opened).id;
        c.emit('join_group', { groupId: GROUP });
        expect(await until(() => c.got('group_error').length)).toBe(1);
        expect(inRoom(c.id)).toBe(false);
        mockMembers.find((m) => m.userId === LEAVER).removedAt = null;
        c.emit('join_group', { groupId: GROUP });
        expect(await until(() => inRoom(c.id))).toBe(true);
    });

    test('a member dropped at the Susu deadline leaves the live group too', async () => {
        const stays = await joined(MEMBER);
        const dropped = await joined(LEAVER);
        // Opening the Susu itself is not under test.
        jest.spyOn(app.get('susuOverlayService'), 'activateSusuIfReady').mockResolvedValue(null);
        await app.get('susuInitiationService')._enforceDeadline({
            id: 'susu-1',
            groupChat: { id: GROUP },
            members: [
                { id: 'sm-1', userId: ADMIN, status: 'ACTIVE' },
                { id: 'sm-2', userId: MEMBER, status: 'ACTIVE' },
                { id: 'sm-3', userId: LEAVER, status: 'PENDING_CONTRACT' },
            ],
        });
        await post('susu on');
        expect(await until(() => stays.got('new_group_message', isPost('susu on')).length)).toBe(1);
        await settle();
        expect(inRoom(dropped.id)).toBe(false);
        expect(dropped.got('new_group_message')).toHaveLength(0);
        expect(dropped.got('group:susu_activated')).toHaveLength(0);
    });
});
