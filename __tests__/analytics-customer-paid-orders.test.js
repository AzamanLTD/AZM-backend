// =============================================================================
// Customer analytics count the orders the business was paid for, and average
// each currency over its own orders.
//
// GET /api/business-os/analytics/customer (the portal's Analytics reads it:
// staff see "30-day Revenue" as avgOrderValue x totalOrders) counted every
// order: unpaid, cancelled, refunded and disputed ones as orders and as
// revenue. And avgOrderValue, a USDC figure, divided the USDC total by the
// cedi orders too, whose money is in amountGhs. Only PAID, DELIVERED and
// COMPLETED orders count now; avgOrderValue is the USDC average over USDC
// orders, avgOrderValueGhs the cedi average over cedi orders, and each
// currency's revenue and order count are given beside them.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 700;
const BIZ = 'biz-analytics';

const ORDERS = [
    { customerId: 1, status: 'COMPLETED', currency: 'USDC', amountUsdc: '10.00000000', amountGhs: null },
    { customerId: 1, status: 'PAID', currency: null, amountUsdc: '30.00000000', amountGhs: null },     // legacy USDC
    { customerId: 2, status: 'DELIVERED', currency: 'GHS', amountUsdc: null, amountGhs: '150.00' },
    { customerId: 3, status: 'COMPLETED', currency: 'GHS', amountUsdc: null, amountGhs: '50.50' },
    { customerId: 4, status: 'CANCELLED', currency: 'USDC', amountUsdc: '500.00000000', amountGhs: null },
    { customerId: 4, status: 'REFUNDED', currency: 'USDC', amountUsdc: '700.00000000', amountGhs: null },
    { customerId: 5, status: 'AWAITING_PAYMENT', currency: 'GHS', amountUsdc: null, amountGhs: '900.00' },
    { customerId: 6, status: 'DISPUTED', currency: 'USDC', amountUsdc: '80.00000000', amountGhs: null },
].map((o, i) => ({ ...o, businessProfileId: BIZ, createdAt: new Date(Date.now() - i * 3600000) }));

function app() {
    const business = { id: BIZ, userId: OWNER, createdAt: new Date('2026-01-01') };
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && Array.isArray(v.in)) return v.in.includes(row[k]);
        if (v && typeof v === 'object' && (v.gte || v.lte)) return true;
        return row[k] === v;
    });
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where = {} } = {}) => ((where.id === undefined || where.id === BIZ) && (where.userId === undefined || where.userId === OWNER) ? business : null)),
            findUnique: jest.fn(async () => business),
        },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        businessOrder: { findMany: jest.fn(async ({ where }) => ORDERS.filter((o) => matches(o, where))) },
        businessReview: { findMany: jest.fn(async () => [{ rating: 4 }, { rating: 5 }]) },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return a;
}

const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;

describe('GET /api/business-os/analytics/customer', () => {
    test('counts only paid orders, and averages each currency over its own orders', async () => {
        const res = await request(app()).get('/api/business-os/analytics/customer').set('Authorization', auth);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual(expect.objectContaining({
            totalOrders: 4,
            uniqueCustomers: 3,
            ordersUsdc: 2,
            ordersGhs: 2,
            revenueUsdc: 40,
            revenueGhs: 200.5,
            avgOrderValue: 20,          // (10 + 30) / 2 USDC orders
            avgOrderValueGhs: 100.25,   // (150 + 50.50) / 2 cedi orders
        }));
        // Customer 1 ordered twice (paid): one repeat customer of three.
        expect(res.body.data.repeatRate).toBeCloseTo(100 / 3, 5);
    });

    // The portal multiplies avgOrderValue by totalOrders for staff; with cedi
    // orders present it should read revenueUsdc (or multiply by ordersUsdc).
    test('the USDC average times the USDC orders is the USDC actually paid', async () => {
        const { data } = (await request(app()).get('/api/business-os/analytics/customer').set('Authorization', auth)).body;
        expect(data.avgOrderValue * data.ordersUsdc).toBe(data.revenueUsdc);
    });
});
