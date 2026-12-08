'use strict';

// Storefront /checkout and /order refuse a sold-out dish (ITEM_SOLD_OUT) and
// a dish outside its section's serving window (ITEM_OUTSIDE_SERVING_HOURS)
// with a 409 before any order is written.

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 7, role: 'USER' }; next(); },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');

function appWith(prisma) {
    const app = express();
    app.use(express.json());
    app.set('prisma', prisma);
    app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
    // Anything that reaches the legacy handler would be an order write.
    app.use((req, res) => res.status(599).json({ reachedLegacyHandler: true }));
    return app;
}

function prismaWith(rows) {
    return {
        businessProduct: {
            // First call: the availability check (no isAvailable filter).
            findMany: jest.fn(async ({ where }) => (where.isAvailable === true ? rows.filter((r) => r.isAvailable) : rows)),
        },
        businessOrder: { findFirst: jest.fn(async () => null), create: jest.fn() },
    };
}

test('checkout refuses a sold-out dish with ITEM_SOLD_OUT', async () => {
    const prisma = prismaWith([{ id: 'p1', isAvailable: false, catalogSection: null }]);
    const res = await request(appWith(prisma))
        .post('/api/storefront/biz-1/checkout')
        .send({ items: [{ productId: 'p1', quantity: 1 }] });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'ITEM_SOLD_OUT', productIds: ['p1'] });
    expect(prisma.businessOrder.create).not.toHaveBeenCalled();
});

test('checkout refuses a dish outside its serving window', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] }).setSystemTime(new Date('2026-12-07T20:00:00Z'));
    try {
        const prisma = prismaWith([{ id: 'p1', isAvailable: true, catalogSection: { isActive: true, availableFrom: '06:00', availableTo: '11:00' } }]);
        const res = await request(appWith(prisma))
            .post('/api/storefront/biz-1/checkout')
            .send({ items: [{ productId: 'p1', quantity: 1 }] });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ITEM_OUTSIDE_SERVING_HOURS');
    } finally {
        jest.useRealTimers();
    }
});

test('single-item order refuses a sold-out dish', async () => {
    const prisma = prismaWith([{ id: 'p1', isAvailable: false, catalogSection: null }]);
    const res = await request(appWith(prisma))
        .post('/api/storefront/biz-1/order')
        .send({ productId: 'p1', quantity: 1 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ITEM_SOLD_OUT');
});
