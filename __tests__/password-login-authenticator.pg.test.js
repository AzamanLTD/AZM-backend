// __tests__/password-login-authenticator.pg.test.js
// =============================================================================
// Password login with the authenticator, against real PostgreSQL: the code is
// claimed in the table every other code check uses, so it opens one session
// even when two logins send it at once, and a code already spent elsewhere
// opens none.
// =============================================================================
'use strict';

const express = require('express');
const request = require('supertest');
const speakeasy = require('speakeasy');

const DB_URL = process.env.TEST_DATABASE_URL;
const IS_CI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';

if (!DB_URL && IS_CI) {
    test('the password login proofs need TEST_DATABASE_URL in CI', () => {
        throw new Error('TEST_DATABASE_URL is not set in CI, and a skipped suite must not pass.');
    });
}

const run = DB_URL ? describe : describe.skip;

run('password login with the authenticator (real PostgreSQL)', () => {
    const { PrismaClient } = require('@prisma/client');
    const { seedUser, TEST_PASSWORD } = require('./helpers/factories');
    const { verifyAndClaimTotp } = require('../src/services/totpStepClaimService');
    let prisma;
    let app;
    const seeded = [];

    beforeAll(() => {
        prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
        app = express();
        app.set('prisma', prisma);
        app.use(express.json());
        app.use('/api/auth', require('../routes/authRoutes'));
    });

    afterAll(async () => {
        const where = { userId: { in: seeded } };
        await prisma.totpStepClaim.deleteMany({ where });
        await prisma.refreshToken.deleteMany({ where });
        await prisma.$disconnect();
    });

    const person = async () => {
        const secret = speakeasy.generateSecret({ length: 20 }).base32;
        const user = await seedUser(prisma, { isTwoFactorEnabled: true, twoFactorSecret: secret, availableBalance: 0 });
        seeded.push(user.id);
        return {
            user,
            secret,
            code: () => speakeasy.totp({ secret, encoding: 'base32' }),
            login: (path, body = {}) => request(app).post(`/api/auth${path}`).send({ email: user.email, password: TEST_PASSWORD, ...body }),
            sessions: () => prisma.refreshToken.count({ where: { userId: user.id } }),
        };
    };

    test('the password alone opens nothing', async () => {
        const p = await person();
        for (const path of ['/login', '/business-session/login']) {
            const res = await p.login(path);
            expect([res.status, res.body.code]).toEqual([403, 'SSO_TOTP_REQUIRED']);
        }
        expect(await p.sessions()).toBe(0);
    });

    test('two logins with one code at the same time open one session', async () => {
        const p = await person();
        const totpToken = p.code();
        const answers = await Promise.all([p.login('/login', { totpToken }), p.login('/business-session/login', { totpToken })]);
        expect(answers.map((r) => r.status).sort()).toEqual([200, 403]);
        expect(answers.find((r) => r.status === 403).body.code).toBe('SSO_TOTP_DENIED');
        expect(await p.sessions()).toBe(1);
    });

    test('a code already spent on something else opens nothing', async () => {
        const p = await person();
        const totpToken = p.code();
        expect((await verifyAndClaimTotp({ prisma, userId: p.user.id, secret: p.secret, token: totpToken })).ok).toBe(true);
        const res = await p.login('/login', { totpToken });
        expect([res.status, res.body.code]).toEqual([403, 'SSO_TOTP_DENIED']);
        expect(await p.sessions()).toBe(0);
    });

    test('five wrong codes lock the account', async () => {
        const p = await person();
        for (let i = 0; i < 5; i += 1) expect((await p.login('/login', { totpToken: 'not-a-code' })).status).toBe(403);
        expect((await p.login('/login', { totpToken: p.code() })).status).toBe(423);
        expect(await p.sessions()).toBe(0);
    });
});
