// =============================================================================
// Signing in with the PIN against real PostgreSQL and through the real routes:
// how a phone becomes known, what it can do, what ends that, and what a phone
// nobody knows can learn or open.
// =============================================================================
'use strict';

const mockEmail = { provider: 'resend', send: jest.fn(async () => ({ success: true })) };
jest.mock('../services/emailService', () => mockEmail);
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
// The per-address limits have a test of their own (pin-sign-in.test.js).
jest.mock('../middleware/rateLimitMiddleware', () => {
    const real = jest.requireActual('../middleware/rateLimitMiddleware');
    const pass = (_req, _res, next) => next();
    return { ...real, passwordResetLimiter: pass, pinSignInLimiter: pass };
});

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const speakeasy = require('speakeasy');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL && (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true')) {
    test('the PIN sign-in proofs need TEST_DATABASE_URL in CI', () => {
        throw new Error('TEST_DATABASE_URL is not set in CI, and a skipped suite must not pass.');
    });
}
const run = DB_URL ? describe : describe.skip;

const PIN = '2749';

run('signing in with the PIN (real PostgreSQL)', () => {
    const { PrismaClient } = require('@prisma/client');
    const { seedUser, TEST_PASSWORD } = require('./helpers/factories');
    const seeded = [];
    const saved = process.env.PUBLIC_APP_URL;
    let prisma;
    let app;
    let sms;

    beforeAll(() => {
        process.env.PUBLIC_APP_URL = 'https://app.test';
        process.env.PIN_SIGN_IN_OPEN = 'true';
        prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
        sms = { isProduction: true, _codeStore: { prisma }, sendSMS: jest.fn(), unlockDeliverability: () => ({ available: true }) };
        app = express();
        app.set('prisma', prisma);
        app.set('smsService', sms);
        app.use(express.json());
        app.use('/api/auth', require('../routes/authRoutes'));
        app.use('/api/security', require('../routes/securityRoutes'));
    });
    beforeEach(() => { mockEmail.send.mockReset().mockResolvedValue({ success: true }); });
    afterAll(async () => {
        delete process.env.PIN_SIGN_IN_OPEN;
        const where = { userId: { in: seeded } };
        for (const table of ['trustedDevice', 'passwordReset', 'totpStepClaim', 'notification', 'refreshToken', 'azamanTeamRole', 'supportAgent', 'businessProfile']) await prisma[table].deleteMany({ where });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: seeded } } });
        for (const id of seeded) await prisma.$executeRaw`DELETE FROM "AttemptLimit" WHERE "key" LIKE ${`%:pin:attempts:${id}`}`;
        await prisma.$disconnect();
        if (saved === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = saved;
        expect(sms.sendSMS).not.toHaveBeenCalled();
    });

    const person = async (over = {}) => {
        const user = await seedUser(prisma, { pinHash: await bcrypt.hash(PIN, 4), availableBalance: 0, ...over });
        seeded.push(user.id);
        return user;
    };
    const post = (path, body = {}, token) => {
        const req = request(app).post(path).set('User-Agent', 'Dart/3.5 (dart:io) Android');
        return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
    };
    const login = (user, body = {}) => post('/api/auth/login', { email: user.email, password: TEST_PASSWORD, ...body });
    const known = async (user) => (await login(user, { rememberDevice: true })).body;
    const signIn = (device, pin = PIN) => post('/api/auth/pin-signin', { device, pin });
    const sessions = async (token) => (await request(app).get('/api/security/sessions').set('Authorization', `Bearer ${token}`)).body;
    const until = async (seen) => { for (let i = 0; i < 100; i += 1) { if (await seen()) return; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('it did not happen'); };
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 500); });
    const code = (user) => mockEmail.send.mock.calls.map(([m]) => m).filter((m) => m.to === user.email).map((m) => m.text.match(/approve-phone#(\d{8})/)?.[1]).filter(Boolean).at(-1);
    const askNew = async (user, pin = PIN) => (await post('/api/auth/new-phone', { email: user.email, pin })).body.requestId;
    const approved = async (user) => { const requestId = await askNew(user); await until(() => code(user)); return { requestId, code: code(user) }; };

    test('a phone is known only when it asks, and its credential is not kept here', async () => {
        const user = await person();
        expect((await login(user)).body.deviceToken).toBeUndefined();
        const { deviceToken } = await known(user);
        expect(deviceToken).toMatch(/^[\w-]{43}$/);
        expect(JSON.stringify(await prisma.trustedDevice.findMany({ where: { userId: user.id } }))).not.toContain(deviceToken);
        // The same phone again keeps the one it has.
        expect((await login(user, { rememberDevice: true, device: deviceToken })).body.deviceToken).toBeUndefined();
        expect(await prisma.trustedDevice.count({ where: { userId: user.id } })).toBe(1);
    });

    test('a known phone and the PIN open a session like any other, and it follows the session through a refresh', async () => {
        const user = await person();
        const { deviceToken } = await known(user);
        const res = await signIn(deviceToken);
        expect(res.status).toBe(200);
        expect(res.body.user).toMatchObject({ id: user.id, email: user.email });
        for (const secret of ['pinHash', 'password', 'twoFactorSecret']) expect(res.body.user[secret]).toBeUndefined();
        const fresh = (await post('/api/auth/refresh', { refreshToken: res.body.refreshToken })).body;
        const { knownDevices } = await sessions(fresh.accessToken);
        expect(knownDevices).toEqual([expect.objectContaining({ isCurrent: true, device: 'Android App' })]);
        expect(JSON.stringify(knownDevices)).not.toContain(deviceToken);
    });

    test('no credential, a made-up one or another account\'s PIN opens nothing', async () => {
        const [one, two] = [await person(), await person({ pinHash: await bcrypt.hash('8351', 4) })];
        const { deviceToken } = await known(one);
        await known(two);
        for (const device of [undefined, 'x', 'A'.repeat(43), { not: '' }]) expect((await signIn(device)).body.code).toBe('DEVICE_NOT_TRUSTED');
        expect(await signIn(deviceToken, '8351')).toMatchObject({ status: 401, body: { code: 'PIN_INVALID', attemptsLeft: 4 } });
    });

    test('wrong PINs share the budget of the app lock, on every phone of the account, and ten in a row end the trust', async () => {
        const user = await person();
        const [a, b] = [(await known(user)).deviceToken, (await known(user)).deviceToken];
        for (const device of [a, a, a, b, b]) await signIn(device, '0000');
        expect(await signIn(b)).toMatchObject({ status: 429, body: { code: 'PIN_LOCKED' } });
        expect((await prisma.trustedDevice.findMany({ where: { userId: user.id } })).map((d) => d.wrongPins).sort()).toEqual([2, 3]);
        const nextWindow = () => prisma.$executeRaw`DELETE FROM "AttemptLimit" WHERE "key" = ${`appunlock:pin:attempts:${user.id}`}`;
        for (let i = 0; i < 7; i += 1) { if (i % 4 === 0) await nextWindow(); await signIn(a, '0000'); }
        await nextWindow();
        expect((await signIn(a)).body.code).toBe('DEVICE_NOT_TRUSTED');
        expect((await signIn(b)).status).toBe(200);
    });

    test('of twenty simultaneous guesses at most five are compared', async () => {
        const { deviceToken } = await known(await person());
        const all = await Promise.all(Array.from({ length: 20 }, (_, i) => signIn(deviceToken, `00${10 + i}`)));
        expect(all.filter((r) => r.body.code === 'PIN_INVALID').length).toBeLessThanOrEqual(5);
        expect(all.every((r) => r.status !== 200)).toBe(true);
    });

    test('a password change, sign out everywhere, that one session or the list of devices ends it; an ordinary sign-out does not', async () => {
        const ends = async (change, still = 'DEVICE_NOT_TRUSTED') => {
            const user = await person();
            const mine = await known(user);
            const other = await known(user);
            await change({ user, mine, other });
            const res = await signIn(other.deviceToken);
            expect(res.body.code ?? 'SIGNED_IN').toBe(still);
            return { user, mine };
        };
        await ends(({ other }) => post('/api/auth/logout', { refreshToken: other.refreshToken }), 'SIGNED_IN');
        await ends(({ mine }) => post('/api/security/change-password', { currentPassword: TEST_PASSWORD, newPassword: 'Another-pass-1!' }, mine.accessToken));
        await ends(({ user }) => prisma.user.update({ where: { id: user.id }, data: { password: 'set-some-other-way' } }));
        await ends(({ mine }) => post('/api/security/sessions/revoke-all', {}, mine.accessToken));
        await ends(({ user }) => prisma.user.update({ where: { id: user.id }, data: { banStatus: 'BANNED_24H' } }));
        await ends(async ({ mine }) => {
            const theirs = (await sessions(mine.accessToken)).sessions.find((s) => !s.isCurrent);
            expect((await post(`/api/security/sessions/${theirs.id}/revoke`, {}, mine.accessToken)).status).toBe(200);
        });
        await ends(async ({ mine }) => {
            const theirs = (await sessions(mine.accessToken)).knownDevices.find((d) => !d.isCurrent);
            expect((await post(`/api/security/devices/${theirs.id}/forget`, {}, mine.accessToken)).status).toBe(200);
        });
        await ends(({ other }) => post('/api/auth/pin-signin/forget', { device: other.deviceToken }));
        const { mine } = await ends(({ mine: me }) => post('/api/security/sessions/revoke-others', {}, me.accessToken));
        expect((await signIn(mine.deviceToken)).status).toBe(200);
    });

    test('nobody can forget another person\'s phone', async () => {
        const [one, two] = [await person(), await person()];
        const { deviceToken } = await known(one);
        const [row] = await prisma.trustedDevice.findMany({ where: { userId: one.id } });
        expect((await post(`/api/security/devices/${row.id}/forget`, {}, (await login(two)).body.accessToken)).status).toBe(404);
        expect((await signIn(deviceToken)).status).toBe(200);
    });

    test('a phone that is already signed in becomes known by the right PIN, not by a wrong one', async () => {
        const user = await person();
        const { accessToken } = (await login(user)).body;
        const unlock = (pin) => post('/api/security/app-unlock/pin/verify', { pin, rememberDevice: true }, accessToken);
        expect((await unlock('0000')).body.data).toBeUndefined();
        const { data } = (await unlock(PIN)).body;
        expect(data).toMatchObject({ unlocked: true, method: 'pin' });
        expect((await signIn(data.deviceToken)).status).toBe(200);
        expect((await sessions(accessToken)).knownDevices).toHaveLength(1);
    });

    test('accounts that reach a portal are never known, and one that becomes such an account stops being', async () => {
        const { deviceToken: admin } = await known(await person({ role: 'ADMIN' }));
        expect(admin).toBeUndefined();
        const user = await person();
        const { deviceToken } = await known(user);
        await prisma.supportAgent.create({ data: { userId: user.id } });
        expect((await signIn(deviceToken)).body.code).toBe('FULL_SIGN_IN_REQUIRED');
        expect((await known(user)).deviceToken).toBeUndefined();
        await askNew(user);
        await until(() => mockEmail.send.mock.calls.length > 0);
        expect(mockEmail.send.mock.calls[0][0].text).toContain('always signs in in full');
        expect(code(user)).toBeUndefined();
    });

    test('no more than ten phones are kept, the least used goes', async () => {
        const user = await person();
        const first = (await known(user)).deviceToken;
        for (let i = 0; i < 10; i += 1) await known(user);
        expect(await prisma.trustedDevice.count({ where: { userId: user.id } })).toBe(10);
        expect((await signIn(first)).body.code).toBe('DEVICE_NOT_TRUSTED');
    });

    test('a new phone gets in with email, PIN and the code from the email, once, and is known afterwards', async () => {
        const user = await person();
        const proof = await approved(user);
        // Without the phone that asked, the code is worth nothing.
        expect((await post('/api/auth/new-phone/confirm', { requestId: 'A'.repeat(43), code: proof.code })).body.code).toBe('APPROVAL_INVALID');
        const res = await post('/api/auth/new-phone/confirm', proof);
        expect([res.status, res.body.user.id]).toEqual([200, user.id]);
        expect((await signIn(res.body.deviceToken)).status).toBe(200);
        expect((await post('/api/auth/new-phone/confirm', proof)).body.code).toBe('APPROVAL_INVALID');
        await until(() => prisma.notification.count({ where: { userId: user.id, title: 'Signed in on a new phone' } }));
        expect(JSON.stringify(await prisma.passwordReset.findMany({ where: { userId: user.id } }))).not.toContain(proof.code);
    });

    test('a new phone learns nothing from the answer, whatever the email and the PIN', async () => {
        const user = await person();
        const none = await person({ pinHash: null });
        const answers = [];
        for (const [email, pin] of [[user.email, PIN], [user.email, '0000'], [none.email, PIN], ['nobody-here@example.test', PIN]]) {
            const { status, body } = await post('/api/auth/new-phone', { email, pin });
            answers.push(JSON.stringify([status, { ...body, requestId: body.requestId.length }]));
        }
        expect(new Set(answers).size).toBe(1);
        await until(() => code(user));
        await settle();
        expect(mockEmail.send).toHaveBeenCalledTimes(1);
    });

    test('guesses from phones nobody knows run out, and do not lock the person\'s own phone', async () => {
        const user = await person();
        const { deviceToken } = await known(user);
        for (let i = 0; i < 6; i += 1) await askNew(user, '0000');
        await settle();
        await askNew(user);
        await settle();
        expect(mockEmail.send).not.toHaveBeenCalled();
        expect((await signIn(deviceToken)).status).toBe(200);
    });

    test('a wrong code runs out after five, and a new PIN or an old code ends it', async () => {
        const [guessed, changed, late] = [await person(), await person(), await person()];
        const one = await approved(guessed);
        const wrong = one.code === '00000000' ? '00000001' : '00000000';
        for (let i = 0; i < 5; i += 1) expect((await post('/api/auth/new-phone/confirm', { ...one, code: wrong })).body.code).toBe('APPROVAL_INVALID');
        expect((await post('/api/auth/new-phone/confirm', one)).body.code).toBe('APPROVAL_INVALID');
        const two = await approved(changed);
        await prisma.user.update({ where: { id: changed.id }, data: { pinHash: await bcrypt.hash('8351', 4) } });
        expect((await post('/api/auth/new-phone/confirm', two)).body.code).toBe('APPROVAL_INVALID');
        const three = await approved(late);
        await prisma.passwordReset.updateMany({ where: { userId: late.id }, data: { expiresAt: new Date(Date.now() - 1) } });
        expect((await post('/api/auth/new-phone/confirm', three)).body.code).toBe('APPROVAL_INVALID');
    });

    test('an account with an authenticator gives that code on a new phone, and not on a known one', async () => {
        const secret = speakeasy.generateSecret({ length: 20 }).base32;
        const user = await person({ isTwoFactorEnabled: true, twoFactorSecret: secret });
        const proof = await approved(user);
        expect((await post('/api/auth/new-phone/confirm', proof)).body.code).toBe('SSO_TOTP_REQUIRED');
        expect((await post('/api/auth/new-phone/confirm', { ...proof, totpToken: '000000' })).body.code).toBe('SSO_TOTP_DENIED');
        const res = await post('/api/auth/new-phone/confirm', { ...proof, totpToken: speakeasy.totp({ secret, encoding: 'base32' }) });
        expect(res.status).toBe(200);
        expect((await signIn(res.body.deviceToken)).status).toBe(200);
    });

    test('one code opens one session, however many use it at once', async () => {
        const proof = await approved(await person());
        const all = await Promise.all(Array.from({ length: 5 }, () => post('/api/auth/new-phone/confirm', proof)));
        expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    });

    test('without a shared store for the budgets nobody gets in with a PIN', async () => {
        const { deviceToken } = await known(await person());
        app.set('smsService', { isProduction: true });
        try {
            expect(await signIn(deviceToken)).toMatchObject({ status: 503, body: { code: 'APP_UNLOCK_STATE_UNAVAILABLE' } });
        } finally {
            app.set('smsService', sms);
        }
    });
});
