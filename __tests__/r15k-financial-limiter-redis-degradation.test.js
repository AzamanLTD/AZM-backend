// __tests__/r15k-financial-limiter-redis-degradation.test.js
// r15 follow-up: the financial tier previously shared the fail-open posture of
// the other tiers — when the shared Redis store was unavailable (e.g. Upstash
// quota exhaustion, which in practice lasted DAYS), financial rate limiting was
// DISABLED ENTIRELY: trade/withdraw/escrow endpoints became unlimited for
// attackers for as long as Redis was down.
//
// The corrected contract: the financial tier FAILS SAFE. When Redis is
// unavailable it degrades to an in-process memory limiter with the SAME
// thresholds — the documented no-Redis posture (per-instance bound; N
// instances → N× the cap, the same class as single-box dev) — instead of an
// unbounded no-protection window.
//
// The degraded state is driven through the module's test hook (__setRedis-
// ErroringForTest), which flips exactly the flag a quota-exhausted or
// partitioned Upstash produces. No real Redis handle is needed to prove the
// routing contract: the hook feeds the same fallback the real store error
// takes (the fast path and the error path both call it).

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const middleware = require('../middleware/rateLimitMiddleware');

const buildApp = () => {
    const app = express();
    app.use('/api/fin', middleware.financialLimiter, (req, res) => res.json({ ok: true }));
    return app;
};

describe('r40.4: E2EE bundle limiter degradation when Redis is unavailable', () => {
    afterEach(() => middleware.__setRedisErroringForTest(false));

    // OPKs are a consumptive cryptographic resource: during a Redis outage
    // the bundle limiter must NOT fail open (r40.4 audit P2) — it degrades
    // to the in-process memory limiter with the same per-pair thresholds.
    const buildE2eeApp = () => {
        const app = express();
        app.get('/keys/:userId',
            (req, res, next) => { req.user = { id: Number(req.query.claimant) || 7 }; next(); },
            middleware.e2eeBundleLimiter,
            (req, res) => res.json({ ok: true }));
        return app;
    };

    test('DEGRADED: bundle claims are STILL bounded — 10 per pair pass, the 11th is 429 (never unlimited)', async () => {
        middleware.__setRedisErroringForTest(true);
        const app = buildE2eeApp();
        const statuses = [];
        for (let i = 0; i < 11; i++) {
            statuses.push((await request(app).get('/keys/victim-1')).status);
        }
        expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
        expect(statuses[10]).toBe(429);
    });

    test('DEGRADED: per-(claimant, target) pair buckets stay independent', async () => {
        middleware.__setRedisErroringForTest(true);
        const app = buildE2eeApp();
        for (let i = 0; i < 10; i++) await request(app).get('/keys/victim-1');
        expect((await request(app).get('/keys/victim-1')).status).toBe(429);
        // a different target pair is unaffected — per-pair keying survives degradation
        expect((await request(app).get('/keys/victim-2')).status).toBe(200);
        // and a different claimant against the original target too
        expect((await request(app).get('/keys/victim-1?claimant=8')).status).toBe(200);
    });
});

describe('r15k: financial tier degradation when Redis is unavailable', () => {
    afterEach(() => middleware.__setRedisErroringForTest(false));

    test('DEGRADED: financial endpoints are STILL limited — 10 pass, the 11th gets 429 (never unlimited)', async () => {
        middleware.__setRedisErroringForTest(true);
        const app = buildApp();
        const statuses = [];
        for (let i = 0; i < 11; i++) {
            statuses.push((await request(app).get('/api/fin')).status);
        }
        expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
        expect(statuses[10]).toBe(429);
    });

    test('DEGRADED: the verified-identity bucket contract is preserved (per-user buckets)', async () => {
        middleware.__setRedisErroringForTest(true);
        const app = buildApp();
        const SECRET = process.env.JWT_SECRET;
        const token = jwt.sign({ id: 9931 }, SECRET, { expiresIn: '1h' });
        let last = 0;
        for (let i = 0; i < 12; i++) {
            last = (await request(app).get('/api/fin').set('Authorization', `Bearer ${token}`)).status;
        }
        expect(last).toBe(429); // memory fallback enforces the same 10/min cap
    });

    test('DEGRADED: two different users keep independent buckets', async () => {
        middleware.__setRedisErroringForTest(true);
        const app = buildApp();
        const SECRET = process.env.JWT_SECRET;
        const t1 = jwt.sign({ id: 9941 }, SECRET, { expiresIn: '1h' });
        const t2 = jwt.sign({ id: 9942 }, SECRET, { expiresIn: '1h' });
        for (let i = 0; i < 10; i++) {
            expect((await request(app).get('/api/fin').set('Authorization', `Bearer ${t1}`)).status).toBe(200);
        }
        expect((await request(app).get('/api/fin').set('Authorization', `Bearer ${t1}`)).status).toBe(429);
        expect((await request(app).get('/api/fin').set('Authorization', `Bearer ${t2}`)).status).toBe(200);
    });

    test('RECOVERED: clearing the error flag returns the tier to its normal limiter', async () => {
        middleware.__setRedisErroringForTest(true);
        const app = buildApp();
        // Degraded limiter throttles at cap...
        let last = 0;
        for (let i = 0; i < 11; i++) {
            last = (await request(app).get('/api/fin/degraded-recovery-check')).status;
        }
        expect(last).toBe(429);
        // ...and the flag clears without side effects (new window via the
        // distinct path key; the normal limiter must operate again).
        middleware.__setRedisErroringForTest(false);
        last = (await request(app).get('/api/fin/recovered-check')).status;
        expect(last).toBe(200);
    });
});

// Redis failing for real: a store whose every call throws, as an exhausted or
// unreachable Upstash does. The money tiers (the wallet's and the business's)
// each fall back to a memory counter of their own; the general tier fails
// open, but one address is still held to the in-memory address ceiling.
describe('Redis down: each tier as the registry uses it', () => {
    const buildWithFailingRedis = () => {
        let limiters;
        const saved = process.env.REDIS_URL;
        process.env.REDIS_URL = 'redis://stand-in:6379';
        try {
            jest.isolateModules(() => {
                jest.doMock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
                jest.doMock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn(), call: jest.fn() })));
                jest.doMock('rate-limit-redis', () => ({
                    RedisStore: class {
                        constructor(options) { this.prefix = options.prefix; }
                        init() {}
                        async get() { throw new Error('Redis unavailable'); }
                        async increment() { throw new Error('Redis unavailable'); }
                        async decrement() { throw new Error('Redis unavailable'); }
                        async resetKey() { throw new Error('Redis unavailable'); }
                    },
                }));
                limiters = require('../middleware/rateLimitMiddleware');
            });
        } finally {
            if (saved === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = saved;
            jest.dontMock('../src/config/logger');
            jest.dontMock('ioredis');
            jest.dontMock('rate-limit-redis');
        }
        const app = express();
        app.use('/api/wallet', limiters.financialLimiter, (req, res) => res.json({ ok: true }));
        app.use('/api/till', limiters.businessMoneyLimiter, (req, res) => res.json({ ok: true }));
        app.use('/api/read', limiters.generalLimiter, (req, res) => res.json({ ok: true }));
        return { app, limiters };
    };
    const bearer = (id) => `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
    afterEach(() => middleware.__setRedisErroringForTest(false));

    test('the business money tier stays limited: 10 a minute per person, then 429', async () => {
        const { app, limiters } = buildWithFailingRedis();
        const statuses = [];
        for (let i = 0; i < 11; i++) statuses.push((await request(app).post('/api/till').set('Authorization', bearer(9951))).status);
        expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
        expect(statuses[10]).toBe(429);
        limiters.__setRedisErroringForTest(false);
    });

    test('the business money and wallet fallbacks are separate counters, each still 10', async () => {
        const { app, limiters } = buildWithFailingRedis();
        const till = () => request(app).post('/api/till').set('Authorization', bearer(9952));
        const wallet = () => request(app).post('/api/wallet').set('Authorization', bearer(9952));
        for (let i = 0; i < 10; i++) expect((await till()).status).toBe(200);
        expect((await till()).status).toBe(429);
        for (let i = 0; i < 10; i++) expect((await wallet()).status).toBe(200);
        expect((await wallet()).status).toBe(429);
        limiters.__setRedisErroringForTest(false);
    });

    test('the general tier fails open per person, but one address is still held to the ceiling', async () => {
        const { app, limiters } = buildWithFailingRedis();
        const ceiling = limiters.GENERAL_ADDRESS_CEILING;
        // One person past their 60: not refused while the store is down.
        const statuses = [];
        for (let i = 0; i < 70; i++) statuses.push((await request(app).get('/api/read').set('Authorization', bearer(9953))).status);
        expect(statuses).toEqual(Array(70).fill(200));
        // The address, counted in memory, still stops at the ceiling.
        for (let i = 70; i < ceiling; i++) expect((await request(app).get('/api/read')).status).toBe(200);
        expect((await request(app).get('/api/read')).status).toBe(429);
        limiters.__setRedisErroringForTest(false);
    });
});
