/**
 * The early-access sign-up is open to people who are not signed in, so it is
 * rate limited: by person when a valid token is sent, by network address when
 * not. The real limiter runs here.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');

function buildApp() {
    const prisma = createStore({
        user: [10, 11].map((id) => ({ id, username: `u${id}`, role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, phoneHash: null })),
    });
    const app = express();
    app.set('trust proxy', true);
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/early-access', require('../routes/earlyAccessRoutes'));
    return { app, prisma };
}
let n = 0;
const freshAddress = () => { n += 1; return `198.51.${Math.floor(n / 250)}.${(n % 250) + 1}`; };
const token = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const FEATURES = ['save', 'susu', 'bills', 'send', 'wallet_tools'];

describe('POST /api/early-access is rate limited', () => {
    test('the 11th anonymous request in a minute from one address is a 429 and writes nothing; another address is fine', async () => {
        const { app, prisma } = buildApp();
        const ip = freshAddress();
        for (let i = 0; i < 10; i += 1) {
            const res = await request(app).post('/api/early-access').set('X-Forwarded-For', ip).send({ feature: FEATURES[i % 5], email: `p${i}@example.com` });
            expect(res.status).toBe(201);
        }
        const refused = await request(app).post('/api/early-access').set('X-Forwarded-For', ip).send({ feature: 'save', email: 'late@example.com' });
        expect(refused.status).toBe(429);
        expect(refused.body.success).toBe(false);
        expect(prisma.tables.earlyAccessSignup).toHaveLength(10);
        const other = await request(app).post('/api/early-access').set('X-Forwarded-For', freshAddress()).send({ feature: 'save', email: 'late@example.com' });
        expect(other.status).toBe(201);
    });

    test('a signed-in person is counted as that person, whatever address they use', async () => {
        const { app } = buildApp();
        for (let i = 0; i < 10; i += 1) {
            const res = await request(app).post('/api/early-access').set('Authorization', token(10)).set('X-Forwarded-For', freshAddress()).send({ feature: 'save' });
            expect([200, 201]).toContain(res.status);
        }
        const refused = await request(app).post('/api/early-access').set('Authorization', token(10)).set('X-Forwarded-For', freshAddress()).send({ feature: 'save' });
        expect(refused.status).toBe(429);
        const someoneElse = await request(app).post('/api/early-access').set('Authorization', token(11)).set('X-Forwarded-For', freshAddress()).send({ feature: 'save' });
        expect(someoneElse.status).toBe(201);
    });
});
