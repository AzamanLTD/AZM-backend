/**
 * middleware/testingBusinessMoney: every request that would charge, pay out or
 * settle for one of Azaman's own testing businesses is refused, and passes
 * untouched for any other business.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { testingBusinessMoney, REFUSED, CASH_RECORDS } = require('../middleware/testingBusinessMoney');
const { STOPPED_POSTS } = require('../middleware/phaseOnePayments');
const registry = require('../src/routes/index');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-the-money-gate';
const OWNER = 7;

/** Every row belongs to one business, owned by OWNER. */
function stand({ isTesting, broken = false }) {
    const business = { id: 'biz-1', userId: OWNER, bizId: 'BIZ-1', isTesting, createdAt: new Date('2026-01-01') };
    const row = { id: 'row-1', businessProfileId: business.id, businessProfile: business, ticket: { businessProfile: business }, bill: { businessProfileId: business.id } };
    const read = (answer) => async () => { if (broken) throw new Error('unreachable'); return answer; };
    const prisma = new Proxy({}, {
        get: (_, model) => (typeof model !== 'string' || model === 'then' ? undefined : {
            findUnique: read(model === 'businessProfile' ? business : row),
            findFirst: read(model === 'businessProfile' ? business : row),
            findMany: read(model === 'businessProfile' ? [business] : []),
        }),
    });
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api', testingBusinessMoney());
    app.use((req, res) => res.status(200).json({ passed: true }));
    return app;
}

const token = `Bearer ${jwt.sign({ id: OWNER, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
// What makes each conditional route a payment.
const BODY = { payWith: 'GHS', currency: 'GHS', paymentMode: 'ESCROW', escrowId: 'esc-1', paid: true, paymentMethod: 'MOMO' };
const call = (app, method, path, { body = BODY, signedIn = true } = {}) => {
    const req = request(app)[method](`/api${path.replace(/:\w+/g, 'x1')}`);
    return (signedIn ? req.set('Authorization', token) : req).send(body);
};
const routes = REFUSED.map(([method, path]) => [method, path]);

describe('a testing business', () => {
    const app = stand({ isTesting: true });
    test.each(routes)('%s %s is refused in plain words', async (method, path) => {
        const res = await call(app, method, path);
        expect([res.status, res.body.code]).toEqual([403, 'TESTING_BUSINESS_NO_MONEY']);
        expect(res.body.message).toMatch(/testing business/);
    });

    test('ordering, booking and reserving without paying pass', async () => {
        const free = [
            ['/storefront/x1/checkout', { currency: 'GHS', paymentMode: 'DIRECT' }], ['/storefront/x1/order', { currency: 'GHS' }],
            ['/marketplace/business/x1/reservations', {}], ['/marketplace/transit/trips/x1/book', {}],
            ['/business-os/transit/reservations/x1/confirm', { paid: false }],
            ...CASH_RECORDS.map((path) => [path.replace(/:\w+/g, 'x1'), { paid: true }]),
            // Cash at the till is a record, marked as a test, and moves nothing.
            ['/business-os/pos/order', { paymentMethod: 'CASH' }], ['/business-os/pos/order', {}],
        ];
        for (const [path, body] of free) expect([path, (await call(app, 'post', path, { body })).body]).toEqual([path, { passed: true }]);
    });

    test('someone not signed in is left to the route, and nothing is read', async () => {
        const unread = stand({ isTesting: true, broken: true });
        for (const [method, path] of routes) expect((await call(unread, method, path, { signedIn: false })).body).toEqual({ passed: true });
    });
});

test.each(routes)('any other business: %s %s passes untouched', async (method, path) => {
    expect((await call(stand({ isTesting: false }), method, path)).body).toEqual({ passed: true });
});

test.each(routes)('when the business cannot be read, %s %s moves nothing', async (method, path) => {
    const res = await call(stand({ isTesting: true, broken: true }), method, path);
    expect([res.status, res.body.code]).toEqual([503, 'BUSINESS_CHECK_UNAVAILABLE']);
});

// A new route that moves a business's money must be refused here too.
test('every business payment the server knows of is on the list', () => {
    const covered = new Set(REFUSED.map(([, path]) => path));
    // Stopped or limited, but not a business taking or paying money: people's
    // own wallets, savings, trades and gifts, and money sent between friends.
    const PERSONAL = /^\/(vaults|savings|cross-border-susu|azm-|susu|wallet|finance|withdraw|deposit|multi-currency|conversations|smart-routes|shared-vaults|round-up|order-book|trades|p2p)/;
    // Handing an order over releases money only when some is held for it, and
    // a testing business never holds any.
    const HANDOVER = ['/business-os/shop/orders/handover', '/business-os/shop/orders/:orderId/handover'];
    // Cash the staff write down: a record marked as a test (testing-journeys.pg.test.js).
    const open = [...HANDOVER, ...CASH_RECORDS];
    const known = [
        ...STOPPED_POSTS.filter((path) => !PERSONAL.test(path)),
        ...registry.BUSINESS_OS_MONEY_ROUTES.map(([, path]) => `/business-os${path}`),
        ...registry.BUSINESS_MONEY_ROUTES.map(([, path]) => `/business${path}`),
        ...registry.DINE_IN_MONEY_ROUTES.map(([, path]) => `/dine-in${path}`),
        ...registry.SHARED_BILL_MONEY_ROUTES.map(([, path]) => `/shared-bills${path}`),
    ];
    expect(known.length).toBeGreaterThan(20);
    expect(known.filter((path) => !covered.has(path) && !open.includes(path))).toEqual([]);
});
