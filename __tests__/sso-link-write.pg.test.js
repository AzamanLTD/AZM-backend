/**
 * POST /api/auth/sso against real PostgreSQL. The identity tests use a stand-in
 * database that accepts any query, and so did not see that Prisma refuses an
 * empty value for a unique column beside the id: every first Google or Apple
 * sign-in on an account that already existed failed with a 500.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockClaims = {};
jest.mock('firebase-admin/app', () => ({ getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async () => mockClaims }) }));

const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[sso-link-write] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('linking a provider to an account that exists', () => {
    const { ssoLogin } = require('../controllers/ssoController');
    const { seedUser } = require('./helpers/factories');
    const saved = {};
    let db;
    let seq = 0;

    const signIn = async (provider, claims, body = {}) => {
        mockClaims = { email_verified: true, firebase: { sign_in_provider: `${provider}.com` }, ...claims };
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await ssoLogin({ body: { idToken: 't', provider, ...body }, headers: {}, app: { get: () => db } }, res);
        return res;
    };
    const person = async (data) => {
        seq += 1;
        const mark = `${Date.now()}-${seq}`;
        return { uid: `uid-${mark}`, user: await seedUser(db, { email: `sso-link-${mark}@example.com`, ...data }) };
    };

    beforeAll(() => {
        for (const k of ['FIREBASE_PROJECT_ID', 'SSO_EXPECTED_AUD']) { saved[k] = process.env[k]; delete process.env[k]; }
        db = new PrismaClient({ datasources: { db: { url } } });
    });
    afterAll(async () => {
        await db.$disconnect();
        for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    });

    test.each([['google', 'googleId'], ['apple', 'appleId']])('%s links to a password account, then signs in alone', async (provider, column) => {
        const { user, uid } = await person({ password: await bcrypt.hash('right password', 4) });
        const claims = { uid, email: user.email };
        expect((await signIn(provider, claims)).body.code).toBe('SSO_LINK_REQUIRED');
        expect((await signIn(provider, claims, { password: 'right password' })).statusCode).toBe(200);
        expect((await db.user.findUnique({ where: { id: user.id } }))[column]).toBe(uid);
        const again = await signIn(provider, claims);
        expect(again.statusCode).toBe(200);
        expect(again.body.user.id).toBe(user.id);
    });

    test('the second provider links beside the first', async () => {
        const { user, uid } = await person({ password: '' });
        await db.user.update({ where: { id: user.id }, data: { googleId: uid } });
        expect((await signIn('apple', { uid, email: user.email })).statusCode).toBe(200);
        expect(await db.user.findUnique({ where: { id: user.id } })).toMatchObject({ googleId: uid, appleId: uid });
    });
});
