// =============================================================================
// GET /api/business-os/marketing/reviews — the portal's Reviews page.
//
// The page asked GET /api/business/reviews, which no route answers, so the
// business never saw its reviews there. This is the business-side list:
// its own reviews only, readable by marketing.view, reviews.view or
// reviews.respond, filtered by rating and source, shaped as the page reads it.
// Real router, real protect and requirePermission; Prisma is stubbed.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-reviews-list';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const OWNER = 1;
const REVIEWS_CLERK = 2;   // reviews.view only
const COOK = 3;            // no review right
const BIZ = { id: 'biz-A', userId: OWNER };

const EMPLOYMENTS = {
    2: { businessProfileId: 'biz-A', userId: 2, status: 'ACTIVE', role: 'STAFF', permissions: ['reviews.view'] },
    3: { businessProfileId: 'biz-A', userId: 3, status: 'ACTIVE', role: 'COOK', permissions: ['restaurant.kitchen.view'] },
};

function buildPrisma() {
    const calls = [];
    const prisma = {
        user: { findUnique: jest.fn(async ({ where }) => ({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, id: where.id })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => {
                if (where.userId !== undefined) return where.userId === OWNER ? { id: BIZ.id, userId: OWNER } : null;
                return where.id === BIZ.id ? { userId: OWNER } : null;
            }),
            findUnique: jest.fn(async () => BIZ),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => (EMPLOYMENTS[where.userId]
                ? { businessProfileId: 'biz-A', businessProfile: { id: 'biz-A' } } : null)),
            findUnique: jest.fn(async ({ where }) => EMPLOYMENTS[where.businessProfileId_userId.userId] || null),
        },
        businessReview: {
            findMany: jest.fn(async (args) => {
                calls.push(args);
                return [{
                    id: 'rv-1', businessProfileId: 'biz-A', rating: 4, comment: 'Lovely room', sourceType: 'RESERVATION',
                    reservationId: 'res-1', orderId: null, invoiceId: null, transitBookingId: null, photoUrls: null,
                    createdAt: new Date('2026-11-20T10:00:00Z'), businessResponse: 'Thank you!', businessResponseAt: new Date('2026-11-21T10:00:00Z'),
                    reviewer: { username: 'ama', displayName: 'Ama K.', azamanId: 'AZM-000000044' }, location: { label: 'Osu' },
                }];
            }),
        },
    };
    return { prisma, calls };
}

const app = (prisma) => {
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return a;
};
const token = (id) => jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET);
const get = (prisma, id, query = {}) => request(app(prisma)).get('/api/business-os/marketing/reviews').query(query).set('Authorization', `Bearer ${token(id)}`);

test('staff with reviews.view read their business reviews, shaped for the page', async () => {
    const { prisma, calls } = buildPrisma();
    const res = await get(prisma, REVIEWS_CLERK);
    expect(res.status).toBe(200);
    expect(calls[0].where).toEqual({ businessProfileId: 'biz-A', hiddenAt: null });
    expect(res.body.reviews[0]).toEqual(expect.objectContaining({
        id: 'rv-1', rating: 4, comment: 'Lovely room', source: 'reservation', verified: true,
        customerName: 'Ama K.', customerAzamanId: 'AZM-000000044', ownerResponse: 'Thank you!', location: 'Osu',
    }));
});

test('staff without a review right are refused', async () => {
    const { prisma, calls } = buildPrisma();
    const res = await get(prisma, COOK);
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
});

test('rating and source filter; bad values are refused', async () => {
    const { prisma, calls } = buildPrisma();
    expect((await get(prisma, OWNER, { rating: '5', source: 'order' })).status).toBe(200);
    expect(calls[0].where).toEqual({ businessProfileId: 'biz-A', hiddenAt: null, rating: 5, sourceType: 'ORDER' });
    expect((await get(prisma, OWNER, { rating: '9' })).status).toBe(400);
    expect((await get(prisma, OWNER, { source: 'gossip' })).status).toBe(400);
});

test('a business id in the query never chooses the business', async () => {
    const { prisma, calls } = buildPrisma();
    await get(prisma, OWNER, { businessProfileId: 'biz-B' });
    expect(calls[0].where.businessProfileId).toBe('biz-A');
});
