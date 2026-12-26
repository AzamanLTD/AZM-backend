/**
 * What was done with an account, and which doors refused somebody, for the
 * admin portal. Over HTTP on real PostgreSQL.
 */
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

run('activity of a person (real PostgreSQL)', () => {
    const bcrypt = require('bcryptjs');
    const express = require('express');
    const jwt = require('jsonwebtoken');
    const request = require('supertest');
    const TAG = 'act-user';
    const PASSWORD = 'correct horse';
    const PHONE = 'Azaman (Android) Flutter';
    let db; let app; let activity; let lead; let ama; let seq = 0;

    const person = async (over = {}) => {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: await bcrypt.hash(PASSWORD, 4), ...over } });
    };
    const as = async (user) => {
        const live = await db.user.findUnique({ where: { id: user.id }, select: { tokenVersion: true, role: true } });
        return `Bearer ${jwt.sign({ id: user.id, username: user.username, ...live, door: 'ADMIN' }, process.env.JWT_SECRET)}`;
    };
    const ask = async (user, method, url, body) => {
        const r = request(app)[method](url).set('User-Agent', PHONE);
        if (user) r.set('Authorization', await as(user));
        const res = await r.send(body);
        await new Promise((done) => { setTimeout(done, 30); }); // the row is made after the answer has gone
        return res;
    };
    const rowsOf = async (userId) => {
        await activity.flush();
        return db.accountEvent.findMany({ where: { userId }, orderBy: { id: 'asc' } });
    };
    const cleanup = async () => {
        const people = { in: (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id) };
        await db.adminRoleAssignment.deleteMany({ where: { userId: people } });
        await db.refreshToken.deleteMany({ where: { userId: people } });
        await db.user.deleteMany({ where: { id: people } });
        await db.accountEvent.deleteMany({});
    };

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32);
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-activity';
        const { PrismaClient } = require('@prisma/client');
        const { protect } = require('../middleware/authMiddleware');
        db = new PrismaClient();
        activity = require('../services/activity/record');
        activity.start(db, { every: 0 });
        app = express();
        app.set('prisma', db);
        app.use(express.json());
        app.use(activity.recorder);
        app.use('/api/auth', require('../routes/authRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
        app.post('/api/things/:id/keep', protect, (req, res) => res.json({ success: true, secret: 'answered' }));
        app.get('/api/things/:id', protect, (req, res) => res.json({ success: true }));
        app.post('/api/presence/heartbeat', protect, (req, res) => res.json({ success: true }));
        app.use((req, res) => res.status(404).json({ success: false, code: 'NOT_FOUND' }));
    });
    beforeEach(async () => {
        await activity.flush();
        await cleanup();
        lead = await person({ role: 'ADMIN' });
        await db.adminRoleAssignment.create({ data: { userId: lead.id, role: 'SUPER_ADMIN', assignedBy: null } });
        ama = await person();
    });
    afterAll(async () => { activity.stop(); await cleanup(); await db.$disconnect(); });

    it('signing in, doing something and signing out are kept, and nothing of what was sent', async () => {
        const signedIn = await ask(null, 'post', '/api/auth/login', { email: ama.email, password: PASSWORD });
        expect(signedIn.status).toBe(200);
        await ask(ama, 'post', '/api/things/9f1c/keep?q=private', { words: 'very private words' });
        await ask(ama, 'post', '/api/things/77aa/keep', { words: 'more' });
        await ask(ama, 'get', '/api/things/9f1c');
        await ask(ama, 'post', '/api/presence/heartbeat', {});
        await ask(null, 'post', '/api/auth/logout', { refreshToken: signedIn.body.refreshToken });

        const rows = await rowsOf(ama.id);
        expect(rows.map((r) => [r.kind, r.door, r.status, r.times])).toEqual([
            ['SIGN_IN', 'POST /api/auth/login', 200, 1],
            // The same thing twice is one row that says twice.
            ['DID', 'POST /api/things/:id/keep', 200, 2],
            ['SIGN_OUT', 'POST /api/auth/logout', 200, 1],
        ]);
        expect(rows[0]).toMatchObject({ device: PHONE, address: expect.stringMatching(/127\.0\.0\.1|::1/) });
        const all = JSON.stringify(rows, (k, v) => (typeof v === 'bigint' ? String(v) : v));
        for (const secret of ['private', 'answered', '9f1c', PASSWORD, ama.email, signedIn.body.refreshToken, signedIn.body.accessToken]) {
            expect(all).not.toContain(secret);
        }
    });

    it('a wrong password and a locked account show on the account that was tried', async () => {
        await ask(null, 'post', '/api/auth/login', { email: ama.email, password: 'guess' });
        const token = await as(ama);
        await db.user.update({ where: { id: ama.id }, data: { banStatus: 'BANNED_INDEF' } });
        await request(app).post('/api/things/1/keep').set('Authorization', token).send({});
        await new Promise((done) => { setTimeout(done, 30); });
        expect((await rowsOf(ama.id)).map((r) => [r.kind, r.door, r.status])).toEqual([
            ['REFUSED', 'POST /api/auth/login', 401],
            ['REFUSED', 'POST /api/things/:id/keep', 403],
        ]);
    });

    it('a token that only needs renewing is no refusal', async () => {
        const old = jwt.sign({ id: ama.id, username: ama.username, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: -10 });
        expect((await request(app).post('/api/things/1/keep').set('Authorization', `Bearer ${old}`).send({})).status).toBe(401);
        await new Promise((done) => { setTimeout(done, 30); });
        await activity.flush();
        expect(await db.accountEvent.count()).toBe(0);
    });

    it('the team reads one person: where they are signed in, what they made, what they did', async () => {
        await ask(null, 'post', '/api/auth/login', { email: ama.email, password: PASSWORD });
        await ask(ama, 'post', '/api/admin/users/1/ban', {});
        await activity.flush();
        const res = await ask(lead, 'get', `/api/admin/users/${ama.id}/activity`);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.body).toMatchObject({
            person: { id: ama.id, username: ama.username }, keepDays: 30, next: null,
            signedInOn: [{ device: PHONE, door: 'APP' }],
            made: { messages: 0, storiesUp: 0, businesses: 0, timesReported: 0 },
            events: [{ kind: 'REFUSED', door: 'POST /api/admin/users/:id/ban', status: 403 }, { kind: 'SIGN_IN' }],
        });
        // A sign-in's id opens the account, so it is never shown.
        const [{ id }] = await db.refreshToken.findMany({ where: { userId: ama.id } });
        expect(JSON.stringify(res.body)).not.toContain(id);
        const refused = await ask(lead, 'get', `/api/admin/users/${ama.id}/activity?only=REFUSED`);
        expect(refused.body.events).toHaveLength(1);
        expect((await ask(lead, 'get', '/api/admin/users/999999999/activity')).status).toBe(404);
        expect((await ask(lead, 'get', `/api/admin/users/${ama.id}/activity?before=x`)).status).toBe(400);
    });

    it('nobody else reads it', async () => {
        for (const url of [`/api/admin/users/${ama.id}/activity`, '/api/admin/refused-doors']) {
            expect((await ask(ama, 'get', url)).status).toBe(403);
            expect((await ask(null, 'get', url)).status).toBe(401);
        }
    });

    it('a stranger at many doors is one line, and cannot fill the table', async () => {
        for (let i = 0; i < 75; i += 1) {
            const name = `door-${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
            await request(app).get(`/api/${name}/12345?x=1`).set('User-Agent', 'curl/8');
        }
        await new Promise((done) => { setTimeout(done, 60); });
        await activity.flush();
        const res = await ask(lead, 'get', '/api/admin/refused-doors?hours=24');
        expect(res.body.groups).toEqual([expect.objectContaining({ person: null, times: 75, doorCount: 61, device: 'curl/8' })]);
        expect(res.body.groups[0].doors[0]).toMatchObject({ door: 'many doors', status: 404, times: 15 });
        expect(res.body.groups[0].doors[1].door).toMatch(/^GET \/api\/door-[a-z]+\/:id$/);
        expect((await ask(lead, 'get', '/api/admin/refused-doors?hours=5')).status).toBe(400);
    });

    it('is forgotten after 30 days', async () => {
        const day = 24 * 60 * 60 * 1000;
        const row = (days) => ({ userId: ama.id, kind: 'DID', door: 'POST /api/x', status: 200, firstAt: new Date(Date.now() - days * day), at: new Date(Date.now() - days * day) });
        await db.accountEvent.createMany({ data: [row(31), row(29)] });
        await activity.forgetOld(db);
        expect(await db.accountEvent.count()).toBe(1);
    });
});
