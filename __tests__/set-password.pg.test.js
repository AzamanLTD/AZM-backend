/**
 * A first password for an account that joined with Google or Apple, on real
 * PostgreSQL through the real security router (controllers/setPasswordController).
 */
let mockClaims = {};
jest.mock('firebase-admin/app', () => ({ getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async () => mockClaims }) }));

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { PrismaClient } = require('@prisma/client');
const { issueTokenPair } = require('../services/authTokenService');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[set-password] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('set a first password (real PostgreSQL)', () => {
    const TAG = 'setpw-user';
    const PASSWORD = 'a long enough one';
    let db;
    let app;
    let seq = 0;

    const cleanup = async () => {
        const users = await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } });
        const ids = users.map((u) => u.id);
        await db.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await db.notification.deleteMany({ where: { userId: { in: ids } } });
        await db.refreshToken.deleteMany({ where: { userId: { in: ids } } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
    };
    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/security', require('../routes/securityRoutes'));
    });
    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function person(over = {}) {
        seq += 1;
        const user = await db.user.create({
            data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: '', googleId: `${TAG}-g-${seq}`, ...over },
        });
        const { accessToken } = await issueTokenPair(db, user);
        mockClaims = {
            uid: user.googleId, email: user.email, email_verified: true,
            auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: 'google.com' },
        };
        return { user, accessToken };
    }
    const setPassword = (token, body = {}, headers = {}) => request(app).post('/api/security/set-password')
        .set({ Authorization: `Bearer ${token}`, ...headers })
        .send({ newPassword: PASSWORD, provider: 'google', idToken: 't', ...body });
    const stored = (id) => db.user.findUnique({ where: { id } });

    async function expectRefused(res, user, status, code) {
        expect([res.status, res.body.code]).toEqual([status, code]);
        const now = await stored(user.id);
        expect(now.password).toBe(user.password);
        expect(now.tokenVersion).toBe(user.tokenVersion);
        expect(await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
    }

    it('saves it, ends every other session, records it, tells the person, and keeps this device in', async () => {
        const { user, accessToken } = await person();
        const res = await setPassword(accessToken);
        expect(res.status).toBe(200);
        expect(await bcrypt.compare(PASSWORD, (await stored(user.id)).password)).toBe(true);

        const live = await db.refreshToken.findMany({ where: { userId: user.id, revokedAt: null } });
        expect(live.map((t) => t.id)).toEqual([res.body.refreshToken]);
        const methods = (token) => request(app).get('/api/security/sign-in-methods').set('Authorization', `Bearer ${token}`);
        expect((await methods(accessToken)).status).toBe(401);
        const after = await methods(res.body.accessToken);
        expect(after.body).toMatchObject({ hasPassword: true, google: true, apple: false, canSetPassword: false });

        expect(await db.auditLog.count({ where: { actorId: user.id, action: 'PASSWORD_SET' } })).toBe(1);
        expect(await db.notification.count({ where: { userId: user.id } })).toBe(1);
    });

    it('gives the portal its new session in the cookie, never in the page', async () => {
        const { accessToken } = await person();
        const res = await setPassword(accessToken, {}, { 'x-auth-client': 'business-portal' });
        expect(res.status).toBe(200);
        expect(res.body.refreshToken).toBeUndefined();
        expect(res.headers['set-cookie'][0]).toMatch(/^azm_business_refresh=.*HttpOnly/);
    });

    it('needs a fresh sign-in with the provider linked to this account', async () => {
        const { user, accessToken } = await person();
        await expectRefused(await setPassword(accessToken, { idToken: undefined }), user, 401, 'REAUTH_REQUIRED');
        await expectRefused(await setPassword(accessToken, { provider: 'apple' }), user, 401, 'REAUTH_FAILED');
        const good = mockClaims;
        mockClaims = { ...good, auth_time: good.auth_time - 6 * 60 };
        await expectRefused(await setPassword(accessToken), user, 401, 'REAUTH_STALE');
        mockClaims = { ...good, uid: 'someone-else' };
        await expectRefused(await setPassword(accessToken), user, 401, 'REAUTH_FAILED');
        mockClaims = { ...good, firebase: { sign_in_provider: 'password' } };
        await expectRefused(await setPassword(accessToken), user, 401, 'REAUTH_FAILED');
    });

    it('never trusts an unverified or a different email', async () => {
        const { user, accessToken } = await person();
        const good = mockClaims;
        for (const claims of [{ email_verified: false }, { email_verified: undefined }, { email: 'other@example.com' }]) {
            mockClaims = { ...good, ...claims };
            await expectRefused(await setPassword(accessToken), user, 403, 'SSO_EMAIL_UNVERIFIED');
        }
    });

    it('never replaces a password, and never goes around an authenticator', async () => {
        const has = await person({ password: 'already-hashed' });
        await expectRefused(await setPassword(has.accessToken), has.user, 409, 'PASSWORD_ALREADY_SET');
        const guarded = await person({ isTwoFactorEnabled: true });
        await expectRefused(await setPassword(guarded.accessToken), guarded.user, 409, 'AUTHENTICATOR_IN_USE');
    });

    it('refuses a short password', async () => {
        const { accessToken, user } = await person();
        const res = await setPassword(accessToken, { newPassword: 'short' });
        expect(res.status).toBe(400);
        expect((await stored(user.id)).password).toBe('');
    });
});
