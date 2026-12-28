// =============================================================================
// Rate limits through the whole route registry: each limiter counts a request
// once, a working restaurant stays under its limits, and money stays limited.
//
// These tests run the registry itself (mountRoutes, as server.js calls it)
// with the real limiters. Every router it mounts is replaced by one that
// passes each request on, so a request meets every limiter of every mount it
// could fall through (the worst case), and a last handler answers it. The
// limiters' own counters are read through __hitsForTest.
//
// What was wrong:
//   - Business OS money routes (till sales, refunds, payroll, payouts) used
//     the person's wallet bucket (10 a minute), so a cashier's sales used up
//     their own wallet's allowance and the reverse.
//   - All of /api/dine-in, reads included, sat on that same bucket: the
//     waiter's screen polls its tabs every 20 seconds and adds a tab's lines
//     one request each, so it ran the waiter out of money requests.
//   - The general limiter counted per address only: everyone on a venue's
//     connection shared one 60 a minute. A restaurant's dashboard, kitchen
//     screen and dine-in screen send about 50 a minute between them with
//     nobody touching anything, so the next page load was refused.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const ROOT = path.join(__dirname, '..');
const REGISTRY = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'index.js'), 'utf8');

// ── The registry with every router passing requests on ──────────────────────
const pass = (req, res, next) => next();
const passRouter = () => {
    const r = (req, res, next) => next();
    // The shapes the registry reads off some route modules.
    Object.assign(r, {
        router: r, userRouter: r, adminRouter: r, publicRouter: r,
        customerRouter: r, staffRouter: r, tillRouter: r, salesRouter: r,
        imageUpload: { single: () => pass },
        vendorDocsUpload: { fields: () => pass },
    });
    return r;
};
const ROUTE_MODULES = [...new Set([...REGISTRY.matchAll(/require\('\.\.\/\.\.\/routes\/([^']+)'\)/g)].map((m) => m[1]))];
for (const mod of ROUTE_MODULES) jest.doMock(path.join(ROOT, 'routes', mod), () => passRouter());
jest.doMock(path.join(ROOT, 'middleware', 'authMiddleware'), () => ({ protect: pass, protectActive: pass, adminOnly: pass }));
jest.doMock(path.join(ROOT, 'services', 'productMedia'), () => ({ requireProductPhotoUploader: pass, isAllowedPhotoMime: () => true }));

// Whose business a money request is for is read before its handler
// (middleware/testingBusinessMoney): here every row is absent.
const EMPTY_DB = new Proxy({}, { get: (_, model) => (typeof model === 'string' && model !== 'then' ? { findUnique: async () => null, findFirst: async () => null } : undefined) });

// The limiter contract covers retained handlers even while Phase 1 refuses
// those requests before they reach a limiter. Exercise both registry modes.
function buildRegistry({ launch = false } = {}) {
    jest.doMock('../middleware/phaseOnePayments', () => launch
        ? jest.requireActual('../middleware/phaseOnePayments') : pass);
    let built;
    jest.isolateModules(() => {
        const limiters = require('../middleware/rateLimitMiddleware');
        const registry = require('../src/routes/index');
        const app = express();
        app.set('trust proxy', 1); // as server.js: the address is the one the proxy saw
        app.set('prisma', EMPTY_DB);
        app.use(express.json());
        registry.mountRoutes(app, limiters);
        app.use((req, res) => res.status(200).json({ ok: true }));
        built = { app, limiters, registry };
    });
    return built;
}

describe('Phase 1 production registry', () => {
    let app;
    beforeAll(() => { ({ app } = buildRegistry({ launch: true })); });

    test.each(['/p2p/complete', '/vendor/applications/a1/review', '/vendor/apply', '/ads/create'])(
        'retirement takes precedence over payment phase for POST %s', async url => {
            const result = await request(app).post('/api' + url).send({}).expect(403);
            expect(result.body.code).toBe('FEATURE_RETIRED');
        },
    );

    test.each([
        '/wallet/withdraw', '/wallet/internal-transfer', '/escrow/fund', '/escrow/satisfy',
        '/trades/initiate', '/trades/accept', '/business-os/payroll/disburse',
        '/business-os/finance/payout', '/business-os/orders/1/refund',
        '/dine-in/tabs/1/pay', '/business/invoices/1/pay',
    ])('refuses POST %s before it reaches a retained handler', async url => {
        const result = await request(app).post('/api' + url).send({}).expect(403);
        expect(result.body.code).toBe('EXTERNAL_PAYMENT_REQUIRED');
    });
});

const token = (id) => `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
let personSeq = 0;
let addressSeq = 0;
const freshPerson = () => 7000 + (personSeq += 1);
const freshAddress = () => { addressSeq += 1; return `198.51.${Math.floor(addressSeq / 250)}.${(addressSeq % 250) + 1}`; };

const send = (app, { method = 'get', url, person, address }) => {
    let req = request(app)[method](url).set('X-Forwarded-For', address);
    if (person) req = req.set('Authorization', token(person));
    return method === 'get' ? req : req.send({});
};

// How many times each limiter counted requests from this person and address.
async function counts(limiters, person, address) {
    const out = {};
    for (const tier of limiters.TIERS) {
        out[tier] = (person ? await limiters.__hitsForTest(tier, `user_${person}`) : 0)
            + await limiters.__hitsForTest(tier, address);
    }
    return out;
}
// The per-address ceiling counts every request the general limiter counts.
const only = (limiters, expected) => {
    const withCeiling = { generalAddress: expected.general || 0, ...expected };
    return Object.fromEntries(limiters.TIERS.map((t) => [t, withCeiling[t] || 0]));
};

// ── 1. Each limiter counts a request exactly once ───────────────────────────
describe('one request, one count per limiter', () => {
    let app;
    let limiters;
    beforeAll(() => { ({ app, limiters } = buildRegistry()); });

    // Every prefix the registry mounts, signed in and signed out.
    const prefixes = [...new Set([...REGISTRY.matchAll(/app\.(?:use|post)\('(\/api\/[^']*)'/g)].map((m) => m[1]))];

    test('the registry mounts the prefixes this test walks', () => {
        expect(prefixes.length).toBeGreaterThan(80);
        expect(prefixes).toEqual(expect.arrayContaining(['/api/business-os', '/api/dine-in', '/api/business', '/api/wallet', '/api/admin', '/api/storefront']));
    });

    test('every request under every prefix is counted by at least one limiter, and by none twice', async () => {
        const problems = [];
        for (const prefix of prefixes) {
            for (const signedIn of [true, false]) {
                for (const method of ['get', 'post']) {
                    const person = signedIn ? freshPerson() : null;
                    const address = freshAddress();
                    const url = `${prefix}/probe/deeper`;
                    const res = await send(app, { method, url, person, address });
                    const c = await counts(limiters, person, address);
                    const twice = Object.entries(c).filter(([, n]) => n > 1);
                    const total = Object.values(c).reduce((a, b) => a + b, 0);
                    if (res.status === 429 || twice.length || total === 0) problems.push({ method, url, signedIn, status: res.status, counts: c });
                }
            }
        }
        expect(problems).toEqual([]);
    });

    test.each([
        // [what, method, url, the limiters that count it]
        ['a Business OS read', 'get', '/api/business-os/finance/dashboard', { general: 1 }],
        ['a Business OS write that moves no money', 'post', '/api/business-os/restaurant/kds', { general: 1 }],
        ['a till sale', 'post', '/api/business-os/pos/order', { general: 1, businessMoney: 1 }],
        // Its own router answers it; the empty one here lets it pass on to the general limit.
        ['an item shown to the customer while it is rung up', 'put', '/api/business-os/pos/live/b-1', { general: 1, tillLive: 1 }],
        ['a payout request', 'post', '/api/business-os/finance/payout', { general: 1, businessMoney: 1 }],
        ['a refund', 'post', '/api/business-os/orders/ord-1/refund', { general: 1, businessMoney: 1 }],
        ['the waiter\'s tab list', 'get', '/api/dine-in/tabs', { general: 1 }],
        ['adding a line to a tab', 'post', '/api/dine-in/tabs/tab-1/items', { general: 1 }],
        ['finalizing a tab', 'post', '/api/dine-in/tabs/tab-1/finalize', { general: 1 }],
        ['a customer paying a tab from their wallet', 'post', '/api/dine-in/tabs/tab-1/pay', { general: 1, financial: 1 }],
        ['paying an invoice from the wallet', 'post', '/api/business/invoices/inv-1/pay', { general: 1, financial: 1 }],
        ['a portal read on /api/business', 'get', '/api/business/me', { general: 1 }],
        ['a product picture upload', 'post', '/api/business/upload/image', { general: 1 }],
        ['a wallet request', 'get', '/api/wallet/balance', { financial: 1 }],
        ['a withdrawal', 'post', '/api/withdraw/fiat', { financial: 1 }],
        ['a password attempt', 'post', '/api/auth/business-session/login', { auth: 1 }],
        ['restoring a portal session', 'post', '/api/auth/business-session', { session: 1 }],
        ['another auth request', 'get', '/api/auth/me', { general: 1 }],
        ['a control-plane request (four routers on one prefix)', 'get', '/api/admin/control-plane/summary', { general: 1 }],
        ['a storefront request (eight routers on one prefix)', 'get', '/api/storefront/me/draft', { general: 1 }],
        ['a payment provider callback', 'post', '/api/deposit/fiat/webhook', { webhook: 1 }],
        ['starting a passkey sign-in', 'post', '/api/security/webauthn/login/begin', { general: 1, auth: 1 }],
        ['finishing a passkey sign-in', 'post', '/api/security/webauthn/login/finish', { general: 1 }],
        ['another security request', 'get', '/api/security/webauthn/credentials', { general: 1 }],
    ])('%s is counted once by each limiter that applies, and by no other', async (what, method, url, expected) => {
        const person = freshPerson();
        const address = freshAddress();
        const res = await send(app, { method, url, person, address });
        expect(res.status).not.toBe(429);
        expect(await counts(limiters, person, address)).toEqual(only(limiters, expected));
    });

    test('a signed-in request is counted against the person, a signed-out one against the address', async () => {
        const person = freshPerson();
        const address = freshAddress();
        await send(app, { url: '/api/business-os/employees/me', person, address });
        expect(await limiters.__hitsForTest('general', `user_${person}`)).toBe(1);
        expect(await limiters.__hitsForTest('general', address)).toBe(0);
        await send(app, { url: '/api/business-os/employees/me', address });
        expect(await limiters.__hitsForTest('general', address)).toBe(1);
    });

    test('a forged token is counted against the sender\'s address, not the person it names', async () => {
        const victim = freshPerson();
        const address = freshAddress();
        const forged = `Bearer ${jwt.sign({ id: victim, tokenVersion: 0 }, 'not-the-server-secret')}`;
        await request(app).get('/api/business-os/employees/me').set('X-Forwarded-For', address).set('Authorization', forged);
        await request(app).post('/api/business-os/pos/order').set('X-Forwarded-For', address).set('Authorization', forged).send({});
        expect(await limiters.__hitsForTest('general', `user_${victim}`)).toBe(0);
        expect(await limiters.__hitsForTest('businessMoney', `user_${victim}`)).toBe(0);
        expect(await limiters.__hitsForTest('general', address)).toBe(2);
        expect(await limiters.__hitsForTest('businessMoney', address)).toBe(1);
    });

    test('an expired token is counted against the sender\'s address, not the person it names', async () => {
        const person = freshPerson();
        const address = freshAddress();
        const expired = `Bearer ${jwt.sign({ id: person, tokenVersion: 0, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET)}`;
        await request(app).get('/api/business-os/employees/me').set('X-Forwarded-For', address).set('Authorization', expired);
        expect(await limiters.__hitsForTest('general', `user_${person}`)).toBe(0);
        expect(await limiters.__hitsForTest('general', address)).toBe(1);
    });
});

// ── 1b. Tokens of many accounts do not multiply what one address may send ──
describe('one address, many accounts', () => {
    test(`one address is held to the ceiling, however many accounts' tokens it sends`, async () => {
        const { app, limiters } = buildRegistry();
        const ceiling = limiters.GENERAL_ADDRESS_CEILING;
        expect(ceiling).toBe(600);
        const address = freshAddress();
        // 50 requests per account stay under each person's 60.
        const people = Array.from({ length: ceiling / 50 }, () => freshPerson());
        const statuses = [];
        for (const person of people) {
            for (let i = 0; i < 50; i += 1) statuses.push((await send(app, { url: '/api/users/lookup/AZ-1', person, address })).status);
        }
        expect(statuses).toEqual(Array(ceiling).fill(200));
        const next = await send(app, { url: '/api/users/lookup/AZ-1', person: freshPerson(), address });
        expect(next.status).toBe(429);
        // The refusal says when to try again, and names the ceiling.
        expect(Number(next.headers['retry-after'])).toBeGreaterThan(0);
        expect(next.headers['ratelimit-limit']).toBe(String(ceiling));
        expect(next.body.message).toMatch(/this network/);
        // Another address is not held by it.
        expect((await send(app, { url: '/api/users/lookup/AZ-1', person: freshPerson(), address: freshAddress() })).status).toBe(200);
    });

    test('starting a passkey sign-in is held to 5 a minute per address, whatever tokens are attached', async () => {
        const { app } = buildRegistry();
        const address = freshAddress();
        const statuses = [];
        for (let i = 0; i < 6; i += 1) {
            statuses.push((await send(app, { method: 'post', url: '/api/security/webauthn/login/begin', person: freshPerson(), address })).status);
        }
        expect(statuses.slice(0, 5)).toEqual(Array(5).fill(200));
        expect(statuses[5]).toBe(429);
        // Password sign-in shares that allowance; finishing a passkey sign-in
        // (a signed answer, not a guess) does not spend it.
        expect((await send(app, { method: 'post', url: '/api/auth/login', address })).status).toBe(429);
        expect((await send(app, { method: 'post', url: '/api/security/webauthn/login/finish', address })).status).toBe(200);
    });
});

// ── 2. A working restaurant stays under its limits ─────────────────────────
// The requests the business portal sends (feat/portal-experience: Dashboard,
// the "today" strip, the kitchen screen, the dine-in screen, the till), for a
// restaurant whose screens share the venue's one connection.
const SHELL = [
    ['post', '/api/auth/business-session'],
    ['get', '/api/business/me'],
    ['get', '/api/business/notifications/unread-count'],
];
const DASHBOARD_LOAD = [
    ...SHELL,
    ['get', '/api/business-os/dashboard/at-risk'],
    ['get', '/api/business/orders/stats'],
    ['get', '/api/business/orders?limit=5'],
    ['get', '/api/business/orders?limit=50'],
    ['get', '/api/business-os/invoices/stats'],
    ['get', '/api/business/reservations/stats'],
    ['get', '/api/business/reviews/stats'],
    ['get', '/api/business-os/dashboard/employee-stats'],
    ['get', '/api/business-os/finance/dashboard?days=30'],
    ['get', '/api/business-os/finance/escrow-held'],
    ['get', '/api/business-os/restaurant/kds'],
    ['get', '/api/dine-in/tabs'],
    ['get', '/api/business-os/restaurant/86ed-items'],
];
// One minute of the dashboard left open: the 60-second figures once, the
// 30-second ones (recent orders, the "today" strip) twice, the bell once.
const DASHBOARD_MINUTE = [
    ['get', '/api/business/orders/stats'],
    ['get', '/api/business/orders?limit=50'],
    ['get', '/api/business-os/invoices/stats'],
    ['get', '/api/business-os/dashboard/employee-stats'],
    ['get', '/api/business-os/dashboard/at-risk'],
    ['get', '/api/business-os/finance/dashboard?days=30'],
    ['get', '/api/business-os/finance/escrow-held'],
    ['get', '/api/business/notifications/unread-count'],
    ...Array(2).fill(null).flatMap(() => [
        ['get', '/api/business/orders?limit=5'],
        ['get', '/api/business-os/restaurant/kds'],
        ['get', '/api/dine-in/tabs'],
        ['get', '/api/business-os/restaurant/86ed-items'],
    ]),
];
const KITCHEN_STATUSES = ['NEW', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'];
const kitchenAll = () => KITCHEN_STATUSES.map((s) => ['get', `/api/business-os/restaurant/kds?status=${s}`]);
const KITCHEN_LOAD = [
    ...SHELL,
    ['get', '/api/business-os/restaurant/kds'],
    ['get', '/api/business-os/restaurant/kds/stats'],
    ['get', '/api/business-os/employees'],
    ['get', '/api/business-os/restaurant/86ed-items'],
    ...kitchenAll(),
];
// Every 15 seconds: the board, its figures, and on "All tickets" five boards.
const KITCHEN_MINUTE = Array(4).fill(null).flatMap(() => [
    ['get', '/api/business-os/restaurant/kds'],
    ['get', '/api/business-os/restaurant/kds/stats'],
    ...kitchenAll(),
]);
const DINE_IN_LOAD = [
    ...SHELL,
    ['get', '/api/dine-in/tabs'],
    ['get', '/api/business/products?limit=50&isActive=true'],
    ['get', '/api/business/products?limit=50&isActive=true&cursor=c2'],
    ['get', '/api/business/products?limit=50&isActive=true&cursor=c3'],
    ['get', '/api/business-os/tax-presets'],
    ['get', '/api/business/locations'],
    ['get', '/api/business/locations/loc-1/tables'],
];
// A table seated and served within the minute, the tab list polled every 20s.
const DINE_IN_MINUTE = [
    ...Array(3).fill(['get', '/api/dine-in/tabs']),
    ['post', '/api/dine-in/tabs'],
    ...Array(6).fill(['post', '/api/dine-in/tabs/tab-1/items']),
    ['post', '/api/business-os/restaurant/kds'],
    ['get', '/api/dine-in/tabs/tab-1'],
    ['post', '/api/dine-in/tabs/tab-1/finalize'],
];
const TILL_LOAD = [
    ...SHELL,
    ['get', '/api/business/products?limit=200'],
    ['get', '/api/business-os/tax-presets'],
];
// A busy till: a sale every ten seconds and one tab paid in cash.
const TILL_MINUTE = [
    ...Array(6).fill(['post', '/api/business-os/pos/order']),
    ['post', '/api/business-os/pos/cash-close-tab'],
];

describe('a restaurant on one connection', () => {
    const run = async (app, person, address, steps) => {
        const statuses = [];
        for (const [method, url] of steps) statuses.push((await send(app, { method, url, person, address })).status);
        return statuses;
    };

    test('one page load of the dashboard stays well under one person\'s limit', async () => {
        const { app, limiters } = buildRegistry();
        const owner = freshPerson();
        const address = freshAddress();
        const statuses = await run(app, owner, address, DASHBOARD_LOAD);
        expect(statuses.filter((s) => s === 429)).toEqual([]);
        const general = await limiters.__hitsForTest('general', `user_${owner}`);
        expect(general).toBe(DASHBOARD_LOAD.length - 1); // all but the session restore
        expect(general).toBeLessThan(30);
        // Reading the dine-in tabs did not touch the person's money allowance.
        expect(await limiters.__hitsForTest('financial', `user_${owner}`)).toBe(0);
    });

    test('owner, cook, waiter and cashier work a busy minute with no request refused', async () => {
        const { app, limiters } = buildRegistry();
        const address = freshAddress();
        const owner = freshPerson();
        const cook = freshPerson();
        const waiter = freshPerson();
        const cashier = freshPerson();
        const day = [
            [owner, [...DASHBOARD_LOAD, ...DASHBOARD_MINUTE, ...DASHBOARD_LOAD]], // and a reload
            [cook, [...KITCHEN_LOAD, ...KITCHEN_MINUTE]],
            [waiter, [...DINE_IN_LOAD, ...DINE_IN_MINUTE]],
            [cashier, [...TILL_LOAD, ...TILL_MINUTE]],
        ];
        const refused = [];
        let sent = 0;
        for (const [person, steps] of day) {
            const statuses = await run(app, person, address, steps);
            sent += steps.length;
            statuses.forEach((s, i) => { if (s === 429) refused.push([person, ...steps[i]]); });
        }
        expect(refused).toEqual([]);
        // Counted per address, as before, this minute was over 60 well before
        // the end: the venue's screens share one connection.
        expect(sent).toBeGreaterThan(120);
        for (const [person] of day) expect(await limiters.__hitsForTest('general', `user_${person}`)).toBeLessThan(60);
        expect(await limiters.__hitsForTest('generalAddress', address)).toBeLessThan(limiters.GENERAL_ADDRESS_CEILING / 3);
        // The waiter's screen used none of the waiter's money allowance, and
        // the cashier's sales none of the cashier's wallet allowance.
        expect(await limiters.__hitsForTest('financial', `user_${waiter}`)).toBe(0);
        expect(await limiters.__hitsForTest('financial', `user_${cashier}`)).toBe(0);
        expect(await limiters.__hitsForTest('businessMoney', `user_${cashier}`)).toBe(TILL_MINUTE.length);
    });

    test('one person is still held to 60 a minute', async () => {
        const { app } = buildRegistry();
        const person = freshPerson();
        const address = freshAddress();
        const statuses = await run(app, person, address, Array(61).fill(['get', '/api/business-os/employees/me']));
        expect(statuses.slice(0, 60)).toEqual(Array(60).fill(200));
        expect(statuses[60]).toBe(429);
        // A colleague on the same connection is not held by it.
        expect((await send(app, { url: '/api/business-os/employees/me', person: freshPerson(), address })).status).toBe(200);
    });

    test('requests without a valid token are still held to 60 a minute per address', async () => {
        const { app } = buildRegistry();
        const address = freshAddress();
        const statuses = await run(app, null, address, Array(61).fill(['get', '/api/marketplace/items']));
        expect(statuses.slice(0, 60)).toEqual(Array(60).fill(200));
        expect(statuses[60]).toBe(429);
    });
});

// ── 3. Money routes are still limited ───────────────────────────────────────
describe('money routes', () => {
    const burst = async (app, person, address, method, url, n) => {
        const statuses = [];
        for (let i = 0; i < n; i += 1) statuses.push((await send(app, { method, url, person, address })).status);
        return statuses;
    };

    test.each([
        ['a till sale', 'post', '/api/business-os/pos/order'],
        ['a cash close of a tab', 'post', '/api/business-os/pos/cash-close-tab'],
        ['payroll', 'post', '/api/business-os/payroll/disburse'],
        ['a refund', 'post', '/api/business-os/orders/ord-1/refund'],
        ['a payout request', 'post', '/api/business-os/finance/payout'],
        ['a customer paying a tab', 'post', '/api/dine-in/tabs/tab-1/pay'],
        ['paying an invoice', 'post', '/api/business/invoices/inv-1/pay'],
        ['a withdrawal', 'post', '/api/withdraw/fiat'],
        ['a wallet request', 'post', '/api/wallet/send'],
    ])('%s: 10 a minute per person, the 11th is refused', async (what, method, url) => {
        const { app } = buildRegistry();
        const person = freshPerson();
        const address = freshAddress();
        const statuses = await burst(app, person, address, method, url, 11);
        expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
        expect(statuses[10]).toBe(429);
    });

    test('a cashier\'s sales and the same person\'s wallet have separate allowances, each still 10', async () => {
        const { app } = buildRegistry();
        const person = freshPerson();
        const address = freshAddress();
        expect(await burst(app, person, address, 'post', '/api/business-os/pos/order', 10)).toEqual(Array(10).fill(200));
        // The sales are spent; the wallet is untouched.
        expect(await burst(app, person, address, 'post', '/api/wallet/send', 10)).toEqual(Array(10).fill(200));
        expect((await send(app, { method: 'post', url: '/api/business-os/pos/order', person, address })).status).toBe(429);
        expect((await send(app, { method: 'post', url: '/api/wallet/send', person, address })).status).toBe(429);
        // A business payout shares the till's allowance; a tab payment the wallet's.
        expect((await send(app, { method: 'post', url: '/api/business-os/finance/payout', person, address })).status).toBe(429);
        expect((await send(app, { method: 'post', url: '/api/dine-in/tabs/tab-1/pay', person, address })).status).toBe(429);
    });

    test('the dine-in screen\'s reads and writes do not use up the waiter\'s own wallet allowance', async () => {
        const { app } = buildRegistry();
        const waiter = freshPerson();
        const address = freshAddress();
        const steps = [...Array(20).fill(['get', '/api/dine-in/tabs']), ...Array(20).fill(['post', '/api/dine-in/tabs/tab-1/items'])];
        for (const [method, url] of steps) expect((await send(app, { method, url, person: waiter, address })).status).toBe(200);
        expect(await burst(app, waiter, address, 'post', '/api/wallet/send', 10)).toEqual(Array(10).fill(200));
    });
});

// ── 4. The lists the money limiters are put on ──────────────────────────────
// (That each listed route is one the real routers serve is checked in
// business-os-rate-limits.test.js, which loads the real routers.)
describe('the money route lists', () => {
    test('dine-in: only paying a tab', () => {
        const { registry } = buildRegistry();
        expect(registry.DINE_IN_MONEY_ROUTES).toEqual([['post', '/tabs/:tabId/pay']]);
    });

    test('the registry puts each list behind the limiter it names', () => {
        expect(REGISTRY).toMatch(/const dineInMoneyLimit = limitRoutes\(financialLimiter, DINE_IN_MONEY_ROUTES\);/);
        expect(REGISTRY).toMatch(/app\.use\('\/api\/dine-in', generalLimiter, dineInMoneyLimit, require\('\.\.\/\.\.\/routes\/dineInRoutes'\)\);/);
        expect(REGISTRY).toMatch(/mountBusinessOS\(app, \{ businessMoneyLimiter, generalLimiter, tillLiveLimiter \}\);/);
        expect(REGISTRY).toMatch(/limitRoutes\(businessMoneyLimiter, BUSINESS_OS_MONEY_ROUTES\)/);
        expect(REGISTRY).not.toMatch(/app\.use\('\/api\/dine-in', financialLimiter/);
        expect(REGISTRY).toMatch(/const passkeyLoginLimit = limitRoutes\(authLimiter, PASSKEY_LOGIN_ROUTES\);/);
        expect(REGISTRY).toMatch(/app\.use\('\/api\/security', generalLimiter, passkeyLoginLimit, require\('\.\.\/\.\.\/routes\/securityRoutes'\)\);/);
        const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
        expect(server).toMatch(/mountRoutes\(app, \{[^}]*\bbusinessMoneyLimiter\b/);
    });

    test('mountBusinessOS refuses to mount without the business money limiter', () => {
        const { registry, limiters } = buildRegistry();
        expect(() => registry.mountBusinessOS(express(), { financialLimiter: limiters.financialLimiter, generalLimiter: limiters.generalLimiter }))
            .toThrow(/business money limiter/);
    });
});
