// =============================================================================
// Doors that were open, each with the request that used to walk through it.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'closed-doors-secret';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const http = require('http');
const express = require('express');
const request = require('supertest');

const answerOf = async (handler, req) => {
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await handler(req, res);
    return out;
};

describe('a business’s tickets', () => {
    const { listTickets } = require('../controllers/ticketController');
    const TICKETS = [
        { id: 't1', businessProfileId: 'shop', creatorId: 5, counterpartyId: 1, status: 'OPEN' },
        { id: 't2', businessProfileId: 'shop', creatorId: 6, counterpartyId: 1, status: 'OPEN' },
        { id: 't3', businessProfileId: 'other', creatorId: 5, counterpartyId: 2, status: 'OPEN' },
    ];
    const fits = (t, where) => Object.entries(where).every(([k, v]) => (k === 'OR' ? v.some((w) => fits(t, w)) : t[k] === v));
    const prisma = {
        businessProfile: { findUnique: async ({ where }) => (where.id === 'shop' ? { id: 'shop', userId: 1 } : null) },
        ticket: {
            findFirst: async ({ where }) => TICKETS.find((t) => fits(t, where)) || null,
            findMany: async ({ where }) => TICKETS.filter((t) => fits(t, where)),
        },
    };
    const list = (userId, query = {}) => answerOf(listTickets, { app: { get: () => prisma }, user: { id: userId }, query: { businessProfileId: 'shop', ...query } });

    test('a customer with one ticket sees that one, not the other customers’', async () => {
        const out = await list(5);
        expect(out.status).toBe(200);
        expect(out.body.tickets.map((t) => t.id)).toEqual(['t1']);
        expect((await list(5, { status: 'open' })).body.tickets.map((t) => t.id)).toEqual(expect.not.arrayContaining(['t2']));
    });
    test('the owner sees them all, a stranger none', async () => {
        expect((await list(1)).body.tickets.map((t) => t.id)).toEqual(['t1', 't2']);
        expect((await list(7)).status).toBe(403);
    });
});

describe('where a business’s events are sent', () => {
    const { safeWebPost } = require('../services/safeWebFetch');
    const PUBLIC = '93.184.215.14';
    let server; let got; let answer;
    beforeAll((done) => {
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => { got.push({ method: req.method, url: req.url, body, headers: req.headers }); answer(res); });
        });
        server.listen(0, '127.0.0.1', done);
    });
    afterAll((done) => { server.closeAllConnections(); server.close(done); });
    beforeEach(() => { got = []; answer = (res) => { res.writeHead(200); res.end('private words'); }; });
    const transport = {
        request: (url, { lookup, ...rest }, cb) => http.request({ ...rest, host: '127.0.0.1', port: server.address().port, path: url.pathname, headers: rest.headers }, cb),
    };
    const post = (url, hosts = [PUBLIC]) => safeWebPost(url, '{"a":1}', {
        timeoutMs: 2000, transport, headers: { 'X-AZM-Event': 'order.created' },
        resolve: async () => hosts.map((address) => ({ address })),
    });

    test('a public address gets the message, and what it answers is not read', async () => {
        expect(await post('https://shop.example/hook')).toEqual({ status: 200 });
        expect(got).toHaveLength(1);
        expect(got[0]).toMatchObject({ method: 'POST', url: '/hook', body: '{"a":1}' });
        expect(got[0].headers['x-azm-event']).toBe('order.created');
    });
    test.each([
        ['a name that points inside our network', 'https://inside.example/', ['10.0.0.4']],
        ['a name that points at the cloud’s own service', 'https://meta.example/', ['169.254.169.254']],
        ['one good and one private address', 'https://mixed.example/', [PUBLIC, '127.0.0.1']],
        ['this machine by number', 'https://127.0.0.1/', []],
        ['plain http', 'http://shop.example/', [PUBLIC]],
        ['another port', 'https://shop.example:6379/', [PUBLIC]],
    ])('%s is refused and nothing is sent', async (_name, url, hosts) => {
        await expect(post(url, hosts)).rejects.toMatchObject({ name: 'RefusedUrlError' });
        expect(got).toEqual([]);
    });
    test('a redirect is not followed', async () => {
        answer = (res) => { res.writeHead(302, { Location: 'https://127.0.0.1/admin' }); res.end(); };
        expect(await post('https://shop.example/')).toEqual({ status: 302 });
        expect(got).toHaveLength(1);
    });
    test('an address that can never be used is refused when it is saved', async () => {
        const ctrl = require('../controllers/webhookController');
        const prisma = { businessProfile: { findFirst: async () => ({ id: 'shop' }) }, businessWebhook: { create: jest.fn(async ({ data }) => data) } };
        const save = (url) => answerOf(ctrl.createEndpoint, { app: { get: () => prisma }, user: { id: 1 }, body: { url, events: ['order.created'] } });
        for (const url of ['https://127.0.0.1/', 'https://169.254.169.254/latest', 'https://[::1]/', 'https://shop.example:8080/', { href: 'https://x' }]) {
            expect((await save(url)).status).toBe(400);
        }
        expect(prisma.businessWebhook.create).not.toHaveBeenCalled();
        expect((await save('https://shop.example/hook')).body.success).toBe(true);
    });
    test('the reason kept says nothing of what this server can reach', () => {
        const { deliveryNote } = require('../services/webhookDispatcher/deliveryNote');
        expect(deliveryNote(new Error('connect ECONNREFUSED 10.0.0.4:443'))).toBe('Your address did not answer.');
        expect(deliveryNote(Object.assign(new Error('x'), { answered: 500 }))).toBe('Your address answered 500.');
    });
});

describe('guessing while the shared counter is down', () => {
    const limits = require('../middleware/rateLimitMiddleware');
    afterEach(() => { limits.__setRedisErroringForTest(false); jest.restoreAllMocks(); });
    const tries = async (limiter, n) => {
        const app = express();
        app.use(limiter, (req, res) => res.status(401).json({}));
        const out = [];
        for (let i = 0; i < n; i += 1) out.push((await request(app).post('/')).status);
        return out;
    };
    test.each([['authLimiter', 5], ['strictLimiter', 3], ['accountDeletionLimiter', 8], ['referralAttemptLimiter', 5], ['handleHoldLimiter', 10], ['earlyAccessLimiter', 10], ['handleCheckLimiter', 30]])(
        '%s still stops after %i', async (name, max) => {
            limits.__setRedisErroringForTest(true);
            const got = await tries(limits[name], max + 1);
            expect(got.slice(0, max)).toEqual(Array(max).fill(401));
            expect(got[max]).toBe(429);
        });
});

describe('the shared counter is tried again after it failed', () => {
    test('one failure rests it for 30 seconds, not until the server restarts', async () => {
        let limits; let calls = 0; let down = true;
        const saved = process.env.REDIS_URL;
        process.env.REDIS_URL = 'redis://stand-in:6379';
        jest.isolateModules(() => {
            jest.doMock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn(), call: jest.fn() })));
            jest.doMock('rate-limit-redis', () => ({
                RedisStore: class {
                    init() {}
                    async increment() { calls += 1; if (down) throw new Error('quota'); return { totalHits: 1, resetTime: new Date(Date.now() + 60000) }; }
                    async decrement() {}
                    async resetKey() {}
                },
            }));
            limits = require('../middleware/rateLimitMiddleware');
        });
        jest.dontMock('ioredis'); jest.dontMock('rate-limit-redis');
        if (saved === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = saved;
        const app = express();
        app.use(limits.sessionLimiter, (req, res) => res.json({}));
        await request(app).get('/');
        await request(app).get('/');
        expect(calls).toBe(1);
        down = false;
        const now = Date.now();
        jest.spyOn(Date, 'now').mockImplementation(() => now + 31_000);
        await request(app).get('/');
        expect(calls).toBe(2);
        jest.restoreAllMocks();
    });
});

describe('a copy of the business’s data', () => {
    const { toCSV } = require('../utils/csv');
    test('words that a spreadsheet would run are turned into plain text, numbers stay numbers', () => {
        const out = toCSV([
            { name: '=HYPERLINK("https://x.example","Refund")', note: '@SUM(1)', amount: -12.5, phone: '+233200000000' },
            { name: '\t=1+1', note: '-cmd|calc', amount: '-3.20', phone: null },
        ]).split('\n');
        expect(out[1]).toBe('"\'=HYPERLINK(""https://x.example"",""Refund"")",\'@SUM(1),-12.5,+233200000000');
        expect(out[2]).toBe("'\t=1+1,'-cmd|calc,-3.20,");
    });
    test('dates and exact amounts are written plainly', () => {
        const { Prisma } = require('@prisma/client');
        expect(toCSV([{ at: new Date('2026-12-25T10:00:00Z'), total: new Prisma.Decimal('19.90') }])).toBe('at,total\n2026-12-25T10:00:00.000Z,19.9');
    });
});

describe('a forgotten list of websites', () => {
    test.each([[undefined], [''], ['*']])('CORS_ORIGINS %p lets no website in, and the app goes on', async (value) => {
        const saved = process.env.CORS_ORIGINS;
        if (value === undefined) delete process.env.CORS_ORIGINS; else process.env.CORS_ORIGINS = value;
        const app = express();
        require('../src/middleware/appMiddleware').configureMiddleware(app, { IS_PRODUCTION: true });
        app.use((req, res) => res.json({ ok: true }));
        if (saved === undefined) delete process.env.CORS_ORIGINS; else process.env.CORS_ORIGINS = saved;
        const ask = () => request(app).get('/api/x').set('x-forwarded-proto', 'https');
        expect((await ask().set('Origin', 'https://anyone.example')).status).toBe(403);
        expect((await ask()).status).toBe(200);
    });
});

describe('the shop’s clock-in tablet', () => {
    test('there is one PIN door, the one that needs a signed-in business', () => {
        const registry = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/index.js'), 'utf8');
        expect(registry).not.toMatch(/KioskRoutes/);
        const layers = require('../routes/businessOSRoutes').stack;
        const at = layers.findIndex((l) => l.route && l.route.path === '/kiosk/pin-auth');
        expect(at).toBeGreaterThan(0);
        const { protect } = require('../middleware/authMiddleware');
        expect(layers.slice(0, at).some((l) => !l.route && (l.handle === protect || /protect/i.test(l.name)))).toBe(true);
    });
});
