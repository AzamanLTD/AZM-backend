// =============================================================================
// Signing in with a password asks for the authenticator code.
//
// Google and Apple sign-in always asked accounts that had switched the
// authenticator on. The password login did not, so the password alone opened
// them, in the app and through both portal session logins.
//
// The controllers, the lockout and the one-use code claim run for real here.
// Prisma is a stand-in that keeps the unique rule on (userId, step).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// The sign-in controller queues a security notice after returning the session.
// Keep that callback inside its test and capture delivery without a provider.
const mockNotice = jest.fn(async () => {});
jest.mock('../services/notificationService', () => class {
    sendNotification(payload) { return mockNotice(payload); }
});
const drainNotices = () => new Promise(resolve => setImmediate(resolve));

const bcrypt = require('bcryptjs');
const express = require('express');
const request = require('supertest');
const speakeasy = require('speakeasy');

const PASSWORD = 'Correct-Horse-1!';
const SECRET = 'JBSWY3DPEHPK3PXP';
const EMAIL = 'ama@example.com';
const LOGINS = ['/login', '/business-session/login', '/admin-session/login'];
const ASKED = { success: false, code: 'SSO_TOTP_REQUIRED', message: 'Enter your authenticator code.' };
const DENIED = { success: false, code: 'SSO_TOTP_DENIED', message: 'Use a fresh authenticator code and try again.' };

let hash;
beforeAll(async () => { hash = await bcrypt.hash(PASSWORD, 4); });
afterEach(async () => {
    await drainNotices();
    mockNotice.mockClear();
    delete process.env.ADMIN_SEED_EMAIL;
    delete process.env.ADMIN_SEED_PASSWORD;
});

function world(over = {}) {
    const user = {
        id: 100, email: EMAIL, username: 'ama', role: 'ADMIN', password: hash, tokenVersion: 0,
        failedLoginAttempts: 0, lockedUntil: null, isDeleted: false, banStatus: 'ACTIVE',
        createdAt: new Date('2025-01-01'), isTwoFactorEnabled: true, twoFactorSecret: SECRET, ...over,
    };
    const claims = new Set();
    const pick = (select) => (select
        ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, user[k]]))
        : { ...user });
    const prisma = {
        user: {
            findUnique: jest.fn(async ({ where, select }) => ((where.id ?? user.id) === user.id && (where.email ?? user.email) === user.email ? pick(select) : null)),
            update: jest.fn(async ({ data, select }) => {
                for (const [k, v] of Object.entries(data)) user[k] = v && typeof v === 'object' && 'increment' in v ? (user[k] || 0) + v.increment : v;
                return pick(select);
            }),
        },
        refreshToken: { create: jest.fn(async ({ data }) => data) },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
        totpStepClaim: {
            deleteMany: jest.fn(async () => ({ count: 0 })),
            create: jest.fn(async ({ data }) => {
                const key = `${data.userId}:${data.step}`;
                if (claims.has(key)) throw Object.assign(new Error('unique'), { code: 'P2002' });
                claims.add(key);
                return data;
            }),
        },
    };
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/auth', require('../routes/authRoutes'));
    const login = (path, body = {}) => request(app).post(`/api/auth${path}`).send({ email: EMAIL, password: PASSWORD, ...body });
    return { user, prisma, login };
}

const code = () => speakeasy.totp({ secret: SECRET, encoding: 'base32' });
// A code that none of the steps around now accepts.
const wrongCode = () => {
    const now = Math.floor(Date.now() / 1000);
    const live = new Set([-2, -1, 0, 1, 2].map((s) => speakeasy.totp({ secret: SECRET, encoding: 'base32', time: now + s * 30 })));
    return ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !live.has(c));
};
const expectNoSession = (res, prisma) => {
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.token).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
};

describe.each(LOGINS)('POST /api/auth%s', (path) => {
    test('asks for the code and starts no session', async () => {
        const { login, prisma } = world();
        const res = await login(path);
        expect([res.status, res.body]).toEqual([403, ASKED]);
        expectNoSession(res, prisma);
    });

    test('opens with the right code', async () => {
        const { login } = world();
        const res = await login(path, { totpToken: code() });
        expect(res.status).toBe(200);
        expect(res.body.accessToken).toEqual(expect.any(String));
        expect(JSON.stringify(res.body)).not.toContain(SECRET);
    });

    test('refuses a wrong code', async () => {
        const { login, prisma } = world();
        const res = await login(path, { totpToken: wrongCode() });
        expect([res.status, res.body]).toEqual([403, DENIED]);
        expectNoSession(res, prisma);
    });

    test('an account without the authenticator signs in as before', async () => {
        const { login, prisma } = world({ isTwoFactorEnabled: false });
        expect((await login(path)).status).toBe(200);
        expect(prisma.totpStepClaim.create).not.toHaveBeenCalled();
    });
});

describe('the code', () => {
    test('works once, whichever login it was used on', async () => {
        const { login } = world();
        const totpToken = code();
        expect((await login('/login', { totpToken })).status).toBe(200);
        for (const path of LOGINS) {
            const again = await login(path, { totpToken });
            expect([path, again.status, again.body]).toEqual([path, 403, DENIED]);
        }
    });

    test('used by two logins at once opens one session', async () => {
        const { login } = world();
        const totpToken = code();
        const answers = await Promise.all([login('/login', { totpToken }), login('/login', { totpToken })]);
        expect(answers.map((r) => r.status).sort()).toEqual([200, 403]);
    });

    test('is not read from anything but text', async () => {
        const { login, prisma } = world();
        for (const totpToken of [123456, ['123456'], { $ne: '' }, true]) {
            const { status, body } = await login('/login', { totpToken });
            expect([status, body.code]).toEqual([403, 'SSO_TOTP_DENIED']);
        }
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    test('that cannot be checked now is neither right nor wrong', async () => {
        const { login, prisma, user } = world();
        prisma.totpStepClaim.create.mockRejectedValue(new Error('down'));
        const res = await login('/login', { totpToken: code() });
        expect([res.status, res.body.code]).toEqual([503, 'TOTP_CLAIM_STORE_UNAVAILABLE']);
        expectNoSession(res, prisma);
        expect(user.failedLoginAttempts).toBe(0);
    });
});

describe('guessing', () => {
    test('a wrong password answers the same with or without a code, and spends none', async () => {
        const { login, prisma } = world();
        const bare = await login('/login', { password: 'Wrong-Horse-1!' });
        const withCode = await login('/login', { password: 'Wrong-Horse-1!', totpToken: code() });
        expect(bare.status).toBe(401);
        expect([withCode.status, withCode.body]).toEqual([401, bare.body]);
        expect(prisma.totpStepClaim.create).not.toHaveBeenCalled();
    });

    test('five wrong codes lock the account, and asking in between does not clear the count', async () => {
        const { login, user } = world();
        for (let i = 1; i <= 5; i += 1) {
            expect((await login('/login', { totpToken: wrongCode() })).status).toBe(403);
            if (i < 5) expect((await login('/login')).body.code).toBe('SSO_TOTP_REQUIRED');
            expect(user.failedLoginAttempts).toBe(i);
        }
        expect((await login('/login', { totpToken: code() })).status).toBe(423);
    });

    test('a code that was right but already used does not count as a guess', async () => {
        const { login, user } = world();
        const totpToken = code();
        await login('/login', { totpToken });
        await login('/login', { totpToken });
        expect(user.failedLoginAttempts).toBe(0);
    });

    test('signing in clears the count', async () => {
        const { login, user } = world({ failedLoginAttempts: 3 });
        expect((await login('/login', { totpToken: code() })).status).toBe(200);
        expect(user.failedLoginAttempts).toBe(0);
    });
});

describe('the seeded admin', () => {
    beforeEach(() => { process.env.ADMIN_SEED_EMAIL = EMAIL; process.env.ADMIN_SEED_PASSWORD = PASSWORD; });

    test('is asked for the code too', async () => {
        const { login, prisma } = world();
        const res = await login('/admin-session/login');
        expect([res.status, res.body]).toEqual([403, ASKED]);
        expectNoSession(res, prisma);
        await drainNotices();
        expect(mockNotice).not.toHaveBeenCalled();
        expect((await login('/admin-session/login', { totpToken: code() })).status).toBe(200);
        await drainNotices();
        expect(mockNotice).toHaveBeenCalledTimes(1);
        expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ category: 'SECURITY_ACCOUNT' }));
    });

    test('an account is not raised to admin before its code is accepted', async () => {
        const { login, user } = world({ role: 'USER' });
        expect((await login('/login')).body).toEqual(ASKED);
        expect((await login('/login', { totpToken: wrongCode() })).body).toEqual(DENIED);
        expect([user.role, user.password]).toEqual(['USER', hash]);
        expect((await login('/login', { totpToken: code() })).status).toBe(200);
        expect(user.role).toBe('ADMIN');
    });

    test('five wrong codes lock it', async () => {
        const { login } = world();
        for (let i = 0; i < 5; i += 1) await login('/login', { totpToken: wrongCode() });
        expect((await login('/login', { totpToken: code() })).status).toBe(423);
    });

    test('without the authenticator it signs in as before', async () => {
        const { login } = world({ isTwoFactorEnabled: false });
        expect((await login('/login')).status).toBe(200);
    });
});
