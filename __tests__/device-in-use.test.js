/**
 * The device in use: marked in the list, and kept by "sign out everywhere
 * else". A device is known by the `sid` claim of its access token, a hash of
 * the refresh token it was issued with.
 */
const jwt = require('jsonwebtoken');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { sessionHandle } = require('../services/sessionHandle');
const { signAccessToken, issueTokenPair } = require('../services/authTokenService');
const sessions = require('../controllers/sessionController');
const { refresh } = require('../controllers/refreshController');
const { protect } = require('../middleware/authMiddleware');
const { createSocketAuthMiddleware } = require('../src/sockets/socketAuth');

const ama = { id: 1, username: 'ama', role: 'USER', tokenVersion: 0, isDeleted: false, banStatus: 'ACTIVE', loginStreak: 1, lastLoginAt: new Date() };

function reply() {
    return { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
function world(more = {}) {
    const prisma = createStore({ user: [ama, { ...ama, id: 2, username: 'kofi' }] });
    const app = { get: (k) => ({ prisma, ...more }[k]) };
    const call = async (handler, accessToken, extra = {}) => {
        const res = reply();
        await handler({ app, headers: {}, params: {}, body: {}, user: accessToken ? jwt.decode(accessToken) : undefined, ...extra }, res);
        return res;
    };
    // As a request would be: is this access token still accepted?
    const accepted = async (accessToken) => {
        const res = reply();
        let passed = false;
        await protect({ app, method: 'GET', originalUrl: '/api/users/me', headers: { authorization: `Bearer ${accessToken}` } }, res, () => { passed = true; });
        return passed ? 'accepted' : res.body.code;
    };
    const signIn = (id = 1) => issueTokenPair(prisma, prisma.tables.user.find((u) => u.id === id), { userAgent: `device ${prisma.tables.refreshToken.length}` });
    return { prisma, app, call, accepted, signIn };
}

describe('the access token says which device it is', () => {
    test('by a hash of its refresh token, never the token', async () => {
        const { signIn } = world();
        const { accessToken, refreshToken } = await signIn();
        const claims = jwt.decode(accessToken);
        expect(claims.sid).toBe(sessionHandle(refreshToken));
        expect(JSON.stringify(claims)).not.toContain(refreshToken);
    });

    test('a refresh carries on with the new one', async () => {
        const { call, signIn } = world();
        const { refreshToken } = await signIn();
        const { body } = await call(refresh, null, { body: { refreshToken } });
        expect(jwt.decode(body.accessToken).sid).toBe(sessionHandle(body.refreshToken));
    });

    test('a token signed without a device has no claim', () => {
        expect(jwt.decode(signAccessToken(ama))).not.toHaveProperty('sid');
    });
});

describe('the list', () => {
    test('marks the device asking, and only that one', async () => {
        const { call, signIn } = world();
        const phone = await signIn();
        const laptop = await signIn();
        for (const device of [phone, laptop]) {
            const { body } = await call(sessions.listSessions, device.accessToken);
            expect(body.currentKnown).toBe(true);
            expect(body.sessions.filter((s) => s.isCurrent).map((s) => s.id)).toEqual([sessionHandle(device.refreshToken)]);
        }
    });

    test('says so when it cannot tell, and still takes the header', async () => {
        const { call, signIn } = world();
        const { refreshToken } = await signIn();
        const old = signAccessToken(ama); // issued before the claim existed
        const unknown = await call(sessions.listSessions, old);
        expect(unknown.body).toMatchObject({ currentKnown: false, count: 1 });
        const told = await call(sessions.listSessions, old, { headers: { 'x-refresh-token': refreshToken } });
        expect(told.body.sessions[0].isCurrent).toBe(true);
    });

    test('gives the address under both names', async () => {
        const { prisma, call } = world();
        const { accessToken } = await issueTokenPair(prisma, ama, { ipAddress: '1.2.3.4' });
        const { body } = await call(sessions.listSessions, accessToken);
        expect(body.sessions[0]).toMatchObject({ ip: '1.2.3.4', ipAddress: '1.2.3.4' });
    });
});

describe('sign out everywhere else', () => {
    test('ends the others at once and keeps the device asking', async () => {
        const { call, accepted, signIn } = world();
        const phone = await signIn();
        const laptop = await signIn();
        const tablet = await signIn();
        const { statusCode, body } = await call(sessions.revokeOtherSessions, phone.accessToken);
        expect(statusCode).toBe(200);
        expect(body.revokedCount).toBe(2);
        expect(await accepted(body.accessToken)).toBe('accepted');
        expect(jwt.decode(body.accessToken).sid).toBe(sessionHandle(phone.refreshToken));
        for (const other of [laptop, tablet]) {
            expect(await accepted(other.accessToken)).toBe('TOKEN_STALE');
            expect((await call(refresh, null, { body: { refreshToken: other.refreshToken } })).statusCode).toBe(401);
        }
    });

    test('an app that ignores the new access token stays signed in by refreshing', async () => {
        const { call, accepted, signIn } = world();
        const phone = await signIn();
        await call(sessions.revokeOtherSessions, phone.accessToken);
        expect(await accepted(phone.accessToken)).toBe('TOKEN_STALE');
        const again = await call(refresh, null, { body: { refreshToken: phone.refreshToken } });
        expect(again.statusCode).toBe(200);
        expect(await accepted(again.body.accessToken)).toBe('accepted');
    });

    test('changes nothing when the device asking is not known', async () => {
        const { prisma, call, accepted, signIn } = world();
        const phone = await signIn();
        const { statusCode, body } = await call(sessions.revokeOtherSessions, signAccessToken(ama));
        expect(statusCode).toBe(409);
        expect(body.code).toBe('DEVICE_UNKNOWN');
        expect(await accepted(phone.accessToken)).toBe('accepted');
        expect(prisma.tables.refreshToken[0].revokedAt).toBeNull();
    });

    test('a device that was itself signed out cannot sign the others out', async () => {
        const { prisma, call, signIn } = world();
        const phone = await signIn();
        const laptop = await signIn();
        await call(sessions.revokeOtherSessions, phone.accessToken);
        const { statusCode } = await call(sessions.revokeOtherSessions, laptop.accessToken);
        expect(statusCode).toBe(409);
        expect(prisma.tables.user[0].tokenVersion).toBe(1); // the refused one was rolled back
        expect(prisma.tables.refreshToken.filter((t) => !t.revokedAt).map((t) => t.id)).toEqual([phone.refreshToken]);
    });

    test('nobody else is touched', async () => {
        const { call, accepted, signIn } = world();
        const phone = await signIn(1);
        const kofi = await signIn(2);
        await call(sessions.revokeOtherSessions, phone.accessToken);
        expect(await accepted(kofi.accessToken)).toBe('accepted');
    });
});

describe('sign out one device', () => {
    test('ends it at once, and the others carry on by refreshing', async () => {
        const { call, accepted, signIn } = world();
        const phone = await signIn();
        const laptop = await signIn();
        const { statusCode } = await call(sessions.revokeSession, phone.accessToken, { params: { id: sessionHandle(laptop.refreshToken) } });
        expect(statusCode).toBe(200);
        expect(await accepted(laptop.accessToken)).toBe('TOKEN_STALE');
        expect((await call(refresh, null, { body: { refreshToken: laptop.refreshToken } })).statusCode).toBe(401);
        expect((await call(refresh, null, { body: { refreshToken: phone.refreshToken } })).statusCode).toBe(200);
    });
});

describe('live connections', () => {
    const live = (sid) => ({ data: { sid }, disconnect: jest.fn() });
    async function connected(run) {
        const open = [];
        const io = { in: (room) => ({ fetchSockets: async () => (room === 'user_1' ? open : []) }) };
        const bridge = { closeUser: jest.fn() };
        const w = world({ socketio: io, wsBridge: bridge });
        const phone = await w.signIn();
        const laptop = await w.signIn();
        const sockets = { phone: live(sessionHandle(phone.refreshToken)), laptop: live(sessionHandle(laptop.refreshToken)), old: live(null) };
        open.push(...Object.values(sockets));
        await run(w, phone, laptop);
        const ended = Object.keys(sockets).filter((k) => sockets[k].disconnect.mock.calls.length);
        const [userId, ends] = bridge.closeUser.mock.calls[0];
        expect(userId).toBe(1);
        expect(Object.keys(sockets).filter((k) => ends(sockets[k].data.sid))).toEqual(ended); // both kinds alike
        return ended;
    }

    test('sign out everywhere else ends every connection but this device\'s', async () => {
        expect(await connected((w, phone) => w.call(sessions.revokeOtherSessions, phone.accessToken))).toEqual(['laptop', 'old']);
    });
    test('sign out one device ends only its connections', async () => {
        expect(await connected((w, phone, laptop) => w.call(sessions.revokeSession, phone.accessToken, { params: { id: sessionHandle(laptop.refreshToken) } }))).toEqual(['laptop']);
    });
    test('sign out everywhere ends them all', async () => {
        const all = async (w, phone) => {
            // The older sign-out passes its writes as a list.
            const run = w.prisma.$transaction;
            w.prisma.$transaction = (x) => (Array.isArray(x) ? Promise.all(x) : run(x));
            await w.call(sessions.revokeAllSessions, phone.accessToken);
        };
        expect(await connected(all)).toEqual(['phone', 'laptop', 'old']);
    });

    test('a connection that cannot be closed does not undo or fail the sign-out', async () => {
        const w = world({ socketio: { in: () => ({ fetchSockets: async () => { throw new Error('no adapter'); } }) } });
        const phone = await w.signIn();
        await w.signIn();
        expect((await w.call(sessions.revokeOtherSessions, phone.accessToken)).statusCode).toBe(200);
    });

    test('a socket remembers which device opened it', async () => {
        const { prisma, signIn } = world();
        const { accessToken, refreshToken } = await signIn();
        const socket = { handshake: { auth: { token: accessToken } }, data: {} };
        await createSocketAuthMiddleware(process.env.JWT_SECRET, prisma)(socket, () => {});
        expect(socket.data.sid).toBe(sessionHandle(refreshToken));
    });
});
