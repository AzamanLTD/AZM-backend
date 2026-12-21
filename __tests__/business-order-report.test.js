// GET /api/business/order-report: one Ghana day beside the same day last
// month. Real router, protect and businessActor; Prisma is an in-memory stand-in
// that filters rows by the where the service sends.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-order-report';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Prisma } = require('@prisma/client');
const { getOrderReport } = require('../services/businessOrderReportService');

const OWNER = 1;
const STAFF = 2;
const STRANGER = 5;
const OTHER_OWNER = 7;
const ADMIN = 9;
const JOINED = new Date('2025-01-01T00:00:00.000Z');

const at = (text) => new Date(text);
const ghs = (completedAt, amountGhs, more = {}) => ({
    businessProfileId: 'biz-A', status: 'COMPLETED', currency: 'GHS', amountGhs, amountUsdc: null,
    createdAt: at(completedAt), completedAt: at(completedAt), ...more,
});

const matches = (row, where) => Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w) => matches(row, w));
    const have = row[key] ?? null;
    if (want && typeof want === 'object') {
        if ('not' in want) return have !== want.not;
        return have !== null && have >= want.gte && have < want.lt;
    }
    return have === want;
});

function stubPrisma(orders = [], { rights = null, employment = 'ACTIVE' } = {}) {
    const businesses = [
        { id: 'biz-A', userId: OWNER, createdAt: JOINED },
        { id: 'biz-B', userId: OTHER_OWNER, createdAt: JOINED },
    ];
    const find = (where) => businesses.find((b) => (where.userId !== undefined ? b.userId === where.userId : b.id === where.id)) || null;
    const employee = rights && { businessProfileId: 'biz-A', userId: STAFF, status: employment, role: 'STAFF', permissions: rights };
    return {
        user: {
            findUnique: jest.fn(async ({ where }) => ({
                id: where.id, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: JOINED,
                role: where.id === ADMIN ? 'ADMIN' : 'USER',
            })),
        },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => find(where)),
            findUnique: jest.fn(async ({ where }) => { const b = find(where); return b && { ...b }; }),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => (employee && where.userId === STAFF && employee.status === where.status
                ? { businessProfileId: 'biz-A', businessProfile: { id: 'biz-A' } } : null)),
            findUnique: jest.fn(async ({ where }) => {
                const k = where.businessProfileId_userId;
                return employee && k.userId === STAFF && k.businessProfileId === 'biz-A' ? employee : null;
            }),
        },
        businessOrder: {
            count: jest.fn(async ({ where }) => orders.filter((o) => matches(o, where)).length),
            aggregate: jest.fn(async ({ where }) => {
                const rows = orders.filter((o) => matches(o, where));
                return {
                    _count: { _all: rows.length },
                    _sum: { amountGhs: rows.length ? rows.reduce((s, o) => s.plus(o.amountGhs), new Prisma.Decimal(0)) : null },
                };
            }),
        },
        $transaction: jest.fn((reads) => Promise.all(reads)),
    };
}

const NOW = at('2026-12-21T10:15:00.000Z');
const report = (orders, date, more = {}) => getOrderReport(stubPrisma(orders), {
    businessProfileId: 'biz-A', joinedAt: JOINED, date, now: NOW, ...more,
});

describe('the figures', () => {
    test('a day, the same day last month, and both months to date', async () => {
        const out = await report([
            ghs('2026-12-20T00:00:00.000Z', '0.10'),
            ghs('2026-12-20T23:59:59.999Z', '0.20'),
            ghs('2026-12-21T00:00:00.000Z', '900.00'),          // the next day
            ghs('2026-12-03T09:00:00.000Z', '5.00'),            // this month
            ghs('2026-12-20T09:00:00.000Z', '77.00', { businessProfileId: 'biz-B' }),
            { businessProfileId: 'biz-A', status: 'CANCELLED', currency: 'GHS', amountGhs: '3.00', createdAt: at('2026-12-20T08:00:00Z') },
            ghs('2026-11-20T12:00:00.000Z', '40.00'),
            ghs('2026-11-01T00:00:00.000Z', '2.50'),
            ghs('2026-11-21T00:00:00.000Z', '800.00'),          // past the compared stretch
        ], '2026-12-20');
        expect(out).toEqual({
            date: '2026-12-20', previousDate: '2026-11-20', inProgress: false, asOf: NOW.toISOString(), currency: 'GHS',
            orders: 3, completed: 2, revenueGhs: '0.30', completedWithoutCedi: 0,
            previousOrders: 1, previousCompleted: 1, previousRevenueGhs: '40.00', previousCompletedWithoutCedi: 0,
            monthToDate: {
                from: '2026-12-01', to: '2026-12-20', previousFrom: '2026-11-01', previousTo: '2026-11-20',
                orders: 4, completed: 3, revenueGhs: '5.30', completedWithoutCedi: 0,
                previousOrders: 2, previousCompleted: 2, previousRevenueGhs: '42.50', previousCompletedWithoutCedi: 0,
            },
        });
    });

    test('a sale counts on the day it completed; one with no completion time on the day it was placed', async () => {
        const out = await report([
            ghs('2026-12-20T09:00:00Z', '10.00', { createdAt: at('2026-12-18T09:00:00Z') }),
            ghs('2026-12-20T09:00:00Z', '4.00', { completedAt: null }),
        ], '2026-12-20');
        expect(out).toMatchObject({ orders: 1, completed: 2, revenueGhs: '14.00' });
    });

    test('sales without a usable cedi amount are counted as left out, never converted', async () => {
        const old = ghs('2026-12-20T09:00:00Z', null, { currency: null, amountUsdc: '8.00' });
        const both = ghs('2026-12-20T09:00:00Z', '6.00', { amountUsdc: '1.00' });
        const mixed = await report([ghs('2026-12-20T09:00:00Z', '10.00'), old, both], '2026-12-20');
        expect(mixed).toMatchObject({ completed: 3, revenueGhs: '10.00', completedWithoutCedi: 2 });
        const none = await report([old], '2026-12-20');
        expect(none).toMatchObject({ completed: 1, revenueGhs: null, completedWithoutCedi: 1 });
        expect(JSON.stringify(mixed)).not.toMatch(/usdc/i);
    });

    test('a quiet day is a real zero; a period before the business joined is unknown', async () => {
        const out = await report([], '2026-12-20', { joinedAt: at('2026-12-10T08:00:00Z') });
        expect(out).toMatchObject({ orders: 0, completed: 0, revenueGhs: '0.00', completedWithoutCedi: 0 });
        expect(out).toMatchObject({ previousOrders: null, previousCompleted: null, previousRevenueGhs: null, previousCompletedWithoutCedi: null });
        expect(out.monthToDate).toMatchObject({ orders: 0, previousOrders: null, previousRevenueGhs: null });
    });

    test('is read in one snapshot', async () => {
        const prisma = stubPrisma();
        await getOrderReport(prisma, { businessProfileId: 'biz-A', now: NOW });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead' });
    });
});

describe('the day', () => {
    test.each([
        ['2026-03-31', '2026-02-28'],
        ['2024-03-31', '2024-02-29'],
        ['2026-05-31', '2026-04-30'],
        ['2026-01-31', '2025-12-31'],
        ['2026-02-28', '2026-01-28'],
    ])('%s is compared with %s', async (date, previousDate) => {
        expect(await report([], date)).toMatchObject({ date, previousDate, monthToDate: { previousTo: previousDate } });
    });

    test('with no date it is today in Ghana, still open', async () => {
        expect(await report([], undefined)).toMatchObject({ date: '2026-12-21', inProgress: true });
        expect(await report([], '2026-12-21')).toMatchObject({ inProgress: true });
    });

    test.each(['2026-02-30', '2026-13-01', '21-12-2026', '2026-12-20T00:00:00Z', '0001-01-31', ['2026-12-20', '2026-12-19']])(
        '%s is refused', async (date) => {
            await expect(report([], date)).rejects.toMatchObject({ code: 'INVALID_DATE', statusCode: 422 });
        },
    );

    test('a day that has not started is refused', async () => {
        await expect(report([], '2026-12-22')).rejects.toMatchObject({ code: 'FUTURE_DATE', statusCode: 422 });
    });
});

describe('the route', () => {
    const get = (prisma, id, { query = '?date=2026-01-15', role, scope } = {}) => {
        const app = express();
        app.set('prisma', prisma);
        app.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        app.use('/api/business', require('../routes/businessRoutes'));
        const token = jwt.sign({ id, tokenVersion: 0, ...(role ? { role } : {}) }, process.env.JWT_SECRET);
        const call = request(app).get(`/api/business/order-report${query}`).set('Authorization', `Bearer ${token}`);
        return scope ? call.set('x-admin-business-id', scope) : call;
    };
    const rows = [
        ghs('2026-01-15T09:00:00Z', '12.00'),
        ghs('2026-01-15T09:00:00Z', '99.00', { businessProfileId: 'biz-B' }),
    ];

    test('answers each owner for their own business only', async () => {
        const a = await get(stubPrisma(rows), OWNER);
        expect(a.status).toBe(200);
        expect(a.body).toMatchObject({ success: true, report: { date: '2026-01-15', previousDate: '2025-12-15', revenueGhs: '12.00' } });
        expect(a.headers['cache-control']).toBe('private, no-store');
        expect((await get(stubPrisma(rows), OTHER_OWNER)).body.report.revenueGhs).toBe('99.00');
    });

    test.each(['orders.view', 'orders.manage'])('answers staff with %s', async (right) => {
        const res = await get(stubPrisma(rows, { rights: [right] }), STAFF);
        expect(res.status).toBe(200);
        expect(res.body.report.revenueGhs).toBe('12.00');
    });

    test.each([
        ['staff without an order right', STAFF, { rights: ['retail.view'] }],
        ['staff who have left', STAFF, { rights: ['orders.view'], employment: 'TERMINATED' }],
        ['someone with no business', STRANGER, {}],
    ])('refuses %s, and reads no order', async (_who, id, options) => {
        const prisma = stubPrisma(rows, options);
        const res = await get(prisma, id);
        expect(res.status).toBe(403);
        expect(res.body.success).toBe(false);
        expect(prisma.businessOrder.count).not.toHaveBeenCalled();
    });

    test('answers an admin for the business they are scoped to', async () => {
        const res = await get(stubPrisma(rows), ADMIN, { role: 'ADMIN', scope: 'biz-B' });
        expect(res.status).toBe(200);
        expect(res.body.report.revenueGhs).toBe('99.00');
    });

    test('says what is wrong with a date', async () => {
        const res = await get(stubPrisma(rows), OWNER, { query: '?date=2026-02-30' });
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({ success: false, code: 'INVALID_DATE' });
        expect((await get(stubPrisma(rows), OWNER, { query: '?date=2999-01-01' })).body.code).toBe('FUTURE_DATE');
    });

    test('a failed read is an error, never zeros, and leaks nothing', async () => {
        const prisma = stubPrisma(rows);
        prisma.$transaction = jest.fn(async (reads) => { await Promise.all(reads); throw new Error('relation "BusinessOrder" broke'); });
        const res = await get(prisma, OWNER);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, message: 'The report could not be loaded. Try again.' });
    });
});
