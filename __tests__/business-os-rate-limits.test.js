// =============================================================================
// Business OS rate limits: each limiter counts a request once, and the money
// limiter is on the routes that move money, not on every portal read.
//
// The route registry mounted the money limiter (10 a minute per person) on
// the whole /api/business-os prefix, twice, and the general limiter (60 a
// minute per address) three times. A request served by the last router
// passed all five, so a person had about 5 Business OS requests a minute
// before every page answered 429, and an office behind one address had about
// 20 general requests a minute between everyone in it.
//
// The general limiter now counts a signed-in request against the person (an
// office no longer shares one 60), and the Business OS money routes have a
// money bucket of their own, apart from the person's wallet.
//
// These tests mount the registry's own Business OS block (mountBusinessOS)
// with the real limiters and the real routers; only Prisma is a stand-in.
// Each app is built in a fresh module registry, so its limiters start empty.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 501;
const COLLEAGUE = 502;
const BIZ = 'biz-rate-limits';

function fakePrisma() {
    const business = { id: BIZ, userId: OWNER };
    const matches = (where = {}) => (where.id === undefined || where.id === BIZ)
        && (where.userId === undefined || where.userId === OWNER);
    return {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where } = {}) => (matches(where) ? business : null)),
            findUnique: jest.fn(async ({ where } = {}) => (matches(where) ? business : null)),
        },
        businessEmployee: {
            findFirst: jest.fn(async () => null),
            findUnique: jest.fn(async () => null),
        },
    };
}

function build() {
    let built;
    jest.isolateModules(() => {
        const limiters = require('../middleware/rateLimitMiddleware');
        const registry = require('../src/routes/index');
        const app = express();
        app.set('prisma', fakePrisma());
        app.use(express.json());
        registry.mountBusinessOS(app, { businessMoneyLimiter: limiters.businessMoneyLimiter, generalLimiter: limiters.generalLimiter, tillLiveLimiter: limiters.tillLiveLimiter });
        built = { app, limiters, registry };
    });
    return built;
}

const token = (id) => `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const read = (app, id) => request(app).get('/api/business-os/employees/me').set('Authorization', token(id));
const payout = (app, id) => request(app).post('/api/business-os/finance/payout').set('Authorization', token(id)).send({});

describe('ordinary Business OS reads', () => {
    test('a burst of reads by one person is not refused', async () => {
        const { app } = build();
        const statuses = [];
        for (let i = 0; i < 30; i += 1) statuses.push((await read(app, OWNER)).status);
        expect(statuses).toEqual(Array(30).fill(200));
    });

    test('people behind one address each get 60 a minute, then 429', async () => {
        const { app } = build();
        const statuses = [];
        for (let i = 0; i < 120; i += 1) statuses.push((await read(app, i % 2 ? COLLEAGUE : OWNER)).status);
        expect(statuses).toEqual(Array(120).fill(200));
        expect((await read(app, OWNER)).status).toBe(429);
        expect((await read(app, COLLEAGUE)).status).toBe(429);
    });

    test("requests without a valid token share the address's 60 a minute", async () => {
        const { app } = build();
        const anonymous = () => request(app).get('/api/business-os/employees/me');
        const statuses = [];
        for (let i = 0; i < 60; i += 1) statuses.push((await anonymous()).status);
        expect(statuses).toEqual(Array(60).fill(401));
        expect((await anonymous()).status).toBe(429);
        // A signed-in person at that address is not held by it.
        expect((await read(app, OWNER)).status).toBe(200);
    });

    test('a read is counted once, by the general limiter only', async () => {
        const { app } = build();
        const res = await read(app, OWNER);
        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe('60');
        expect(res.headers['ratelimit-remaining']).toBe('59');
    });
});

describe('routes that move money', () => {
    test('are still limited to 10 a minute per person: the 11th is refused', async () => {
        const { app } = build();
        const statuses = [];
        for (let i = 0; i < 10; i += 1) statuses.push((await payout(app, OWNER)).status);
        // Reached the handler every time (no amount sent), never refused by a limiter.
        expect(statuses).toEqual(Array(10).fill(400));
        expect((await payout(app, OWNER)).status).toBe(429);
        // Someone else at the same address keeps their own money allowance.
        expect((await payout(app, COLLEAGUE)).status).not.toBe(429);
    });

    test('a money request is counted once by each limiter', async () => {
        const { app } = build();
        const res = await payout(app, OWNER);
        expect(res.status).toBe(400);
        // The money limiter ran last and once: 9 of 10 left.
        expect(res.headers['ratelimit-limit']).toBe('10');
        expect(res.headers['ratelimit-remaining']).toBe('9');
        // The general limiter counted it once: a read now sees 58 of 60 left.
        expect((await read(app, OWNER)).headers['ratelimit-remaining']).toBe('58');
    });

    test('the money routes are POS sales, payroll, EWA, refunds, payouts, trip refunds, room bills paid in cash and shop handovers', () => {
        const { registry } = build();
        expect(registry.BUSINESS_OS_MONEY_ROUTES.map(([m, p]) => `${m.toUpperCase()} ${p}`).sort()).toEqual([
            'POST /employees/my-ewa-request',
            'POST /ewa/withdraw',
            'POST /finance/payout',
            'POST /hotel/stays/:reservationId/settle-cash',
            'POST /orders/:id/refund',
            'POST /payroll/disburse',
            'POST /pos/cash-close-tab',
            'POST /pos/cash-sale',
            'POST /pos/order',
            'POST /shop/orders/:orderId/handover',
            'POST /shop/orders/handover',
            'POST /transit/trips/:id/cancel',
        ]);
        expect(registry.BUSINESS_MONEY_ROUTES.map(([m, p]) => `${m.toUpperCase()} ${p}`)).toEqual(['POST /invoices/:invoiceId/pay']);
    });

    test('every listed money route is a route the routers really serve', () => {
        const { registry } = build();
        const served = (routers) => {
            const out = new Set();
            for (const router of routers) {
                for (const layer of router.stack) {
                    if (!layer.route) continue;
                    for (const m of Object.keys(layer.route.methods)) out.add(`${m} ${layer.route.path}`);
                }
            }
            return out;
        };
        const businessOS = served(['businessOSFinanceRoutes', 'businessOSInventoryRoutes', 'businessOSPosRoutes', 'businessOSStayFolioRoutes', 'businessOSRoutes']
            .map((name) => require(`../routes/${name}`))
            .concat(require('../routes/shopFulfilmentRoutes').staffRouter));
        for (const [m, p] of registry.BUSINESS_OS_MONEY_ROUTES) expect([m, p, businessOS.has(`${m} ${p}`)]).toEqual([m, p, true]);
        const business = served([require('../routes/businessRoutes')]);
        for (const [m, p] of registry.BUSINESS_MONEY_ROUTES) expect([m, p, business.has(`${m} ${p}`)]).toEqual([m, p, true]);
        const dineIn = served([require('../routes/dineInRoutes')]);
        for (const [m, p] of registry.DINE_IN_MONEY_ROUTES) expect([m, p, dineIn.has(`${m} ${p}`)]).toEqual([m, p, true]);
        // Not money, but listed the same way: passkey sign-in, behind the login limiter.
        const security = served([require('../routes/securityRoutes')]);
        for (const [m, p] of registry.PASSKEY_LOGIN_ROUTES) expect([m, p, security.has(`${m} ${p}`)]).toEqual([m, p, true]);
    });

    test("use a money bucket of their own, not the person's wallet bucket", async () => {
        const { app, limiters } = build();
        const wallet = express();
        wallet.use('/api/wallet', limiters.financialLimiter, (req, res) => res.json({ ok: true }));
        const send = () => request(wallet).post('/api/wallet/send').set('Authorization', token(OWNER));
        for (let i = 0; i < 10; i += 1) await payout(app, OWNER);
        expect((await payout(app, OWNER)).status).toBe(429);
        for (let i = 0; i < 10; i += 1) expect((await send()).status).toBe(200);
        expect((await send()).status).toBe(429);
    });

    test('the money limiter runs on each money route as mounted, and not on other writes', async () => {
        const { app } = build();
        // No credentials: the limiters run before sign-in is checked, so the
        // limit headers show which ones counted the request.
        const limitOf = async (method, url) => (await request(app)[method](url)).headers['ratelimit-limit'];
        const money = [
            ['post', '/api/business-os/pos/order'],
            ['post', '/api/business-os/pos/cash-sale'],
            ['post', '/api/business-os/pos/cash-close-tab'],
            ['post', '/api/business-os/payroll/disburse'],
            ['post', '/api/business-os/ewa/withdraw'],
            ['post', '/api/business-os/employees/my-ewa-request'],
            ['post', '/api/business-os/orders/ord-1/refund'],
            ['post', '/api/business-os/finance/payout'],
            ['post', '/api/business-os/transit/trips/trip-1/cancel'],
        ];
        for (const [m, url] of money) expect([url, await limitOf(m, url)]).toEqual([url, '10']);
        const other = [
            ['get', '/api/business-os/finance/dashboard'],
            ['get', '/api/business-os/orders/ord-1'],
            ['post', '/api/business-os/payroll/process'],
            ['post', '/api/business-os/ledger'],
            ['post', '/api/business-os/restaurant/inventory/item-1/restock'],
            ['post', '/api/business-os/orders/bulk-status'],
            ['get', '/api/business-os/transit/trips/trip-1/cancel'],
        ];
        for (const [m, url] of other) expect([url, await limitOf(m, url)]).toEqual([url, '60']);
    });

    test('the registry puts the invoice payment behind the money limiter', async () => {
        let limiters;
        let registry;
        jest.isolateModules(() => {
            limiters = require('../middleware/rateLimitMiddleware');
            registry = require('../src/routes/index');
        });
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'index.js'), 'utf8');
        expect(source).toMatch(/const businessMoneyLimit = limitRoutes\(financialLimiter, BUSINESS_MONEY_ROUTES\);/);
        expect(source).toMatch(/app\.use\('\/api\/business', generalLimiter, businessMoneyLimit, require\('\.\.\/\.\.\/routes\/businessRoutes'\)\);/);
        const app = express();
        app.use('/api/business', limiters.generalLimiter, registry.limitRoutes(limiters.financialLimiter, registry.BUSINESS_MONEY_ROUTES), (req, res) => res.json({ ok: true }));
        const pay = () => request(app).post('/api/business/invoices/inv-1/pay').set('Authorization', token(OWNER));
        for (let i = 0; i < 10; i += 1) expect((await pay()).status).toBe(200);
        expect((await pay()).status).toBe(429);
        // Reading invoices is not a payment.
        expect((await request(app).get('/api/business/invoices').set('Authorization', token(OWNER))).status).toBe(200);
    });
});

describe('admin requests', () => {
    // The registry mounts many routers under /api/admin, each behind the
    // general limiter: a withdrawals request passed it 3 times, an rbac,
    // war-room or susu request 4 times (about 15 to 20 admin requests a
    // minute). Replay the registry's own general-limiter mounts, in its
    // order, with routers that pass every request on (the worst case: a
    // request that falls through every router on its way).
    const registry = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'index.js'), 'utf8');
    const generalMounts = [...registry.matchAll(/app\.use\('([^']+)',\s*generalLimiter\b/g)].map((m) => m[1]);

    const replay = () => {
        let limiters;
        jest.isolateModules(() => { limiters = require('../middleware/rateLimitMiddleware'); });
        const app = express();
        for (const prefix of generalMounts) app.use(prefix, limiters.generalLimiter, (req, res, next) => next());
        app.use((req, res) => res.json({ ok: true }));
        return app;
    };
    const passes = (url) => generalMounts.filter((p) => url === p || url.startsWith(`${p}/`)).length;

    test.each([
        '/api/admin/withdrawals',
        '/api/admin/rbac/roles',
        '/api/admin/war-room/overview',
        '/api/admin/susu/groups',
        '/api/admin/control-plane/summary',
        '/api/storefront/me/draft',
    ])('%s is counted once by the general limiter', async (url) => {
        expect(passes(url)).toBeGreaterThanOrEqual(2);
        const app = replay();
        const res = await request(app).get(url);
        expect(res.status).toBe(200);
        expect([url, res.headers['ratelimit-remaining']]).toEqual([url, '59']);
    });

    test('an admin gets the full 60 a minute', async () => {
        const app = replay();
        const statuses = [];
        for (let i = 0; i < 60; i += 1) statuses.push((await request(app).get('/api/admin/rbac/roles')).status);
        expect(statuses).toEqual(Array(60).fill(200));
        expect((await request(app).get('/api/admin/rbac/roles')).status).toBe(429);
    });
});

describe('a limiter met on several mounts of one prefix', () => {
    test('counts the request once', async () => {
        let limiters;
        jest.isolateModules(() => { limiters = require('../middleware/rateLimitMiddleware'); });
        const app = express();
        const pass = (req, res, next) => next();
        // As /api/storefront and /api/admin are mounted: one limiter per router.
        for (let i = 0; i < 4; i += 1) app.use('/api/x', limiters.generalLimiter, pass);
        app.use('/api/x', limiters.financialLimiter, pass);
        app.use('/api/x', limiters.financialLimiter, (req, res) => res.json({ ok: true }));
        const res = await request(app).get('/api/x');
        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-remaining']).toBe('9');
        const statuses = [];
        for (let i = 0; i < 9; i += 1) statuses.push((await request(app).get('/api/x')).status);
        expect(statuses).toEqual(Array(9).fill(200));
        expect((await request(app).get('/api/x')).status).toBe(429);
    });
});
