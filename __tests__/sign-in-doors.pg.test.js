/**
 * Where somebody signed in decides what they may do, and the gravest acts of
 * the admin portal ask once more who is at the keyboard. Over HTTP on real
 * PostgreSQL, with the real sign-in, sessions and guards.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

run('sign-in doors (real PostgreSQL)', () => {
    const bcrypt = require('bcryptjs');
    const express = require('express');
    const jwt = require('jsonwebtoken');
    const request = require('supertest');
    const speakeasy = require('speakeasy');
    const TAG = 'sign-in-doors';
    const PASSWORD = 'correct horse';
    const BROWSER = { 'X-Auth-Client': 'business-portal' };
    let db;
    let app;
    let hash;
    let seq = 0;
    let admin;
    let member;

    const person = (over = {}) => {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: hash, ...over } });
    };
    const cookieOf = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const claims = (res) => jwt.decode(res.body.accessToken);
    const signIn = (path, user) => request(app).post(`/api/auth${path}`).set(BROWSER).send({ email: user.email, password: PASSWORD });
    const as = (token, method, url, body, headers = {}) => {
        const req = request(app)[method](url).set('Authorization', `Bearer ${token}`).set(headers);
        return body === undefined ? req : req.send(body);
    };
    const cleanup = async () => {
        const ids = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        const among = { in: ids };
        await db.auditLog.deleteMany({ where: { actorId: among } });
        await db.businessProfile.deleteMany({ where: { userId: among } });
        await db.refreshToken.deleteMany({ where: { userId: among } });
        await db.user.deleteMany({ where: { id: among } });
    };

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32);
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-the-doors';
        const { PrismaClient } = require('@prisma/client');
        db = new PrismaClient();
        hash = await bcrypt.hash(PASSWORD, 4);
        app = express();
        app.set('prisma', db);
        app.set('socketio', { to: () => ({ emit: () => {} }) });
        app.set('notificationService', { sendNotification: async () => {} });
        app.use(express.json());
        app.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        app.get('/scope', (req, res) => res.json({ scope: req.adminBusinessScope?.businessProfileId ?? null, role: req.user?.role ?? null }));
        app.use('/api/auth', require('../routes/authRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
    });
    beforeEach(async () => {
        await cleanup();
        admin = await person({ role: 'ADMIN' });
        member = await person();
    });
    afterAll(async () => { if (db) { await cleanup(); await db.$disconnect(); } });

    describe('the app', () => {
        test('an administrator who signs in to the app is an ordinary person there', async () => {
            const res = await signIn('/login', admin);
            expect(res.status).toBe(200);
            expect(claims(res)).toMatchObject({ role: 'ADMIN', door: 'APP' });
            expect((await as(res.body.accessToken, 'get', '/api/admin/users')).status).toBe(403);
            expect((await as(res.body.accessToken, 'get', '/api/admin/me/permissions')).status).toBe(403);
        });

        test('renewing the app sign-in keeps it the app’s', async () => {
            const res = await signIn('/login', admin);
            const again = await request(app).post('/api/auth/refresh').send({ refreshToken: res.body.refreshToken });
            expect(again.status).toBe(200);
            expect(claims(again).door).toBe('APP');
        });

        test('naming a door in the request gives nothing', async () => {
            const res = await request(app).post('/api/auth/login').send({ email: admin.email, password: PASSWORD, door: 'ADMIN', sessionDoor: 'ADMIN' });
            expect(claims(res).door).toBe('APP');
        });

        test('it looks into nobody’s business', async () => {
            const shop = await db.businessProfile.create({ data: { userId: member.id, bizId: `BIZ-SD-${Date.now()}`, businessName: 'Door Shop', category: 'RETAIL' } });
            const header = { 'x-admin-business-id': shop.id };
            const inApp = (await signIn('/login', admin)).body.accessToken;
            const inPortal = (await signIn('/business-session/login', admin)).body.accessToken;
            expect((await as(inApp, 'get', '/scope', undefined, header)).body).toEqual({ scope: null, role: 'USER' });
            expect((await as(inPortal, 'get', '/scope', undefined, header)).body).toEqual({ scope: shop.id, role: 'ADMIN' });
        });

        test('nobody else’s token says anything about a door', async () => {
            expect(claims(await signIn('/login', member))).not.toHaveProperty('door');
            expect(claims(await signIn('/business-session/login', member))).not.toHaveProperty('door');
        });

        test('a live connection from the app is an ordinary person’s', async () => {
            const { createSocketAuthMiddleware } = require('../src/sockets/socketAuth');
            const socketFor = async (token) => {
                const socket = { handshake: { auth: { token } } };
                await new Promise((resolve, reject) => { createSocketAuthMiddleware(process.env.JWT_SECRET, db)(socket, (e) => (e ? reject(e) : resolve())); });
                return socket.user;
            };
            expect(await socketFor((await signIn('/login', admin)).body.accessToken)).toMatchObject({ id: admin.id, role: 'USER', adminDoorClosed: true });
            expect((await socketFor((await signIn('/admin-session/login', admin)).body.accessToken)).role).toBe('ADMIN');
        });
    });

    describe('the portals', () => {
        test('the admin portal’s own sign-in carries the power, and keeps it when renewed', async () => {
            const res = await signIn('/admin-session/login', admin);
            expect(claims(res).door).toBe('ADMIN');
            expect((await as(res.body.accessToken, 'get', '/api/admin/me/permissions')).status).toBe(200);
            const again = await request(app).post('/api/auth/admin-session').set('Cookie', cookieOf(res));
            expect(again.status).toBe(200);
            expect(claims(again).door).toBe('ADMIN');
            expect((await as(again.body.accessToken, 'get', '/api/admin/me/permissions')).status).toBe(200);
        });

        test('a sign-in from the app opens neither portal', async () => {
            const { refreshToken } = (await signIn('/login', admin)).body;
            const res = await request(app).post('/api/auth/admin-session').set('Cookie', `azm_admin_refresh=${refreshToken}`);
            expect(res.status).toBe(401);
            expect(res.body.code).toBe('REFRESH_INVALID');
            expect(res.body).not.toHaveProperty('accessToken');

            const other = (await signIn('/login', admin)).body.refreshToken;
            const business = await request(app).post('/api/auth/business-session').send({ refreshToken: other });
            expect(business.status).toBe(401);
            expect(await db.refreshToken.count({ where: { userId: admin.id, revokedAt: null } })).toBe(0);
        });

        test('a member still brings a sign-in to the business portal', async () => {
            const { refreshToken } = (await signIn('/login', member)).body;
            expect((await request(app).post('/api/auth/business-session').send({ refreshToken })).status).toBe(200);
        });

        test('signing out the other devices keeps the door', async () => {
            const res = await signIn('/admin-session/login', admin);
            app.use('/api/security', require('../routes/securityRoutes'));
            const out = await as(res.body.accessToken, 'post', '/api/security/sessions/revoke-others', {});
            expect([out.status, claims(out).door]).toEqual([200, 'ADMIN']);
        });
    });

    describe('is it really you', () => {
        const ban = (token, headers) => as(token, 'post', `/api/admin/users/${member.id}/ban`, { action: 'BAN_24H', reason: 'Testing the question' }, headers);
        const prove = (token, body) => as(token, 'post', '/api/auth/admin-session/proof', body);
        const inPortal = async () => (await signIn('/admin-session/login', admin)).body.accessToken;

        test('a grave act asks first, says how this account can answer, and changes nothing', async () => {
            const res = await ban(await inPortal());
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ code: 'ADMIN_PROOF_REQUIRED', ways: ['password'] });
            expect((await db.user.findUnique({ where: { id: member.id } })).banStatus).toBe('ACTIVE');
        });

        test('the right password opens it for a quarter of an hour, a wrong one does not', async () => {
            const token = await inPortal();
            const wrong = await prove(token, { password: 'not it' });
            expect([wrong.status, wrong.body.code]).toEqual([401, 'PASSWORD_INVALID']);
            const right = await prove(token, { password: PASSWORD });
            expect(right.status).toBe(200);
            const left = new Date(right.body.until) - Date.now();
            expect(left).toBeGreaterThan(14 * 60_000);
            expect(left).toBeLessThanOrEqual(15 * 60_000);
            const done = await ban(token, { 'X-Admin-Proof': right.body.proof });
            expect(done.status).toBe(200);
            expect((await db.user.findUnique({ where: { id: member.id } })).banStatus).toBe('BANNED_24H');
        });

        test('an account with an authenticator answers with its code only', async () => {
            const secret = speakeasy.generateSecret().base32;
            const token = await inPortal();
            await db.user.update({ where: { id: admin.id }, data: { isTwoFactorEnabled: true, twoFactorSecret: secret } });
            expect((await ban(token)).body.ways).toEqual(['code']);
            expect((await prove(token, { password: PASSWORD })).body.code).toBe('2FA_REQUIRED');
            const code = speakeasy.totp({ secret, encoding: 'base32' });
            expect((await prove(token, { totpToken: code })).status).toBe(200);
            // The same code never answers twice.
            expect((await prove(token, { totpToken: code })).status).not.toBe(200);
        });

        test('an account with only Google is told so, and is not locked out', async () => {
            const token = await inPortal();
            await db.user.update({ where: { id: admin.id }, data: { password: '', googleId: `g-${TAG}-${Date.now()}` } });
            expect((await ban(token)).body.ways).toEqual(['google']);
            const res = await prove(token, {});
            expect([res.status, res.body.code]).toEqual([401, 'PROOF_REQUIRED']);
        });

        test('the note is one person’s, ends with their sessions, and signs nobody in', async () => {
            const token = await inPortal();
            const { proof } = (await prove(token, { password: PASSWORD })).body;
            const second = await person({ role: 'ADMIN' });
            const theirs = (await signIn('/admin-session/login', second)).body.accessToken;
            expect((await ban(theirs, { 'X-Admin-Proof': proof })).status).toBe(403);
            expect((await as(proof, 'get', '/api/admin/users')).status).toBe(401);
            expect((await ban(token, { 'X-Admin-Proof': token })).status).toBe(403);

            await db.user.update({ where: { id: admin.id }, data: { tokenVersion: { increment: 1 } } });
            const fresh = await inPortal();
            expect((await ban(fresh, { 'X-Admin-Proof': proof })).body.code).toBe('ADMIN_PROOF_REQUIRED');
        });

        test('only the admin portal’s sign-in may ask for one', async () => {
            const right = { password: PASSWORD };
            expect((await prove((await signIn('/login', admin)).body.accessToken, right)).status).toBe(403);
            expect((await prove((await signIn('/business-session/login', admin)).body.accessToken, right)).status).toBe(403);
            expect((await prove((await signIn('/login', member)).body.accessToken, right)).status).toBe(403);
        });
    });
});
