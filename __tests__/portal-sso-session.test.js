// =============================================================================
// POST /api/auth/business-session/sso: Google and Apple sign-in for the portal.
// The real sso controller runs behind the portal's cookie bridge; only Firebase
// and the token service are stubbed. It opens existing accounts only.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockClaims = {};
jest.mock('firebase-admin/app', () => ({ getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async () => mockClaims }) }));
jest.mock('../services/authTokenService', () => ({
    issueTokenPair: jest.fn(async () => ({ accessToken: 'access', refreshToken: 'refresh-secret', refreshExpiresAt: new Date('2027-01-01T00:00:00Z') })),
}));
delete process.env.FIREBASE_PROJECT_ID;
delete process.env.SSO_EXPECTED_AUD;

const express = require('express');
const request = require('supertest');
const { issueTokenPair } = require('../services/authTokenService');
const portal = require('../controllers/businessSessionController');
const { AUTH_CREDENTIAL_ROUTES } = require('../src/routes/index');

const EMAIL = 'owner@example.com';
const owner = (over = {}) => ({ id: 7, email: EMAIL, password: '', googleId: 'uid-1', appleId: null, displayName: 'Ama', lastLoginAt: null, isDeleted: false, banStatus: 'ACTIVE', ...over });

function appWith(rows) {
    const prisma = {
        user: {
            findUnique: jest.fn(async ({ where }) => {
                const [[key, value]] = Object.entries(where);
                return rows.find((r) => r[key] === value) || null;
            }),
            create: jest.fn(),
            update: jest.fn(async ({ data }) => ({ ...rows[0], ...data })),
        },
    };
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.post('/sso', portal.sso);
    return { app, prisma };
}
const signIn = (app, body = {}) => request(app).post('/sso').send({ idToken: 't', provider: 'google', ...body });

beforeEach(() => {
    issueTokenPair.mockClear();
    mockClaims = { uid: 'uid-1', email: EMAIL, email_verified: true, firebase: { sign_in_provider: 'google.com' } };
});

test('an owner who joined with Google gets a portal session; the refresh token stays in the cookie', async () => {
    const { app } = appWith([owner()]);
    const res = await signIn(app);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBe('access');
    expect(JSON.stringify(res.body)).not.toContain('refresh-secret');
    expect(res.headers['set-cookie'][0]).toMatch(/^azm_business_refresh=refresh-secret;.*HttpOnly/);
});

test('an unknown Google account is refused and no account is made, whatever the body says', async () => {
    const { app, prisma } = appWith([]);
    const res = await signIn(app, { ssoExistingAccountsOnly: false });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('SSO_NO_ACCOUNT');
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(issueTokenPair).not.toHaveBeenCalled();
    expect(res.headers['set-cookie']).toBeUndefined();
});

test('an email the provider has not verified opens nothing', async () => {
    mockClaims.email_verified = false;
    const { app, prisma } = appWith([owner({ googleId: null })]);
    const res = await signIn(app);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SSO_EMAIL_UNVERIFIED');
    expect(prisma.user.update).not.toHaveBeenCalled();
});

test('a password account is not opened by a matching email alone', async () => {
    const { app } = appWith([owner({ googleId: null, password: '$2a$12$hash' })]);
    const res = await signIn(app);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SSO_LINK_REQUIRED');
    expect(res.headers['set-cookie']).toBeUndefined();
});

test('an authenticator is still asked for', async () => {
    const { app } = appWith([owner({ isTwoFactorEnabled: true })]);
    const res = await signIn(app);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SSO_TOTP_REQUIRED');
});

test('it is counted as a sign-in attempt', () => {
    expect(AUTH_CREDENTIAL_ROUTES).toContainEqual(['post', '/business-session/sso']);
});

test.each(['business', 'admin'])('%s portal prepares sign-in limits before serving a request', (kind) => {
    jest.isolateModules(() => {
        const session = require('../controllers/' + kind + 'SessionController');
        expect(typeof session.sso).toBe('function');
        expect(require.cache[require.resolve('../middleware/rateLimitMiddleware')]).toBeDefined();
    });
});
