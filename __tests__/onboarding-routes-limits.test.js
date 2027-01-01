// =============================================================================
// The onboarding routes through Express (14 Dec 2026): the handle check is
// rate limited and public, the hold is rate limited, and a referral code is
// guarded by sign-in and by a limit on FAILED tries only.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { makeFakePrisma } = require('../test-support/onboarding-fake-prisma');


function buildApp(prisma) {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.set('prisma', prisma);
    app.use('/api/handles', require('../routes/handleRoutes'));
    app.use('/api/referrals', require('../routes/referralRoutes'));
    return app;
}
let n = 0;
const freshAddress = () => { n += 1; return `203.0.${Math.floor(n / 250)}.${(n % 250) + 1}`; };

describe('GET /api/handles/check', () => {
    test('is public (no sign-in) and answers available or taken', async () => {
        const app = buildApp(makeFakePrisma({ users: [{ username: 'Ama_K' }] }));
        const ip = freshAddress();
        const short = await request(app).get('/api/handles/check?handle=kofi').set('X-Forwarded-For', ip);
        expect(short.body).toMatchObject({ available: false, status: 'INVALID' });
        const free = await request(app).get('/api/handles/check?handle=kofi9').set('X-Forwarded-For', ip);
        expect(free.statusCode).toBe(200);
        expect(free.body.available).toBe(true);
        const taken = await request(app).get('/api/handles/check?handle=ama_k').set('X-Forwarded-For', ip);
        expect(taken.body).toMatchObject({ available: false, status: 'TAKEN' });
    });

    test('the 31st check in a minute from one address is refused with 429; another address is not', async () => {
        const app = buildApp(makeFakePrisma());
        const ip = freshAddress();
        let last;
        for (let i = 0; i < 30; i += 1) {
            last = await request(app).get('/api/handles/check?handle=kofi').set('X-Forwarded-For', ip);
            expect(last.statusCode).toBe(200);
        }
        last = await request(app).get('/api/handles/check?handle=kofi').set('X-Forwarded-For', ip);
        expect(last.statusCode).toBe(429);
        expect(last.body.success).toBe(false);
        const other = await request(app).get('/api/handles/check?handle=kofi').set('X-Forwarded-For', freshAddress());
        expect(other.statusCode).toBe(200);
    });
});

describe('POST /api/handles/hold', () => {
    test('the 11th hold in a minute from one address is refused with 429', async () => {
        const app = buildApp(makeFakePrisma());
        const ip = freshAddress();
        let last;
        for (let i = 0; i < 10; i += 1) {
            last = await request(app).post('/api/handles/hold').set('X-Forwarded-For', ip).send({ handle: `name_${i}x`, deviceId: `device_${String(i).padStart(16, '0')}` });
            expect(last.statusCode).toBe(201);
        }
        last = await request(app).post('/api/handles/hold').set('X-Forwarded-For', ip).send({ handle: 'name_last', deviceId: 'device_LLLLLLLLLLLLLLLL' });
        expect(last.statusCode).toBe(429);
    });
});

describe('POST /api/referrals/apply', () => {
    test('needs sign-in', async () => {
        const app = buildApp(makeFakePrisma());
        const res = await request(app).post('/api/referrals/apply').set('X-Forwarded-For', freshAddress()).send({ code: 'AMA10' });
        expect(res.statusCode).toBe(401);
    });

    // The router minus sign-in (protect needs a database): the same limiter and
    // controller, with a fixed person.
    const personApp = (prisma, id) => {
        const { referralAttemptLimiter } = require('../middleware/rateLimitMiddleware');
        const app = express();
        app.set('trust proxy', true);
        app.use(express.json());
        app.set('prisma', prisma);
        app.use((req, res, next) => { req.user = { id }; next(); });
        app.post('/apply', referralAttemptLimiter, require('../controllers/referralController').applyCode);
        return app;
    };
    const influencer = { id: 50, username: 'ama_k', email: 'a@x.test', influencerCode: 'AMA10' };

    test('five failed tries, then the sixth is refused with 429 even with a right code; another person is not affected', async () => {
        const person = 9100;
        const prisma = makeFakePrisma({ users: [influencer, { id: person, username: 'p1', createdAt: new Date() }, { id: person + 1, username: 'p2', createdAt: new Date() }] });
        const app = personApp(prisma, person);
        const ip = freshAddress();
        for (let i = 0; i < 5; i += 1) {
            const r = await request(app).post('/apply').set('X-Forwarded-For', ip).send({ code: 'NOPE99' });
            expect(r.statusCode).toBe(404);
        }
        const blocked = await request(app).post('/apply').set('X-Forwarded-For', ip).send({ code: 'AMA10' });
        expect(blocked.statusCode).toBe(429);
        expect(prisma._writes).toHaveLength(0);
        const other = await request(personApp(prisma, person + 1)).post('/apply').set('X-Forwarded-For', freshAddress()).send({ code: 'AMA10' });
        expect(other.statusCode).toBe(200);
    });

    test('an accepted try is not counted against the five', async () => {
        const person = 9300;
        const prisma = makeFakePrisma({ users: [influencer, { id: person, username: 'p3', createdAt: new Date() }] });
        const app = personApp(prisma, person);
        const ip = freshAddress();
        expect((await request(app).post('/apply').set('X-Forwarded-For', ip).send({ code: 'AMA10' })).statusCode).toBe(200);
        // Now five refusals (already has a code): all five get through, the sixth is limited.
        for (let i = 0; i < 5; i += 1) expect((await request(app).post('/apply').set('X-Forwarded-For', ip).send({ code: 'AMA10' })).statusCode).toBe(409);
        expect((await request(app).post('/apply').set('X-Forwarded-For', ip).send({ code: 'AMA10' })).statusCode).toBe(429);
    });
});
