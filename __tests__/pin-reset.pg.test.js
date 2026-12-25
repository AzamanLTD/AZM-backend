// =============================================================================
// Forgotten PIN against real PostgreSQL and through the real routes: what is
// sent to whom, what a link or a fresh Google sign-in can do and how often, and
// what is left afterwards.
// =============================================================================
'use strict';

const mockEmail = { provider: 'resend', send: jest.fn(async () => ({ success: true })) };
jest.mock('../services/emailService', () => mockEmail);
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
const mockVerify = jest.fn();
jest.mock('firebase-admin/app', () => ({ getApps: () => [{}] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: mockVerify }) }));
jest.mock('../middleware/rateLimitMiddleware', () => {
    const real = jest.requireActual('../middleware/rateLimitMiddleware');
    return { ...real, passwordResetLimiter: (_req, _res, next) => next() };
});
let mockSignedIn = null;
jest.mock('../middleware/authMiddleware', () => ({ ...jest.requireActual('../middleware/authMiddleware'), protect: (req, _res, next) => { req.user = { id: mockSignedIn }; next(); } }));

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const speakeasy = require('speakeasy');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL && (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true')) {
    test('the forgotten PIN proofs need TEST_DATABASE_URL in CI', () => {
        throw new Error('TEST_DATABASE_URL is not set in CI, and a skipped suite must not pass.');
    });
}
const run = DB_URL ? describe : describe.skip;

const ASK = '/api/auth/pin-reset';
const CONFIRM = '/api/auth/pin-reset/confirm';
const PROVIDER = '/api/security/pin/reset';

run('forgotten PIN (real PostgreSQL)', () => {
    const { PrismaClient } = require('@prisma/client');
    const { seedUser } = require('./helpers/factories');
    const { AttemptLimitStore } = require('../services/attemptLimitStore');
    const seeded = [];
    const saved = process.env.PUBLIC_APP_URL;
    let prisma;
    let app;
    let sms;

    beforeAll(() => {
        process.env.PUBLIC_APP_URL = 'https://app.test';
        prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
        // The budgets live in the database, as on a server without Redis.
        sms = { isProduction: true, _codeStore: { prisma }, sendSMS: jest.fn(), unlockDeliverability: () => ({ available: true }) };
        app = express();
        app.set('prisma', prisma);
        app.set('smsService', sms);
        app.use(express.json());
        app.use('/api/auth', require('../routes/authRoutes'));
        app.use('/api/security', require('../routes/securityRoutes'));
    });
    beforeEach(() => { mockEmail.send.mockReset().mockResolvedValue({ success: true }); mockVerify.mockReset(); });
    afterAll(async () => {
        const where = { userId: { in: seeded } };
        for (const table of ['passwordReset', 'authenticatorBackupCodes', 'totpStepClaim', 'notification', 'refreshToken']) await prisma[table].deleteMany({ where });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: seeded } } });
        for (const id of seeded) await prisma.$executeRaw`DELETE FROM "AttemptLimit" WHERE "key" LIKE ${`appunlock:%:${id}`}`;
        await prisma.$disconnect();
        if (saved === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = saved;
        expect(sms.sendSMS).not.toHaveBeenCalled();
    });

    const person = async (over = {}) => {
        const user = await seedUser(prisma, { pinHash: await bcrypt.hash('1234', 4), availableBalance: 0, ...over });
        seeded.push(user.id);
        return user;
    };
    const withAuthenticator = async (over = {}) => {
        const secret = speakeasy.generateSecret({ length: 20 }).base32;
        return { user: await person({ isTwoFactorEnabled: true, twoFactorSecret: secret, ...over }), code: () => speakeasy.totp({ secret, encoding: 'base32' }) };
    };
    const row = (user) => prisma.user.findUnique({ where: { id: user.id } });
    const post = (path, body) => request(app).post(path).send(body);
    const as = (user, path, body) => { mockSignedIn = user.id; return post(path, body); };
    const unlock = (user, pin) => as(user, '/api/security/app-unlock/pin/verify', { pin });
    const until = async (seen) => { for (let i = 0; i < 100; i += 1) { if (await seen()) return; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('it did not happen'); };
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 400); });
    const mailTo = (user) => mockEmail.send.mock.calls.map(([m]) => m).filter((m) => m.to === user.email);
    const links = (user) => mailTo(user).map((m) => m.text.match(/https:\S+\/reset-pin#(\S+)/)?.[1]).filter(Boolean);
    const age = (user, minutes) => prisma.$executeRaw`UPDATE "PasswordReset" SET "createdAt" = "createdAt" - make_interval(mins => ${minutes}::int) WHERE "userId" = ${user.id}`;
    const token = async (user) => {
        const before = links(user).length;
        await age(user, 2);
        expect((await post(ASK, { email: user.email })).status).toBe(202);
        await until(() => links(user).length > before);
        return links(user).at(-1);
    };
    const google = (uid, over = {}) => mockVerify.mockResolvedValue({ uid, auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: 'google.com' }, ...over });

    test('a link sets a new PIN once, ends the lockout and every other link, keeps the sessions, and is recorded and told', async () => {
        const user = await person();
        for (let i = 0; i < 6; i += 1) await unlock(user, '5555');
        expect((await unlock(user, '1234')).body.code).toBe('PIN_LOCKED');
        const [first, second] = [await token(user), await token(user)];
        const kept = JSON.stringify(await prisma.passwordReset.findMany({ where: { userId: user.id } }));
        expect(kept).not.toContain(first);
        expect(kept).not.toContain(user.email);

        const done = await post(CONFIRM, { token: second, newPin: '2749' });
        expect([done.status, done.body.success]).toEqual([200, true]);
        expect((await unlock(user, '1234')).body.code).toBe('PIN_INVALID');
        expect((await unlock(user, '2749')).status).toBe(200);
        for (const used of [first, second]) expect((await post(CONFIRM, { token: used, newPin: '8351' })).body.code).toBe('RESET_INVALID');
        expect((await row(user)).tokenVersion).toBe(user.tokenVersion);
        expect(await prisma.auditLog.findMany({ where: { actorId: user.id, action: 'PIN_RESET' } })).toEqual([expect.objectContaining({ metadata: { proof: 'EMAIL_LINK', second: null } })]);
        await until(() => prisma.notification.count({ where: { userId: user.id, title: 'A new PIN was set' } }));
        await until(() => mailTo(user).some((m) => m.subject === 'A new Azaman PIN was set'));
    });

    test('the answer is the same whether or not there is an account, and one without a PIN is told so by email', async () => {
        const [known, none] = [await person(), await person({ pinHash: null })];
        const answers = await Promise.all([known.email, none.email, 'nobody-at-all@example.test'].map((email) => post(ASK, { email })));
        expect(new Set(answers.map((a) => JSON.stringify([a.status, a.body]))).size).toBe(1);
        await until(() => mailTo(known).length && mailTo(none).length);
        expect(links(none)).toEqual([]);
        expect(mailTo(none)[0].text).toContain('has no PIN yet');
        expect(mockEmail.send).toHaveBeenCalledTimes(2);
    });

    test('a link dies after fifteen minutes, five tries, a PIN set another way, a new address or a sign-out everywhere', async () => {
        const dead = async (change) => {
            const user = await person();
            const proof = await token(user);
            await change(user, proof);
            expect((await post(CONFIRM, { token: proof, newPin: '2749' })).body.code).toBe('RESET_INVALID');
        };
        await dead(async (user) => {
            const [held] = await prisma.passwordReset.findMany({ where: { userId: user.id } });
            expect(Math.round((held.expiresAt - held.createdAt) / 60_000)).toBe(15);
            await prisma.passwordReset.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1) } });
        });
        await dead((user) => prisma.passwordReset.updateMany({ where: { userId: user.id }, data: { attempts: 5 } }));
        await dead(async (user) => expect((await as(user, '/api/security/pin/set', { pin: '8351', currentPin: '1234' })).status).toBe(200));
        await dead((user) => prisma.user.update({ where: { id: user.id }, data: { email: `moved-${user.id}@example.test` } }));
        await dead((user) => prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } }));
    });

    test('a PIN link cannot set a password, and a password link cannot set a PIN', async () => {
        const user = await person();
        const pinProof = await token(user);
        expect((await post('/api/auth/password-reset/confirm', { token: pinProof, newPassword: 'a-new-password-1' })).body.code).toBe('RESET_INVALID');
        expect((await post('/api/auth/password-reset', { channel: 'email', email: user.email })).status).toBe(202);
        const passwordLink = () => mailTo(user).map((m) => m.text.match(/reset-password#(\S+)/)?.[1]).find(Boolean);
        await until(passwordLink);
        expect((await post(CONFIRM, { token: passwordLink(), newPin: '2749' })).body.code).toBe('RESET_INVALID');
        expect((await post(CONFIRM, { token: pinProof, newPin: '2749' })).status).toBe(200);
    });

    test('of ten simultaneous uses of one link, one sets the PIN', async () => {
        const user = await person();
        const proof = await token(user);
        await prisma.passwordReset.updateMany({ where: { userId: user.id }, data: { attempts: -10 } });
        const all = await Promise.all(Array.from({ length: 10 }, (_, i) => post(CONFIRM, { token: proof, newPin: `27${49 + i}` })));
        expect(all.filter((r) => r.status === 200)).toHaveLength(1);
        expect(await prisma.auditLog.count({ where: { actorId: user.id, action: 'PIN_RESET' } })).toBe(1);
    });

    test('an account with an authenticator gives that code too, on both ways', async () => {
        const { user, code } = await withAuthenticator({ googleId: 'g-second' });
        const proof = await token(user);
        expect((await post(CONFIRM, { token: proof, newPin: '2749' })).body.code).toBe('RESET_TOTP_REQUIRED');
        expect((await post(CONFIRM, { token: proof, newPin: '2749', totpToken: '000000' })).body.code).toBe('RESET_TOTP_DENIED');
        expect((await post(CONFIRM, { token: proof, newPin: '2749', totpToken: code() })).status).toBe(200);

        google('g-second');
        const by = (totpToken) => as(user, PROVIDER, { provider: 'google', idToken: 't', newPin: '8351', totpToken });
        expect((await by()).body.code).toBe('RESET_TOTP_REQUIRED');
        for (let i = 0; i < 5; i += 1) expect((await by('000000')).body.code).toBe('RESET_TOTP_DENIED');
        expect([(await by('000000')).status, (await by(code())).body.code]).toEqual([429, 'TOTP_LOCKED']);
        expect((await unlock(user, '2749')).status).toBe(200);
    });

    test('a fresh Google sign-in of the same account sets a new PIN at once and ends the lockout', async () => {
        const user = await person({ googleId: 'g-same' });
        for (let i = 0; i < 6; i += 1) await unlock(user, '5555');
        google('g-same');
        const res = await as(user, PROVIDER, { provider: 'google', idToken: 't', newPin: '2749' });
        expect(res.body).toEqual({ success: true, message: 'Your new PIN is set.' });
        expect((await unlock(user, '2749')).status).toBe(200);
        expect(await new AttemptLimitStore(prisma).used(`appunlock:pin:attempts:${user.id}`)).toBe(0);
        await until(() => prisma.notification.count({ where: { userId: user.id, title: 'A new PIN was set' } }));
    });

    test('another person\'s Google sign-in, an old one, or one not linked is refused', async () => {
        const user = await person({ googleId: 'g-mine' });
        const by = (provider = 'google') => as(user, PROVIDER, { provider, idToken: 't', newPin: '2749' });
        google('g-somebody-else');
        expect((await by()).body.code).toBe('REAUTH_FAILED');
        google('g-mine', { auth_time: Math.floor(Date.now() / 1000) - 301 });
        expect((await by()).body.code).toBe('REAUTH_STALE');
        expect((await by('apple')).body.code).toBe('REAUTH_FAILED');
        expect((await by('password')).body.code).toBe('REAUTH_REQUIRED');
        expect((await row(user)).pinHash).toBe(user.pinHash);
        await settle();
        expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0);
    });

    test('an email that could not be sent does not count against the person', async () => {
        const user = await person();
        mockEmail.send.mockRejectedValueOnce(new Error('down'));
        await post(ASK, { email: user.email });
        await until(async () => mockEmail.send.mock.calls.length === 1);
        await settle();
        expect(await prisma.passwordReset.count({ where: { userId: user.id } })).toBe(0);
        expect(await token(user)).toMatch(/^[\w-]{43}$/);
    });
});
