/**
 * A phone's push address belongs to one signed-in session (services/pushTokens.js),
 * on real PostgreSQL through the real sign-in and security routers.
 */
const mockSend = jest.fn(async () => 'sent');
jest.mock('firebase-admin/app', () => ({ initializeApp: jest.fn(), cert: jest.fn(), getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/messaging', () => ({ getMessaging: () => ({ send: mockSend }) }));

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { PrismaClient } = require('@prisma/client');
const { issueTokenPair } = require('../services/authTokenService');
const { pushToUser } = require('../services/notificationChoices');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('a push address and its session (real PostgreSQL)', () => {
    const TAG = 'pushtok-user';
    const APP = 'Dart/3.5 (dart:io)';
    let db;
    let app;
    let seq = 0;

    const cleanup = async () => {
        const ids = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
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
        app.use('/api/auth', require('../routes/authRoutes'));
        app.use('/api/security', require('../routes/securityRoutes'));
        app.put('/api/users/profile', require('../middleware/authMiddleware').protect, require('../controllers/profileController').updateProfile);
    });
    beforeEach(async () => { mockSend.mockClear(); await cleanup(); });
    afterAll(async () => { await cleanup(); await db.$disconnect(); await require('../prisma/client').$disconnect(); });

    async function person(data = {}) {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x', ...data } });
    }
    const signIn = (user, userAgent = APP) => issueTokenPair(db, user, { userAgent });
    const bearer = (s) => ({ Authorization: `Bearer ${s.accessToken}` });
    const save = (s, fcmToken) => request(app).put('/api/auth/fcm-token').set(bearer(s)).send({ fcmToken });
    const signOut = (s) => request(app).post('/api/auth/logout').send({ refreshToken: s.refreshToken });
    const phoneOf = async (u) => (await db.user.findUnique({ where: { id: u.id } })).fcmToken;

    it('A signs out, B signs in on the same phone: a notice for A does not reach it', async () => {
        const [a, b] = [await person(), await person()];
        const onPhone = await signIn(a);
        expect((await save(onPhone, 'phone-1')).body).toEqual({ success: true, message: 'FCM token saved.' });
        expect((await signOut(onPhone)).status).toBe(200);
        expect(await phoneOf(a)).toBeNull();

        await save(await signIn(b), 'phone-1');
        await pushToUser(db, a.id, { title: 'For A', body: 'private' });
        expect(mockSend).not.toHaveBeenCalled();
        await pushToUser(db, b.id, { title: 'For B', body: 'private' });
        expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('saving it for one person takes it from everybody else, though nobody signed out', async () => {
        const [a, b, c] = [await person({ fcmToken: 'phone-1' }), await person(), await person({ fcmToken: 'phone-2' })];
        await save(await signIn(b), 'phone-1');
        expect([await phoneOf(a), await phoneOf(b), await phoneOf(c)]).toEqual([null, 'phone-1', 'phone-2']);
    });

    it('the older way of saving it, with the profile, keeps the same rule', async () => {
        const [a, b] = [await person({ fcmToken: 'phone-1' }), await person()];
        const res = await request(app).put('/api/users/profile').set(bearer(await signIn(b))).send({ fcmToken: 'phone-1' });
        expect([res.status, res.body.data.fcmToken]).toEqual([200, 'phone-1']);
        expect(await phoneOf(a)).toBeNull();
    });

    it('two people saving one address at once: exactly one keeps it', async () => {
        for (let i = 0; i < 5; i += 1) {
            const people = [await person(), await person(), await person()];
            const sessions = await Promise.all(people.map((p) => signIn(p)));
            const answers = await Promise.all(sessions.map((s) => save(s, `shared-${i}`)));
            expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
            expect(await db.user.count({ where: { fcmToken: `shared-${i}` } })).toBe(1);
        }
    });

    it('the address follows its session through a refresh, and goes when that session signs out', async () => {
        const a = await person();
        const first = await signIn(a);
        await save(first, 'phone-1');
        const next = (await request(app).post('/api/auth/refresh').send({ refreshToken: first.refreshToken })).body;
        expect(await phoneOf(a)).toBe('phone-1');
        await signOut(next);
        expect(await phoneOf(a)).toBeNull();
    });

    it('another device signing out leaves this phone alone', async () => {
        const a = await person();
        await save(await signIn(a), 'phone-1');
        await signOut(await signIn(a));
        expect(await phoneOf(a)).toBe('phone-1');
    });

    it('an address saved before sessions were written down: the app signing out takes it, a browser does not', async () => {
        const a = await person({ fcmToken: 'phone-1' });
        await signOut(await signIn(a, 'Mozilla/5.0 (Windows NT 10.0) Chrome/130'));
        expect(await phoneOf(a)).toBe('phone-1');
        await signOut(await signIn(a));
        expect(await phoneOf(a)).toBeNull();
    });

    it('a session that has ended cannot save an address', async () => {
        const a = await person();
        const ended = await signIn(a);
        await signOut(ended);
        const res = await save(ended, 'phone-1');
        expect([res.status, res.body.code]).toEqual([401, 'SESSION_ENDED']);
        expect(await phoneOf(a)).toBeNull();
    });

    it('a changed password keeps the phone in hand and forgets any other', async () => {
        const password = await bcrypt.hash('Old-pass-1!', 4);
        const change = (s) => request(app).post('/api/security/change-password').set(bearer(s))
            .send({ currentPassword: 'Old-pass-1!', newPassword: 'New-pass-22!' });

        const a = await person({ password });
        const here = await signIn(a);
        await save(here, 'phone-1');
        const changed = await change(here);
        expect(changed.status).toBe(200);
        expect(await phoneOf(a)).toBe('phone-1');
        await signOut(changed.body);
        expect(await phoneOf(a)).toBeNull();

        const b = await person({ password });
        await save(await signIn(b), 'phone-2');
        expect((await change(await signIn(b))).status).toBe(200);
        expect(await phoneOf(b)).toBeNull();
    });

    it('signing out one device, the others, or all of them forgets the phone that was signed out', async () => {
        const a = await person();
        const phone = await signIn(a);
        await save(phone, 'phone-1');
        const list = await request(app).get('/api/security/sessions').set(bearer(phone));
        await request(app).post(`/api/security/sessions/${list.body.sessions.find((s) => s.isCurrent).id}/revoke`).set(bearer(phone));
        expect(await phoneOf(a)).toBeNull();

        const b = await person();
        await save(await signIn(b), 'phone-2');
        const res = await request(app).post('/api/security/sessions/revoke-others').set(bearer(await signIn(b)));
        expect([res.status, await phoneOf(b)]).toEqual([200, null]);

        const c = await person();
        const only = await signIn(c);
        await save(only, 'phone-3');
        await request(app).post('/api/security/sessions/revoke-all').set(bearer(only));
        expect(await phoneOf(c)).toBeNull();
    });

    it.each(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'])('an address the push service answers %s for is removed', async (code) => {
        const a = await person({ fcmToken: `gone-${code}` });
        mockSend.mockRejectedValueOnce(Object.assign(new Error('gone'), { code }));
        await pushToUser(db, a.id, { title: 'x', body: 'y' });
        expect(await phoneOf(a)).toBeNull();
    });

    it('a push outage removes nothing', async () => {
        const a = await person({ fcmToken: 'still-here' });
        mockSend.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'messaging/server-unavailable' }));
        await pushToUser(db, a.id, { title: 'x', body: 'y' });
        expect(await phoneOf(a)).toBe('still-here');
    });
});
