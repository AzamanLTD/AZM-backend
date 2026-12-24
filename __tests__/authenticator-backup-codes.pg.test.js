// =============================================================================
// Backup codes for the authenticator, against real PostgreSQL and through the
// real routes: who can make them, where they open an account, and that one code
// opens one session however many requests send it at once.
// =============================================================================
'use strict';

const mockClaims = {};
jest.mock('firebase-admin/app', () => ({ getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async (token) => mockClaims[token] }) }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
delete process.env.FIREBASE_PROJECT_ID;
delete process.env.SSO_EXPECTED_AUD;

const express = require('express');
const request = require('supertest');
const speakeasy = require('speakeasy');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL && (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true')) {
    test('the backup code proofs need TEST_DATABASE_URL in CI', () => {
        throw new Error('TEST_DATABASE_URL is not set in CI, and a skipped suite must not pass.');
    });
}
const run = DB_URL ? describe : describe.skip;

run('authenticator backup codes (real PostgreSQL)', () => {
    const { PrismaClient } = require('@prisma/client');
    const { seedUser, TEST_PASSWORD } = require('./helpers/factories');
    const { signAccessToken } = require('../services/authTokenService');
    const { require2FA } = require('../middleware/require2FA');
    const { protect } = require('../middleware/authMiddleware');
    const seeded = [];
    let servers;
    let prisma;
    let app;

    const serve = (db) => {
        const server = express();
        server.set('prisma', db);
        server.use(express.json());
        server.use('/api/auth', require('../routes/authRoutes'));
        server.use('/api/security', require('../routes/securityRoutes'));
        server.post('/api/money', protect, require2FA(), (_req, res) => res.json({ success: true }));
        return server;
    };

    beforeAll(() => {
        // Three clients stand for three servers with connections of their own.
        servers = [1, 2, 3].map(() => new PrismaClient({ datasources: { db: { url: DB_URL } } }));
        [prisma] = servers;
        app = serve(prisma);
    });

    afterAll(async () => {
        const where = { userId: { in: seeded } };
        await prisma.authenticatorBackupCodes.deleteMany({ where });
        await prisma.totpStepClaim.deleteMany({ where });
        await prisma.notification.deleteMany({ where });
        await prisma.refreshToken.deleteMany({ where });
        await Promise.all(servers.map((s) => s.$disconnect()));
    });

    // An authenticator code for a step nobody has used yet, inside the accepted window.
    const person = async (over = {}) => {
        const secret = speakeasy.generateSecret({ length: 20 }).base32;
        const user = await seedUser(prisma, { isTwoFactorEnabled: true, twoFactorSecret: secret, availableBalance: 0, ...over });
        seeded.push(user.id);
        const auth = `Bearer ${signAccessToken(user)}`;
        let step = -1;
        const p = {
            user,
            code: () => { const time = Math.floor(Date.now() / 1000) + 30 * step; step += 1; return speakeasy.totp({ secret, encoding: 'base32', time }); },
            get: (path) => request(app).get(path).set('Authorization', auth),
            post: (path, body = {}) => request(app).post(path).set('Authorization', auth).send(body),
            login: (path, body = {}, on = app) => request(on).post(`/api/auth${path}`).send({ email: user.email, password: TEST_PASSWORD, ...body }),
            row: () => prisma.user.findUnique({ where: { id: user.id } }),
            sessions: () => prisma.refreshToken.count({ where: { userId: user.id } }),
            notices: async () => {
                await new Promise((r) => { setTimeout(r, 300); });
                return (await prisma.notification.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } })).map((n) => `${n.title}: ${n.body}`);
            },
        };
        p.make = async () => {
            const res = await p.post('/api/security/2fa/backup-codes', { token: p.code() });
            expect(res.status).toBe(201);
            return res.body.backupCodes;
        };
        return p;
    };

    test('a set is ten different codes, and the database holds none of them', async () => {
        const p = await person();
        const codes = await p.make();
        expect(new Set(codes).size).toBe(10);
        for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
        const stored = JSON.stringify(await prisma.authenticatorBackupCodes.findUnique({ where: { userId: p.user.id } }));
        for (const code of codes) for (const form of [code, code.replace('-', '')]) expect(stored).not.toContain(form);
        const status = await p.get('/api/security/2fa/backup-codes');
        expect(status.body).toEqual({ success: true, authenticatorOn: true, left: 10, total: 10, madeAt: expect.any(String) });
        expect(JSON.stringify(status.body)).not.toContain(codes[0]);
    });

    test.each(['/login', '/business-session/login', '/admin-session/login'])('one opens %s once, however it is typed', async (path) => {
        const p = await person({ role: 'ADMIN' });
        const [first, second] = await p.make();
        const opened = await p.login(path, { totpToken: ` ${first.toLowerCase().replace('-', ' ')} ` });
        expect([opened.status, opened.body.backupCodesLeft]).toEqual([200, 9]);
        const again = await p.login(path, { totpToken: first });
        expect([again.status, again.body.code]).toEqual([403, 'SSO_TOTP_DENIED']);
        expect((await p.login(path, { totpToken: second })).body.backupCodesLeft).toBe(8);
    });

    test.each([['google', '/sso'], ['apple', '/sso'], ['google', '/business-session/sso']])('one opens %s sign-in at %s once', async (provider, path) => {
        const p = await person({ password: '', [`${provider}Id`]: `uid-${provider}-${Date.now()}` });
        const uid = p.user[`${provider}Id`];
        mockClaims[uid] = { uid, email: p.user.email, email_verified: true, firebase: { sign_in_provider: `${provider}.com` } };
        const [code] = await p.make();
        const signIn = (totpToken) => request(app).post(`/api/auth${path}`).send({ idToken: uid, provider, totpToken });
        expect((await signIn(undefined)).body.code).toBe('SSO_TOTP_REQUIRED');
        const opened = await signIn(code);
        expect([opened.status, opened.body.backupCodesLeft]).toEqual([200, 9]);
        expect((await signIn(code)).body.code).toBe('SSO_TOTP_DENIED');
        // Wrong codes here lock the account too. One is counted already.
        for (let i = 0; i < 4; i += 1) expect((await signIn('AAAAA-AAAAA')).status).toBe(403);
        const locked = await signIn((await prisma.user.findUnique({ where: { id: p.user.id } })) && code);
        expect([locked.status, locked.body.code]).toEqual([423, 'SSO_LOCKED']);
    });

    test('thirty requests on three servers with one code open one session', async () => {
        const p = await person();
        const [code] = await p.make();
        const apps = servers.map(serve);
        const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => p.login('/login', { totpToken: code }, apps[i % 3])));
        expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
        expect(await p.sessions()).toBe(1);
        expect((await p.get('/api/security/2fa/backup-codes')).body.left).toBe(9);
    });

    test('different codes used at the same moment are each used up', async () => {
        const p = await person();
        const codes = await p.make();
        const answers = await Promise.all(codes.map((totpToken) => p.login('/login', { totpToken })));
        expect(answers.map((r) => r.status)).toEqual(Array(10).fill(200));
        expect(answers.map((r) => r.body.backupCodesLeft).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect((await p.get('/api/security/2fa/backup-codes')).body.left).toBe(0);
    });

    test('five wrong ones lock the account, for right codes too', async () => {
        const p = await person();
        const [code] = await p.make();
        for (let i = 0; i < 5; i += 1) expect((await p.login('/login', { totpToken: 'AAAAA-AAAAA' })).body.code).toBe('SSO_TOTP_DENIED');
        expect((await p.login('/login', { totpToken: code })).status).toBe(423);
        expect((await p.get('/api/security/2fa/backup-codes')).body.left).toBe(10);
        expect(await p.sessions()).toBe(0);
    });

    test('a wrong password spends none', async () => {
        const p = await person();
        const [code] = await p.make();
        expect((await p.login('/login', { password: 'Wrong-Horse-1!', totpToken: code })).status).toBe(401);
        expect((await p.login('/login', { totpToken: code })).status).toBe(200);
    });

    test('a new set ends the old one, and one account\'s codes open no other', async () => {
        const p = await person();
        const other = await person();
        const [old] = await p.make();
        const [fresh] = await p.make();
        expect((await p.login('/login', { totpToken: old })).status).toBe(403);
        await other.make();
        expect((await other.login('/login', { totpToken: fresh })).status).toBe(403);
        expect((await p.login('/login', { totpToken: fresh })).status).toBe(200);
    });

    test('turning the authenticator off, or setting up another, ends the codes', async () => {
        const p = await person();
        const [code] = await p.make();
        expect((await p.post('/api/security/2fa/disable', { token: p.code() })).status).toBe(200);
        expect((await p.get('/api/security/2fa/backup-codes')).body).toMatchObject({ authenticatorOn: false, left: 0 });
        const { body: { secret } } = await p.post('/api/security/2fa/setup');
        const token = speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + 30 });
        await prisma.totpStepClaim.deleteMany({ where: { userId: p.user.id } });
        expect((await p.post('/api/security/2fa/verify', { token })).body).toEqual({ success: true, message: '2FA verified and enabled successfully' });
        expect((await p.get('/api/security/2fa/backup-codes')).body).toMatchObject({ authenticatorOn: true, left: 0, madeAt: null });
        expect((await p.login('/login', { totpToken: code })).status).toBe(403);
    });

    test('turning the authenticator on gives the first set to a client that asks for it', async () => {
        const p = await person({ isTwoFactorEnabled: false, twoFactorSecret: null });
        const { body: { secret } } = await p.post('/api/security/2fa/setup');
        const at = (s) => speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + 30 * s });
        const on = await p.post('/api/security/2fa/verify', { token: at(-1), withBackupCodes: true });
        expect([on.status, on.body.backupCodes.length]).toEqual([200, 10]);
        // Sent again, it is still on, and the saved codes still work.
        expect((await p.post('/api/security/2fa/verify', { token: at(0), withBackupCodes: true })).body.backupCodes).toBeUndefined();
        expect((await p.login('/login', { totpToken: on.body.backupCodes[0] })).status).toBe(200);
    });

    test('making a set needs a fresh authenticator code, and wrong ones lock the account', async () => {
        const p = await person();
        const token = p.code();
        const make = (body) => p.post('/api/security/2fa/backup-codes', body);
        expect((await make({})).status).toBe(400);
        const { body: { backupCodes: [code] } } = await make({ token });
        expect((await make({ token })).body.code).toBe('TOTP_REPLAYED');
        expect((await make({ token: code })).status).toBe(400);
        for (let i = 0; i < 4; i += 1) expect((await make({ token: 'nope' })).status).toBe(400);
        expect((await make({ token: p.code() })).status).toBe(423);
        const off = await person({ isTwoFactorEnabled: false, twoFactorSecret: null });
        expect((await off.post('/api/security/2fa/backup-codes', { token: '123456' })).body.code).toBe('AUTHENTICATOR_OFF');
        expect((await request(app).post('/api/security/2fa/backup-codes').send({ token })).status).toBe(401);
    });

    test('they do not move money, turn the authenticator off or unlock the app', async () => {
        const p = await person();
        const [code] = await p.make();
        expect((await p.post('/api/money', { totpToken: code })).status).toBe(401);
        expect((await p.post('/api/security/2fa/disable', { token: code })).status).toBe(400);
        expect((await p.post('/api/security/app-unlock/totp/verify', { token: code, code })).status).toBeGreaterThanOrEqual(400);
        expect((await p.row()).isTwoFactorEnabled).toBe(true);
        expect((await p.get('/api/security/2fa/backup-codes')).body.left).toBe(10);
    });

    test('the person is told about a new set, each use, and when few are left', async () => {
        const p = await person();
        const codes = await p.make();
        for (const totpToken of codes.slice(0, 7)) expect((await p.login('/login', { totpToken })).status).toBe(200);
        const notices = await p.notices();
        expect(notices[0]).toMatch(/^New backup codes made: /);
        expect(notices.filter((n) => n.startsWith('A backup code was used'))).toHaveLength(7);
        expect(notices.some((n) => n.includes('You have 9 backup codes left.'))).toBe(true);
        expect(notices.some((n) => n.includes('You have only 3 backup codes left. Make new ones in Security.'))).toBe(true);
        for (const code of codes) expect(notices.join()).not.toContain(code);
    });
});
