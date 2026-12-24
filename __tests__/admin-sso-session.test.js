// =============================================================================
// POST /api/auth/admin-session/sso: Google and Apple sign-in for the admin
// portal. The real sso controller runs behind the portal's cookie bridge; only
// Firebase and the token service are stubbed. It opens admin accounts only, and
// leaves every other account as it was.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockClaims = {};
jest.mock('firebase-admin/app', () => ({ getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async () => mockClaims }) }));
jest.mock('../services/authTokenService', () => ({
    issueTokenPair: jest.fn(async () => ({ accessToken: 'access', refreshToken: 'refresh-secret', refreshExpiresAt: new Date('2027-01-01T00:00:00Z') })),
    revokeRefreshToken: jest.fn(),
}));
delete process.env.FIREBASE_PROJECT_ID;
delete process.env.SSO_EXPECTED_AUD;

const bcrypt = require('bcryptjs');
const express = require('express');
const request = require('supertest');
const speakeasy = require('speakeasy');
const { issueTokenPair } = require('../services/authTokenService');
const { AUTH_CREDENTIAL_ROUTES } = require('../src/routes/index');

const EMAIL = 'ops@example.com';
const PASSWORD = 'the-admin-password';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const admin = (over = {}) => ({
    id: 7, email: EMAIL, role: 'ADMIN', password: '', googleId: 'uid-1', appleId: null, displayName: 'Ama',
    lastLoginAt: null, isDeleted: false, banStatus: 'ACTIVE', failedLoginAttempts: 0, lockedUntil: null, ...over,
});

function appWith(rows) {
    const claimed = new Set();
    const prisma = {
        user: {
            findUnique: jest.fn(async ({ where }) => {
                const [[key, value]] = Object.entries(where);
                return rows.find((r) => r[key] === value) || null;
            }),
            create: jest.fn(),
            update: jest.fn(async ({ data }) => ({ ...rows[0], ...data })),
        },
        totpStepClaim: {
            create: jest.fn(async ({ data }) => {
                const key = JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
                if (claimed.has(key)) throw Object.assign(new Error('used'), { code: 'P2002' });
                claimed.add(key);
                return data;
            }),
            deleteMany: jest.fn(async () => ({ count: 0 })),
        },
    };
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/auth', require('../routes/authRoutes'));
    return { app, prisma };
}
const signIn = (app, body = {}) => request(app).post('/api/auth/admin-session/sso').send({ idToken: 't', provider: 'google', ...body });

beforeEach(() => {
    issueTokenPair.mockClear();
    mockClaims = { uid: 'uid-1', email: EMAIL, email_verified: true, firebase: { sign_in_provider: 'google.com' } };
});

const untouched = (res, prisma) => {
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(issueTokenPair).not.toHaveBeenCalled();
    expect(res.headers['set-cookie']).toBeUndefined();
};

test('an admin who is linked to Google gets an admin session; the refresh token stays in the cookie', async () => {
    const { app } = appWith([admin()]);
    const res = await signIn(app);
    expect([res.status, res.body.accessToken, res.body.user.role]).toEqual([200, 'access', 'ADMIN']);
    expect(JSON.stringify(res.body)).not.toContain('refresh-secret');
    expect(res.headers['set-cookie'][0]).toMatch(/^azm_admin_refresh=refresh-secret;.*HttpOnly/);
});

test('someone else, and nobody, are refused in the same words, and nothing is made, linked or asked', async () => {
    const strangers = [
        [], [admin({ role: 'USER' })], [admin({ role: 'VENDOR', googleId: null })], [admin({ role: 'USER', googleId: null, password: HASH })],
        [admin({ role: 'USER', isTwoFactorEnabled: true })], [admin({ role: 'USER', isDeleted: true })],
    ];
    const answers = new Set();
    for (const rows of strangers) {
        const { app, prisma } = appWith(rows);
        const res = await signIn(app, { ssoAdminOnly: false, password: PASSWORD });
        expect([res.status, res.body.code]).toEqual([403, 'ADMIN_REQUIRED']);
        untouched(res, prisma);
        answers.add(JSON.stringify(res.body));
    }
    expect(answers.size).toBe(1);
});

test('the authenticator is still asked for, and a right code opens the session', async () => {
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    const { app, prisma } = appWith([admin({ isTwoFactorEnabled: true, twoFactorSecret: secret })]);
    const asked = await signIn(app);
    expect([asked.status, asked.body.code]).toEqual([403, 'SSO_TOTP_REQUIRED']);
    untouched(asked, prisma);
    expect((await signIn(app, { totpToken: speakeasy.totp({ secret, encoding: 'base32' }) })).status).toBe(200);
});

test('an admin with a password proves it before Google is linked', async () => {
    const { app, prisma } = appWith([admin({ googleId: null, password: HASH })]);
    const asked = await signIn(app);
    expect([asked.status, asked.body.code]).toEqual([409, 'SSO_LINK_REQUIRED']);
    untouched(asked, prisma);
    expect((await signIn(app, { password: 'wrong' })).body.code).toBe('SSO_LINK_DENIED');
    expect((await signIn(app, { password: PASSWORD })).status).toBe(200);
});

test('a closed or restricted admin account stays shut', async () => {
    for (const over of [{ isDeleted: true }, { banStatus: 'BANNED_INDEF' }]) {
        const { app, prisma } = appWith([admin(over)]);
        const res = await signIn(app);
        expect([res.status, res.body.code]).toEqual([403, 'ACCOUNT_UNAVAILABLE']);
        untouched(res, prisma);
    }
});

test('an email the provider has not verified opens nothing', async () => {
    mockClaims.email_verified = false;
    const { app, prisma } = appWith([admin({ googleId: null })]);
    const res = await signIn(app);
    expect([res.status, res.body.code]).toEqual([403, 'SSO_EMAIL_UNVERIFIED']);
    untouched(res, prisma);
});

test('it is counted as a sign-in attempt', () => {
    expect(AUTH_CREDENTIAL_ROUTES).toContainEqual(['post', '/admin-session/sso']);
});
