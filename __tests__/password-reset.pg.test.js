// =============================================================================
// Password reset against real PostgreSQL and through the real routes: what is
// sent to whom, what the answers give away, what a proof can do and how often,
// and what is left of the account's sessions afterwards.
// =============================================================================
'use strict';

jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
const mockEmail = { provider: 'resend', send: jest.fn(async () => ({ success: true })) };
jest.mock('../services/emailService', () => mockEmail);
// The per-address limiter has tests of its own (auth-rate-limits, password-reset).
jest.mock('../middleware/rateLimitMiddleware', () => {
    const real = jest.requireActual('../middleware/rateLimitMiddleware');
    return { ...real, passwordResetLimiter: (_req, _res, next) => next() };
});

const express = require('express');
const request = require('supertest');
const speakeasy = require('speakeasy');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL && (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true')) {
    test('the password reset proofs need TEST_DATABASE_URL in CI', () => {
        throw new Error('TEST_DATABASE_URL is not set in CI, and a skipped suite must not pass.');
    });
}
const run = DB_URL ? describe : describe.skip;

const ASK = '/api/auth/password-reset';
const CONFIRM = '/api/auth/password-reset/confirm';
const NEW = 'a-new-password-1';

run('password reset (real PostgreSQL)', () => {
    const { PrismaClient } = require('@prisma/client');
    const { seedUser, TEST_PASSWORD } = require('./helpers/factories');
    const { hashPhone } = require('../services/identity/phoneHash');
    const { signAccessToken, issueRefreshToken, issueTokenPair, rotateRefreshToken, SessionsEndedError } = require('../services/authTokenService');
    const { makeBackupCodes } = require('../services/signIn/backupCodes');
    const { finishReset } = require('../services/signIn/passwordReset');
    const seeded = [];
    const closed = [];
    const saved = {};
    const ORIGINS = { PUBLIC_APP_URL: 'https://app.test', BUSINESS_PORTAL_URL: 'https://business.test', ADMIN_PORTAL_URL: 'https://admin.test' };
    let servers;
    let prisma;
    let app;
    let sms;

    const serve = (db) => {
        const server = express();
        server.set('prisma', db);
        server.set('smsService', sms);
        server.set('socketio', {
            to: () => ({ emit: () => {} }), emit: () => {},
            in: (room) => ({ disconnectSockets: () => { closed.push(room); }, fetchSockets: async () => [] }),
        });
        server.use(express.json());
        server.use('/api/auth', require('../routes/authRoutes'));
        return server;
    };

    beforeAll(() => {
        for (const [name, value] of Object.entries(ORIGINS)) { saved[name] = process.env[name]; process.env[name] = value; }
        sms = { unlockDeliverability: () => ({ available: true }), sendSMS: jest.fn(async () => ({ success: true })), allowCodeText: jest.fn(async () => {}) };
        // Three clients stand for three servers with connections of their own.
        servers = [1, 2, 3].map(() => new PrismaClient({ datasources: { db: { url: DB_URL } } }));
        [prisma] = servers;
        app = serve(prisma);
    });

    beforeEach(() => {
        mockEmail.provider = 'resend';
        mockEmail.send.mockReset().mockResolvedValue({ success: true });
        sms.sendSMS.mockReset().mockResolvedValue({ success: true });
        sms.allowCodeText.mockReset().mockResolvedValue(undefined);
        sms.unlockDeliverability = () => ({ available: true });
        closed.length = 0;
    });

    afterAll(async () => {
        const where = { userId: { in: seeded } };
        for (const table of ['passwordReset', 'authenticatorBackupCodes', 'totpStepClaim', 'notification', 'refreshToken']) await prisma[table].deleteMany({ where });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: seeded } } });
        await Promise.all(servers.map((s) => s.$disconnect()));
        for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    });

    let numbers = Math.floor(Math.random() * 9_000_000);
    const freshNumber = () => { numbers += 1; return `+23324${String(numbers).padStart(7, '0')}`; };
    const person = async (over = {}) => {
        const phoneNumber = freshNumber();
        const user = await seedUser(prisma, { phoneNumber, phoneHash: hashPhone(phoneNumber), phoneVerified: true, availableBalance: 0, ...over });
        seeded.push(user.id);
        return user;
    };
    const withAuthenticator = async (over = {}) => {
        const secret = speakeasy.generateSecret({ length: 20 }).base32;
        const user = await person({ isTwoFactorEnabled: true, twoFactorSecret: secret, ...over });
        return { user, code: () => speakeasy.totp({ secret, encoding: 'base32' }), backup: () => makeBackupCodes(prisma, { userId: user.id, secret }) };
    };
    const row = (user) => prisma.user.findUnique({ where: { id: user.id } });
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 400); });
    // The work after the answer has no signal of its own: wait for the message.
    const until = async (seen) => { for (let i = 0; i < 100; i += 1) { if (seen()) return; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('nothing was sent'); };
    const post = (path, body, on = app) => request(on).post(path).send(body);
    const mailTo = (user) => mockEmail.send.mock.calls.map(([m]) => m).filter((m) => m.to === user.email);
    const textsTo = (user) => sms.sendSMS.mock.calls.filter(([to]) => to === user.phoneNumber).map(([, text]) => text);
    // Lets the same account ask again without waiting a minute.
    const age = (user, minutes) => prisma.$executeRaw`UPDATE "PasswordReset" SET "createdAt" = "createdAt" - make_interval(mins => ${minutes}::int) WHERE "userId" = ${user.id}`;

    const link = async (user, place = 'app') => {
        // An earlier reset's own notice can arrive in between.
        const links = () => mailTo(user).map((m) => m.text.match(/(https:\S+)#(\S+)/)).filter(Boolean);
        const before = links().length;
        expect((await post(ASK, { channel: 'email', email: user.email, place })).status).toBe(202);
        await until(() => links().length > before);
        return links().at(-1);
    };
    const token = async (user, place) => (await link(user, place))[2];
    const text = async (user) => {
        const before = textsTo(user).length;
        const asked = await post(ASK, { channel: 'text', phoneNumber: user.phoneNumber });
        expect(asked.status).toBe(202);
        await until(() => textsTo(user).length > before);
        return { requestId: asked.body.requestId, code: textsTo(user).at(-1).match(/\b(\d{8})\b/)?.[1] };
    };
    const login = (user, password, on) => post('/api/auth/login', { email: user.email, password }, on);

    test('a link sets a new password once, ends every session, clears the lockout, and is recorded and told', async () => {
        const user = await person({ failedLoginAttempts: 5, lockedUntil: new Date(Date.now() + 600_000) });
        const { token: old } = await issueRefreshToken(prisma, user.id);
        const [, address, proof] = await link(user);
        expect(address).toBe('https://app.test/reset-password');

        const done = await post(CONFIRM, { token: proof, newPassword: NEW });
        expect([done.status, done.body.success]).toEqual([200, true]);
        expect(JSON.stringify(done.body)).not.toMatch(/token/i);
        expect(await row(user)).toMatchObject({ failedLoginAttempts: 0, lockedUntil: null, tokenVersion: user.tokenVersion + 1 });
        expect((await post('/api/auth/refresh', { refreshToken: old })).status).toBe(401);
        expect(closed).toEqual([`user_${user.id}`]);
        expect((await login(user, TEST_PASSWORD)).status).toBe(401);
        expect((await login(user, NEW)).status).toBe(200);

        const again = await post(CONFIRM, { token: proof, newPassword: 'another-password' });
        expect([again.status, again.body.code]).toEqual([400, 'RESET_INVALID']);

        await until(() => mailTo(user).length === 2 && textsTo(user).length === 1);
        expect(mailTo(user)[1].subject).toBe('Your Azaman password was changed');
        await settle();
        expect(await prisma.notification.count({ where: { userId: user.id, title: 'Your password was changed' } })).toBe(1);
        const [entry] = await prisma.auditLog.findMany({ where: { actorId: user.id, action: 'PASSWORD_RESET' } });
        expect(entry.metadata).toEqual({ proof: 'LINK', second: null });
    });

    test('each place gets a link to its own configured address, whatever the request says it is', async () => {
        const user = await person();
        for (const [place, origin] of [['business', 'https://business.test'], ['admin', 'https://admin.test'], ['https://evil.test', 'https://app.test']]) {
            const before = mailTo(user).length;
            await request(app).post(ASK).set({ Host: 'evil.test', Origin: 'https://evil.test', 'X-Forwarded-Host': 'evil.test' }).send({ channel: 'email', email: user.email, place });
            await until(() => mailTo(user).length > before);
            const { text: words, html } = mailTo(user).at(-1);
            expect(words).toContain(`${origin}/reset-password#`);
            expect(words + html).not.toContain('evil');
            await age(user, 2);
        }
    });

    test('a texted code sets a new password, and only digests are stored', async () => {
        const user = await person();
        const { requestId, code } = await text(user);
        const stored = JSON.stringify(await prisma.passwordReset.findMany({ where: { userId: user.id } }));
        for (const secret of [requestId, code, user.phoneNumber, user.email]) expect(stored).not.toContain(secret);
        expect(sms.allowCodeText).toHaveBeenCalledWith({ userId: user.id, phoneNumber: user.phoneNumber });
        const done = await post(CONFIRM, { requestId, code: `${code.slice(0, 4)} ${code.slice(4)}`, newPassword: NEW });
        expect(done.status).toBe(200);
        expect((await login(user, NEW)).status).toBe(200);
    });

    test('the answer is the same for an account, no account, and an account that cannot reset', async () => {
        const users = [await person(), await person({ password: '', googleId: `g-${Date.now()}` }), await person({ isDeleted: true }), await person({ banStatus: 'BANNED_INDEF' })];
        const byEmail = await Promise.all([...users.map((u) => u.email), `nobody-${Date.now()}@example.test`].map((email) => post(ASK, { channel: 'email', email })));
        const byText = await Promise.all([...users.map((u) => u.phoneNumber), freshNumber()].map((phoneNumber) => post(ASK, { channel: 'text', phoneNumber })));
        const seen = (res) => JSON.stringify([res.status, { ...res.body, requestId: res.body.requestId?.length }]);
        expect(new Set(byEmail.map(seen)).size).toBe(1);
        expect(new Set(byText.map(seen)).size).toBe(1);
        const guesses = await Promise.all(byText.map((res) => post(CONFIRM, { requestId: res.body.requestId, code: '00000000', newPassword: NEW })));
        expect(new Set(guesses.map((res) => JSON.stringify([res.status, res.body]))).size).toBe(1);
        await until(() => mailTo(users[1]).length === 1 && textsTo(users[1]).length === 1);
        await settle();
        expect(mailTo(users[1])[0].text).toContain('has no password. Sign in with Google instead.');
        expect(mailTo(users[1])[0].text).not.toContain('#');
        expect(textsTo(users[1])[0]).not.toMatch(/\d{6}/);
        for (const gone of users.slice(2)) expect(mailTo(gone).length + textsTo(gone).length).toBe(0);
    });

    test('a number that is not verified, or that two accounts hold, gets no text', async () => {
        const unverified = await person({ phoneVerified: false });
        const first = await person();
        await person({ phoneNumber: first.phoneNumber, phoneHash: first.phoneHash });
        await Promise.all([unverified, first].map((u) => post(ASK, { channel: 'text', phoneNumber: u.phoneNumber })));
        await settle();
        expect(sms.sendSMS).not.toHaveBeenCalled();
    });

    test('an account with the authenticator also gives a code, and a backup code works once', async () => {
        const { user, code, backup } = await withAuthenticator();
        const proof = await token(user);
        const asked = await post(CONFIRM, { token: proof, newPassword: NEW });
        expect([asked.status, asked.body.code]).toEqual([403, 'RESET_TOTP_REQUIRED']);
        const wrong = await post(CONFIRM, { token: proof, newPassword: NEW, totpToken: '000000' });
        expect([wrong.status, wrong.body.code]).toEqual([403, 'RESET_TOTP_DENIED']);
        expect(await row(user)).toMatchObject({ failedLoginAttempts: 1, password: user.password });
        expect((await post(CONFIRM, { token: proof, newPassword: NEW, totpToken: code() })).status).toBe(200);

        const [spare] = await backup();
        expect((await post(CONFIRM, { token: await token(user), newPassword: NEW, totpToken: spare })).status).toBe(200);
        expect((await post(CONFIRM, { token: await token(user), newPassword: NEW, totpToken: spare })).body.code).toBe('RESET_TOTP_DENIED');
    });

    test('a wrong texted code never says that an authenticator is in use', async () => {
        const { user } = await withAuthenticator();
        const { requestId, code } = await text(user);
        const wrong = String((Number(code) + 1) % 10 ** 8).padStart(8, '0');
        expect((await post(CONFIRM, { requestId, code: wrong, newPassword: NEW })).body.code).toBe('RESET_INVALID');
        expect((await post(CONFIRM, { requestId, code, newPassword: NEW })).body.code).toBe('RESET_TOTP_REQUIRED');
    });

    test('an admin account is never reset by a text alone', async () => {
        const plain = await person({ role: 'ADMIN' });
        expect((await text(plain)).code).toBeUndefined();
        expect(textsTo(plain)[0]).toContain('cannot be reset by text alone');

        // Made an admin, or losing the authenticator, after the text was sent.
        const promoted = await person();
        const early = await text(promoted);
        await prisma.user.update({ where: { id: promoted.id }, data: { role: 'ADMIN' } });
        expect((await post(CONFIRM, { ...early, newPassword: NEW })).body.code).toBe('RESET_INVALID');

        const { user, code } = await withAuthenticator({ role: 'ADMIN' });
        const sent = await text(user);
        expect((await post(CONFIRM, { ...sent, newPassword: NEW })).body.code).toBe('RESET_TOTP_REQUIRED');
        expect((await post(CONFIRM, { ...sent, newPassword: NEW, totpToken: code() })).status).toBe(200);
        expect((await post(CONFIRM, { token: await token(plain, 'admin'), newPassword: NEW })).status).toBe(200);
    });

    test('five tries end a code, also when they arrive together', async () => {
        const user = await person();
        const { requestId, code } = await text(user);
        const wrong = Array.from({ length: 12 }, (_, i) => String((Number(code) + 1 + i) % 10 ** 8).padStart(8, '0'));
        await Promise.all(wrong.map((guess, i) => post(CONFIRM, { requestId, code: guess, newPassword: NEW }, serve(servers[i % 3]))));
        expect((await prisma.passwordReset.findFirst({ where: { userId: user.id } })).attempts).toBe(5);
        expect((await post(CONFIRM, { requestId, code, newPassword: NEW })).body.code).toBe('RESET_INVALID');
        expect((await row(user)).password).toBe(user.password);
    });

    test('a password that is too short does not cost a try', async () => {
        const user = await person();
        const proof = await token(user);
        for (const newPassword of ['short', undefined, 'x'.repeat(1025), ['longenough']]) {
            expect((await post(CONFIRM, { token: proof, newPassword })).body.code).toBe('PASSWORD_INVALID');
        }
        expect((await prisma.passwordReset.findFirst({ where: { userId: user.id } })).attempts).toBe(0);
    });

    test.each([
        ['time runs out', (user) => prisma.passwordReset.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1000) } })],
        ['the email changes', (user) => prisma.user.update({ where: { id: user.id }, data: { email: `moved-${user.email}` } })],
        ['the password is changed another way', (user) => prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } })],
        ['the account closes', (user) => prisma.user.update({ where: { id: user.id }, data: { isDeleted: true } })],
    ])('a link ends when %s', async (_when, happen) => {
        const user = await person();
        const proof = await token(user);
        await happen(user);
        expect((await post(CONFIRM, { token: proof, newPassword: NEW })).body.code).toBe('RESET_INVALID');
        expect((await row(user)).password).toBe(user.password);
    });

    test('a link is not a request and a request is not a link', async () => {
        const user = await person();
        const { requestId } = await text(user);
        expect((await post(CONFIRM, { token: requestId, newPassword: NEW })).body.code).toBe('RESET_INVALID');
        const proof = await token(user);
        expect((await post(CONFIRM, { requestId: proof, code: '', newPassword: NEW })).body.code).toBe('RESET_INVALID');
        for (const odd of [{ token: { not: '' } }, { token: '' }, { requestId: ['x'] }, {}]) {
            expect((await post(CONFIRM, { ...odd, newPassword: NEW })).body.code).toBe('RESET_INVALID');
        }
        expect((await row(user)).password).toBe(user.password);
    });

    test('one account is sent one message a minute, five an hour and ten a day, and the answer never changes', async () => {
        const user = await person();
        const answers = await Promise.all(Array.from({ length: 9 }, (_, i) => post(ASK, { channel: 'email', email: user.email }, serve(servers[i % 3]))));
        expect(new Set(answers.map((r) => JSON.stringify([r.status, r.body]))).size).toBe(1);
        await until(() => mailTo(user).length > 0);
        await settle();
        expect(mailTo(user)).toHaveLength(1);
        for (let i = 0; i < 4; i += 1) { await age(user, 2); await link(user); }
        await age(user, 2);
        await post(ASK, { channel: 'email', email: user.email });
        await settle();
        expect(mailTo(user)).toHaveLength(5);
        await age(user, 60);
        for (let i = 0; i < 5; i += 1) { await link(user); await age(user, 2); }
        await age(user, 60);
        await post(ASK, { channel: 'email', email: user.email });
        await settle();
        expect(mailTo(user)).toHaveLength(10);
        await age(user, 24 * 60);
        await link(user);
        expect(await prisma.passwordReset.count({ where: { userId: user.id } })).toBe(1);
    });

    test('asking again leaves an earlier link working until one of them is used', async () => {
        const user = await person();
        const first = await token(user);
        await age(user, 2);
        const second = await token(user);
        expect((await post(CONFIRM, { token: first, newPassword: NEW })).status).toBe(200);
        expect((await post(CONFIRM, { token: second, newPassword: 'another-password' })).body.code).toBe('RESET_INVALID');
    });

    test('a message that could not be sent does not count', async () => {
        const user = await person();
        mockEmail.send.mockRejectedValueOnce(new Error('provider down'));
        expect((await post(ASK, { channel: 'email', email: user.email })).status).toBe(202);
        await until(() => mailTo(user).length === 1);
        await settle();
        expect(await prisma.passwordReset.count({ where: { userId: user.id } })).toBe(0);
        await link(user);
    });

    test('of thirty simultaneous requests with one link, on three servers, one sets the password', async () => {
        const user = await person();
        const proof = await token(user);
        await prisma.passwordReset.updateMany({ where: { userId: user.id }, data: { attempts: -30 } });
        const apps = servers.map(serve);
        const all = await Promise.all(Array.from({ length: 30 }, (_, i) => post(CONFIRM, { token: proof, newPassword: `password-number-${i}` }, apps[i % 3])));
        const won = all.map((r, i) => [r.status, i]).filter(([status]) => status === 200);
        expect(won).toHaveLength(1);
        expect(new Set(all.map((r) => r.status))).toEqual(new Set([200, 400]));
        expect((await login(user, `password-number-${won[0][1]}`)).status).toBe(200);
        expect((await row(user)).tokenVersion).toBe(user.tokenVersion + 1);
        expect(await prisma.auditLog.count({ where: { actorId: user.id, action: 'PASSWORD_RESET' } })).toBe(1);
    });

    test('no session opened or renewed while the password is reset is left alive', async () => {
        for (let round = 0; round < 4; round += 1) {
            const user = await person();
            const { token: held } = await issueRefreshToken(prisma, user.id);
            const proof = await token(user);
            const others = Array.from({ length: 6 }, (_, i) => () => login(user, TEST_PASSWORD, serve(servers[i % 3])));
            others.push(() => rotateRefreshToken(servers[1], held));
            const [reset] = await Promise.all([post(CONFIRM, { token: proof, newPassword: NEW }), ...others.map((go) => go())]);
            expect(reset.status).toBe(200);
            const live = await prisma.refreshToken.findMany({ where: { userId: user.id, revokedAt: null } });
            expect(live).toEqual([]);
        }
    });

    test('a session issued behind a reset that has not committed yet is taken back', async () => {
        const user = await person();
        let issuing;
        await prisma.$transaction(async (tx) => {
            await tx.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
            await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
            // Read before the reset: the version is the old one, and the tokens
            // above were ended before this one was written.
            issuing = issueTokenPair(servers[1], user).then(() => 'opened', (err) => err);
            await new Promise((resolve) => { setTimeout(resolve, 500); });
        }, { timeout: 20_000 });
        expect(await issuing).toBeInstanceOf(SessionsEndedError);
        expect(await prisma.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    });

    test('a reset that cannot finish changes nothing', async () => {
        const user = await person();
        const { token: held } = await issueRefreshToken(prisma, user.id);
        const proof = await token(user);
        const broken = prisma.$extends({ query: { auditLog: { create: async () => { throw new Error('no audit'); } } } });
        const stub = { get: (name) => (name === 'prisma' ? broken : app.get(name)) };
        await expect(finishReset(stub, { token: proof, newPassword: NEW })).rejects.toThrow('no audit');
        expect(await row(user)).toMatchObject({ password: user.password, tokenVersion: user.tokenVersion });
        expect((await prisma.refreshToken.findUnique({ where: { id: held } })).revokedAt).toBeNull();
        expect(closed).toEqual([]);
        expect((await post(CONFIRM, { token: proof, newPassword: NEW })).status).toBe(200);
        expect(signAccessToken(await row(user))).toBeTruthy();
    });

    test('an old access token stops working after a reset', async () => {
        const user = await person();
        const access = signAccessToken(user);
        const me = () => request(app).get(`/api/auth/me/${user.id}`).set('Authorization', `Bearer ${access}`);
        expect((await me()).status).toBe(200);
        await post(CONFIRM, { token: await token(user), newPassword: NEW });
        expect((await me()).status).toBe(401);
    });
});
