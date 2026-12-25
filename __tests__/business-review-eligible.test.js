// =============================================================================
// GET /api/business/reviews/eligible — what the signed-in customer can review.
//
// Real router, real protect and protectActive, real service. Prisma is an
// in-memory stand-in that applies the where, orderBy, take and select it is
// given, and refuses an operator it does not know. No database is used.
// =============================================================================
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-review-eligible';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// Reached through the store render service; nothing here may open a connection.
jest.mock('../src/lib/redisConnection', () => ({}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createReview, listReviewableSources } = require('../services/businessReviewService');

const ME = 40;
const OTHER = 41;
const day = (n) => new Date(Date.UTC(2026, 10, n));

const matches = (row, where) => Object.entries(where).every(([field, want]) => {
    if (want === null || typeof want !== 'object') return row[field] === want;
    if (Object.keys(want).join() === 'is' && want.is === null) return row[field] == null;
    if (Object.keys(want).join() === 'not' && Object.keys(want.not).join() === 'startsWith') {
        return typeof row[field] === 'string' && !row[field].startsWith(want.not.startsWith);
    }
    throw new Error(`The stand-in does not know this filter: ${field} ${JSON.stringify(want)}`);
});
const compare = (orderBy) => (a, b) => {
    for (const rule of orderBy) {
        const [field, direction] = Object.entries(rule)[0];
        if (a[field] > b[field]) return direction === 'desc' ? -1 : 1;
        if (a[field] < b[field]) return direction === 'desc' ? 1 : -1;
    }
    return 0;
};
const table = (rows) => ({
    findMany: jest.fn(async ({ where, orderBy, take, select }) => rows
        .filter((row) => matches(row, where)).sort(compare(orderBy)).slice(0, take)
        .map((row) => Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])))),
    findUnique: jest.fn(async ({ where }) => rows.find((row) => row.id === where.id) || null),
});

const order = (id, over = {}) => ({
    id, businessProfileId: 'biz-A', customerId: ME, status: 'COMPLETED', orderRef: `ORD-${id}`, review: null, createdAt: day(1), ...over,
});
const invoice = (id, over = {}) => ({
    id, businessProfileId: 'biz-A', customerId: ME, status: 'PAID', invoiceRef: `INV-${id}`, review: null, createdAt: day(1), ...over,
});

const buildPrisma = ({ orders = [], invoices = [], user = {}, owner = false, job = null } = {}) => ({
    businessProfile: { findFirst: jest.fn(async () => (owner ? { id: 'biz-A' } : null)) },
    businessEmployee: { findFirst: jest.fn(async ({ where }) => (job && job !== where.status.not ? { id: 'job' } : null)) },
    user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, ...user })) },
    businessOrder: table(orders),
    businessInvoice: table(invoices),
});
const app = (prisma) => {
    const a = express();
    a.set('prisma', prisma);
    a.use('/api/business', require('../routes/businessRoutes'));
    return a;
};
const get = (prisma, query = '?businessProfileId=biz-A', id = ME) => request(app(prisma))
    .get(`/api/business/reviews/eligible${query}`)
    .set('Authorization', `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
const noReads = (prisma) => {
    expect(prisma.businessOrder.findMany).not.toHaveBeenCalled();
    expect(prisma.businessInvoice.findMany).not.toHaveBeenCalled();
};

const ORDERS = [
    order('o-ok'),
    order('o-other-customer', { customerId: OTHER }),
    order('o-walk-in', { customerId: null }),
    order('o-other-business', { businessProfileId: 'biz-B' }),
    order('o-unfinished', { status: 'PAID' }),
    order('o-till', { orderRef: 'POS-MGK3X1-AB12C' }),
    order('o-reviewed', { review: { id: 'r-1', businessProfileId: 'biz-A' } }),
];
const INVOICES = [
    invoice('i-ok'),
    invoice('i-other-customer', { customerId: OTHER }),
    invoice('i-other-business', { businessProfileId: 'biz-B' }),
    invoice('i-unpaid', { status: 'SENT' }),
    invoice('i-reviewed', { review: { id: 'r-2', businessProfileId: 'biz-A' } }),
];

test('only my own reviewable purchases at this business, in the agreed shape', async () => {
    const res = await get(buildPrisma({ orders: ORDERS, invoices: INVOICES }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
        success: true,
        sources: [
            { sourceType: 'ORDER', id: 'o-ok', reference: 'ORD-o-ok' },
            { sourceType: 'INVOICE', id: 'i-ok', reference: 'INV-i-ok' },
        ],
    });
});

test('a customer id in the query never chooses the customer', async () => {
    const res = await get(buildPrisma({ orders: ORDERS, invoices: INVOICES }), `?businessProfileId=biz-A&customerId=${OTHER}`);
    expect(res.body.sources.map((s) => s.id)).toEqual(['o-ok', 'i-ok']);
});

test('nothing to review, or an unknown business, is an empty list', async () => {
    const res = await get(buildPrisma({ orders: ORDERS, invoices: INVOICES }), '?businessProfileId=biz-unknown');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, sources: [] });
});

test('the newest 20 of each kind, and one kind never crowds out the other', async () => {
    const orders = Array.from({ length: 25 }, (_, i) => order(`o-${i + 1}`, { createdAt: day(i + 1) }));
    const invoices = Array.from({ length: 22 }, (_, i) => invoice(`i-${i + 1}`, { createdAt: day(i + 1) }));
    const { body } = await get(buildPrisma({ orders, invoices }));
    const ids = (type) => body.sources.filter((s) => s.sourceType === type).map((s) => s.id);
    expect(ids('ORDER')).toEqual(Array.from({ length: 20 }, (_, i) => `o-${25 - i}`));
    expect(ids('INVOICE')).toEqual(Array.from({ length: 20 }, (_, i) => `i-${22 - i}`));
});

test.each([
    ['missing', ''],
    ['blank', '?businessProfileId=%20'],
    ['repeated', '?businessProfileId=biz-A&businessProfileId=biz-B'],
    ['a filter object', '?businessProfileId[not]=biz-A'],
])('a business id that is %s is refused before any purchase is read', async (_what, query) => {
    const prisma = buildPrisma({ orders: ORDERS, invoices: INVOICES });
    const res = await get(prisma, query);
    // An extended query parser yields an object, a simple one no value: both are refused.
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    noReads(prisma);
});

test('the owner and the staff of a business are offered nothing to review there', async () => {
    for (const inside of [{ owner: true }, { job: 'ACTIVE' }, { job: 'SUSPENDED' }]) {
        const res = await get(buildPrisma({ orders: ORDERS, invoices: INVOICES, ...inside }));
        expect(res.body).toEqual({ success: true, sources: [] });
    }
    // Somebody who left is a customer again.
    const left = await get(buildPrisma({ orders: ORDERS, invoices: INVOICES, job: 'TERMINATED' }));
    expect(left.body.sources).toHaveLength(2);
});

test('no sign-in, or a banned account, reads nothing', async () => {
    const anonymous = buildPrisma({ orders: ORDERS });
    expect((await request(app(anonymous)).get('/api/business/reviews/eligible?businessProfileId=biz-A')).status).toBe(401);
    noReads(anonymous);
    const banned = buildPrisma({ orders: ORDERS, user: { banStatus: 'BANNED' } });
    expect((await get(banned)).status).toBe(403);
    noReads(banned);
});

test('a failed read is an error, never an empty list, and leaks no detail', async () => {
    const prisma = buildPrisma();
    prisma.businessInvoice.findMany.mockRejectedValue(new Error('relation "BusinessInvoice" secret detail'));
    const res = await get(prisma);
    expect(res.status).toBe(500);
    expect(res.body.sources).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
});

test('the service refuses to run without a customer or a business', async () => {
    const prisma = buildPrisma({ orders: ORDERS });
    await expect(listReviewableSources(prisma, { businessProfileId: 'biz-A' })).rejects.toThrow('customerId is required.');
    await expect(listReviewableSources(prisma, { customerId: ME })).rejects.toThrow('businessProfileId is required.');
    noReads(prisma);
});

// The offer and the write must agree: every row is put to createReview as well.
test.each([
    ...ORDERS.map((row) => ['ORDER', row.id]),
    ...INVOICES.map((row) => ['INVOICE', row.id]),
])('createReview agrees with the list about %s %s', async (sourceType, id) => {
    const prisma = buildPrisma({ orders: ORDERS, invoices: INVOICES });
    const row = [...ORDERS, ...INVOICES].find((r) => r.id === id);
    const written = new Error('reached the write');
    prisma.$transaction = jest.fn(async (fn) => fn({
        businessReview: {
            create: async () => { throw row.review ? Object.assign(new Error('unique'), { code: 'P2002' }) : written; },
        },
    }));
    const offered = (await listReviewableSources(prisma, { businessProfileId: 'biz-A', customerId: ME })).some((s) => s.id === id);
    const error = await createReview(prisma, {
        businessProfileId: 'biz-A', reviewerId: ME, rating: 5, sourceType,
        [sourceType === 'ORDER' ? 'orderId' : 'invoiceId']: id,
    }).catch((e) => e);
    expect(error === written).toBe(offered);
});

test.each(['ORDER', 'INVOICE'])('a %s review cannot consume two purchase references', async (sourceType) => {
    await expect(createReview({}, {
        businessProfileId: 'biz-A', reviewerId: ME, rating: 5, sourceType,
        orderId: 'o-ok', invoiceId: 'i-ok',
    })).rejects.toThrow('Choose one order or one invoice');
});
