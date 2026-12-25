/**
 * Early access over HTTP: asking to be told when a locked feature opens, the
 * list a signed-in user sees, the public launch-edition read the app uses
 * before sign-in, and the admin counts and switch. The real routes, controller,
 * services and auth run; Prisma is the schema-driven in-memory store (it refuses
 * columns the schema lacks and enforces the unique keys).
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The limiter has its own suite (earlyAccess.limits.test.js); here it would count every test's requests together.
jest.mock('../middleware/rateLimitMiddleware', () => ({ earlyAccessLimiter: (req, res, next) => next() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { FEATURES } = require('../services/earlyAccess/features');

const ANA = 10; const KOFI = 11; const ADMIN = 1;

function build() {
    const prisma = createStore({
        user: [
            { id: ANA, username: 'ana', role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null },
            { id: KOFI, username: 'kofi', role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null },
            { id: ADMIN, username: 'root', role: 'ADMIN', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null },
        ],
        adminRoleAssignment: [],
    });
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/early-access', require('../routes/earlyAccessRoutes'));
    a.use('/api/config', require('../routes/configRoutes'));
    return { a, prisma };
}

const token = (id, role = 'USER') => `Bearer ${jwt.sign({ id, role, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const asUser = (a, id, role) => ({
    get: (u) => request(a).get(u).set('Authorization', token(id, role)),
    post: (u, b = {}, h = {}) => request(a).post(u).set('Authorization', token(id, role)).set(h).send(b),
    put: (u, b = {}) => request(a).put(u).set('Authorization', token(id, role)).send(b),
    del: (u) => request(a).delete(u).set('Authorization', token(id, role)),
});

describe('POST /api/early-access, signed in', () => {
    test('stores one row with the user id only and answers with the stored time', async () => {
        const { a, prisma } = build();
        const res = await asUser(a, ANA).post('/api/early-access', { feature: 'save', email: 'ignored@example.com' });
        expect(res.status).toBe(201);
        expect(res.body).toEqual({ success: true, feature: 'save', joinedAt: prisma.tables.earlyAccessSignup[0].createdAt.toISOString(), alreadyJoined: false });
        expect(prisma.tables.earlyAccessSignup).toHaveLength(1);
        const row = prisma.tables.earlyAccessSignup[0];
        expect(row).toMatchObject({ userId: ANA, feature: 'save', email: null, phone: null, contactKey: null });
    });

    test('asking again, with or without an Idempotency-Key, is the same sign-up and the same time', async () => {
        const { a, prisma } = build();
        const first = await asUser(a, ANA).post('/api/early-access', { feature: 'susu' }, { 'Idempotency-Key': 'k-1' });
        const again = await asUser(a, ANA).post('/api/early-access', { feature: 'susu' }, { 'Idempotency-Key': 'k-1' });
        const other = await asUser(a, ANA).post('/api/early-access', { feature: 'susu' }, { 'Idempotency-Key': 'k-2' });
        expect(again.status).toBe(200);
        expect(other.status).toBe(200);
        expect(again.body.joinedAt).toBe(first.body.joinedAt);
        expect(other.body.joinedAt).toBe(first.body.joinedAt);
        expect(again.body.alreadyJoined).toBe(true);
        expect(prisma.tables.earlyAccessSignup).toHaveLength(1);
    });

    test('two people and two features are separate rows; wallet-tools is wallet_tools', async () => {
        const { a, prisma } = build();
        await asUser(a, ANA).post('/api/early-access', { feature: 'bills' });
        await asUser(a, KOFI).post('/api/early-access', { feature: 'bills' });
        const res = await asUser(a, ANA).post('/api/early-access', { feature: 'Wallet-Tools' });
        expect(res.body.feature).toBe('wallet_tools');
        expect(prisma.tables.earlyAccessSignup).toHaveLength(3);
    });

    test('a lost race on the unique key ends as the same sign-up, not an error', async () => {
        const { a, prisma } = build();
        const realFind = prisma.earlyAccessSignup.findUnique;
        let first = true;
        prisma.earlyAccessSignup.findUnique = async (args) => { if (first) { first = false; return null; } return realFind(args); };
        await prisma.earlyAccessSignup.create({ data: { feature: 'send', userId: ANA } });
        const res = await asUser(a, ANA).post('/api/early-access', { feature: 'send' });
        expect(res.status).toBe(200);
        expect(res.body.alreadyJoined).toBe(true);
        expect(prisma.tables.earlyAccessSignup).toHaveLength(1);
    });

    test('an unknown or missing feature is a 400 that lists the allowed ones and writes nothing', async () => {
        const { a, prisma } = build();
        for (const body of [{ feature: 'crypto' }, {}, { feature: 5 }, { feature: 'real_estate' }]) {
            const res = await asUser(a, ANA).post('/api/early-access', body);
            expect(res.status).toBe(400);
            expect(res.body).toMatchObject({ success: false, code: 'UNKNOWN_FEATURE', allowed: FEATURES });
        }
        expect(prisma.tables.earlyAccessSignup).toHaveLength(0);
    });
});

describe('POST /api/early-access, not signed in', () => {
    test('needs an email or a phone, and keeps only the one it was given', async () => {
        const { a, prisma } = build();
        expect((await request(a).post('/api/early-access').send({ feature: 'save' })).body.code).toBe('CONTACT_REQUIRED');
        const res = await request(a).post('/api/early-access').send({ feature: 'save', email: '  Ama@Example.COM ', phone: '+233 24 000 0000' });
        expect(res.status).toBe(201);
        expect(prisma.tables.earlyAccessSignup).toHaveLength(1);
        expect(prisma.tables.earlyAccessSignup[0]).toMatchObject({ userId: null, email: 'ama@example.com', phone: null, contactKey: 'e:ama@example.com' });
        const byPhone = await request(a).post('/api/early-access').send({ feature: 'save', phone: '+233 24 000-0000' });
        expect(byPhone.status).toBe(201);
        expect(prisma.tables.earlyAccessSignup[1]).toMatchObject({ phone: '+233240000000', email: null, contactKey: 'p:+233240000000' });
    });

    test('the same contact and feature is one row however it is spelled; another feature is another row', async () => {
        const { a, prisma } = build();
        await request(a).post('/api/early-access').send({ feature: 'save', email: 'ama@example.com' });
        const dup = await request(a).post('/api/early-access').send({ feature: 'save', email: 'AMA@example.com' });
        expect(dup.status).toBe(200);
        expect((await request(a).post('/api/early-access').send({ feature: 'send', email: 'ama@example.com' })).status).toBe(201);
        expect(prisma.tables.earlyAccessSignup).toHaveLength(2);
    });

    test('a bad email or phone is a 400 and nothing is written', async () => {
        const { a, prisma } = build();
        expect((await request(a).post('/api/early-access').send({ feature: 'save', email: 'not-an-email' })).body.code).toBe('INVALID_EMAIL');
        expect((await request(a).post('/api/early-access').send({ feature: 'save', phone: '12' })).body.code).toBe('INVALID_PHONE');
        expect((await request(a).post('/api/early-access').send({ feature: 'save', email: `${'a'.repeat(250)}@example.com` })).status).toBe(400);
        expect(prisma.tables.earlyAccessSignup).toHaveLength(0);
    });

    test('a broken token is treated as not signed in, not as an error', async () => {
        const { a } = build();
        const res = await request(a).post('/api/early-access').set('Authorization', 'Bearer nonsense').send({ feature: 'save', email: 'ama@example.com' });
        expect(res.status).toBe(201);
    });
});

describe('GET /api/early-access/mine and DELETE /:feature', () => {
    test('the list is the caller own, needs sign-in, and leaving removes only that feature', async () => {
        const { a, prisma } = build();
        expect((await request(a).get('/api/early-access/mine')).status).toBe(401);
        await asUser(a, ANA).post('/api/early-access', { feature: 'save' });
        await asUser(a, ANA).post('/api/early-access', { feature: 'bills' });
        await asUser(a, KOFI).post('/api/early-access', { feature: 'send' });
        const mine = await asUser(a, ANA).get('/api/early-access/mine');
        expect(mine.status).toBe(200);
        expect(mine.body.features).toEqual(['save', 'bills']);
        expect(mine.body.joined.map((j) => j.feature)).toEqual(['save', 'bills']);
        expect(typeof mine.body.joined[0].joinedAt).toBe('string');

        expect((await asUser(a, ANA).del('/api/early-access/save')).body).toMatchObject({ success: true, feature: 'save', left: true });
        expect((await asUser(a, ANA).del('/api/early-access/save')).body.left).toBe(false);
        expect((await asUser(a, ANA).del('/api/early-access/nonsense')).status).toBe(400);
        expect((await asUser(a, ANA).get('/api/early-access/mine')).body.features).toEqual(['bills']);
        expect(prisma.tables.earlyAccessSignup.map((r) => r.userId).sort()).toEqual([ANA, KOFI]);
    });

    test('an anonymous sign-up never shows in any signed-in list', async () => {
        const { a } = build();
        await request(a).post('/api/early-access').send({ feature: 'save', email: 'ama@example.com' });
        expect((await asUser(a, ANA).get('/api/early-access/mine')).body.features).toEqual([]);
    });
});

describe('GET /api/config/launch-edition (public)', () => {
    test('with no row it is the defaults: on, everything locked, and never cached', async () => {
        const { a } = build();
        const res = await request(a).get('/api/config/launch-edition');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, launchEdition: true, lockedFeatures: FEATURES, moneyPhase: 1 });
        expect(res.headers['cache-control']).toBe('no-store');
    });

    test('an admin change shows at once, and the off switch opens everything', async () => {
        const { a, prisma } = build();
        const admin = asUser(a, ADMIN, 'ADMIN');
        const saved = await admin.put('/api/early-access/admin/launch-edition', { lockedFeatures: ['susu', 'wallet-tools', 'susu'] });
        expect(saved.status).toBe(200);
        expect((await request(a).get('/api/config/launch-edition')).body).toEqual({ success: true, launchEdition: true, lockedFeatures: ['susu', 'wallet_tools'], moneyPhase: 1 });
        await admin.put('/api/early-access/admin/launch-edition', { launchEdition: false });
        expect((await request(a).get('/api/config/launch-edition')).body).toEqual({ success: true, launchEdition: false, lockedFeatures: [], moneyPhase: 1 });
        // the saved list is kept while the edition is off, and shown to the admin
        const view = await admin.get('/api/early-access/admin/launch-edition');
        expect(view.body.setting).toMatchObject({ launchEdition: false, lockedFeatures: [], storedLockedFeatures: ['susu', 'wallet_tools'], configured: true });
        await admin.put('/api/early-access/admin/launch-edition', { launchEdition: true });
        expect((await request(a).get('/api/config/launch-edition')).body.lockedFeatures).toEqual(['susu', 'wallet_tools']);
        expect(prisma.tables.launchEditionSetting).toHaveLength(1);
    });

    test('a database without the table answers the defaults rather than failing', async () => {
        const { a, prisma } = build();
        prisma.launchEditionSetting.findUnique = async () => { throw Object.assign(new Error('The table does not exist'), { code: 'P2021' }); };
        const res = await request(a).get('/api/config/launch-edition');
        expect(res.body).toEqual({ success: true, launchEdition: true, lockedFeatures: FEATURES, moneyPhase: 1 });
    });

    test('any other database fault is a 500, never a guess', async () => {
        const { a, prisma } = build();
        prisma.launchEditionSetting.findUnique = async () => { throw new Error('connection reset'); };
        expect((await request(a).get('/api/config/launch-edition')).status).toBe(500);
    });
});

describe('admin side', () => {
    test('an ordinary user and a visitor are refused every admin route', async () => {
        const { a, prisma } = build();
        for (const [method, url] of [['get', '/api/early-access/admin/summary'], ['get', '/api/early-access/admin/launch-edition'], ['put', '/api/early-access/admin/launch-edition']]) {
            expect((await asUser(a, ANA)[method](url, { launchEdition: false })).status).toBe(403);
            expect((await request(a)[method](url).send({ launchEdition: false })).status).toBe(401);
        }
        expect(prisma.tables.launchEditionSetting).toHaveLength(0);
    });

    test('a bad change is a 400 and changes nothing', async () => {
        const { a, prisma } = build();
        const admin = asUser(a, ADMIN, 'ADMIN');
        for (const body of [{}, { launchEdition: 'no' }, { lockedFeatures: 'save' }, { lockedFeatures: ['save', 'loans'] }]) {
            expect((await admin.put('/api/early-access/admin/launch-edition', body)).status).toBe(400);
        }
        expect(prisma.tables.launchEditionSetting).toHaveLength(0);
        expect(prisma.tables.auditLog).toHaveLength(0);
    });

    test('a change writes who changed what and what it was before', async () => {
        const { a, prisma } = build();
        const admin = asUser(a, ADMIN, 'ADMIN');
        await admin.put('/api/early-access/admin/launch-edition', { lockedFeatures: ['save'] });
        await admin.put('/api/early-access/admin/launch-edition', { launchEdition: false });
        expect(prisma.tables.auditLog).toHaveLength(2);
        expect(prisma.tables.auditLog[1]).toMatchObject({ actorId: ADMIN, action: 'LAUNCH_EDITION_UPDATE', targetType: 'SYSTEM' });
        expect(prisma.tables.auditLog[1].metadata).toEqual({ changed: { launchEdition: false }, previous: { launchEdition: true, lockedFeatures: ['save'], moneyPhase: 1 } });
        expect(prisma.tables.launchEditionSetting[0].updatedById).toBe(ADMIN);
    });

    test('the summary counts per feature with no names or contacts, and a feature nobody asked for is 0', async () => {
        const { a } = build();
        await asUser(a, ANA).post('/api/early-access', { feature: 'save' });
        await asUser(a, KOFI).post('/api/early-access', { feature: 'save' });
        await request(a).post('/api/early-access').send({ feature: 'save', email: 'ama@example.com' });
        await request(a).post('/api/early-access').send({ feature: 'send', phone: '+233240000000' });
        const res = await asUser(a, ADMIN, 'ADMIN').get('/api/early-access/admin/summary');
        expect(res.status).toBe(200);
        expect(res.body.counts).toEqual({
            save: { total: 3, signedIn: 2, anonymous: 1 },
            susu: { total: 0, signedIn: 0, anonymous: 0 },
            bills: { total: 0, signedIn: 0, anonymous: 0 },
            send: { total: 1, signedIn: 0, anonymous: 1 },
            wallet_tools: { total: 0, signedIn: 0, anonymous: 0 },
        });
        expect(JSON.stringify(res.body)).not.toMatch(/ama@example|233240000000/);
    });
});

describe('the tables are not there yet', () => {
    test('sign-up answers 503 NOT_INSTALLED', async () => {
        const { a, prisma } = build();
        prisma.earlyAccessSignup.findUnique = async () => { throw Object.assign(new Error('missing'), { code: 'P2021' }); };
        const res = await asUser(a, ANA).post('/api/early-access', { feature: 'save' });
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('NOT_INSTALLED');
    });
});
