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

    // A walk-in till sale (customerId NULL) is an order and cedi revenue, but
    // nobody's: it was grouped under the key "null" as one customer, and as a
    // repeat customer once there were two of them.
    test('walk-in sales count as orders and revenue, never as a customer or a repeat', async () => {
        const walkIns = [
            { customerId: null, status: 'COMPLETED', currency: 'GHS', amountUsdc: null, amountGhs: '24.70' },
            { customerId: null, status: 'COMPLETED', currency: 'GHS', amountUsdc: null, amountGhs: '12.35' },
        ].map((o) => ({ ...o, businessProfileId: BIZ, createdAt: new Date() }));
        ORDERS.push(...walkIns);
        try {
            const { data } = (await request(app()).get('/api/business-os/analytics/customer').set('Authorization', auth)).body;
            expect(data).toEqual(expect.objectContaining({
                totalOrders: 6,
                uniqueCustomers: 3,     // customers 1, 2 and 3: not "null"
                walkInOrders: 2,
                ordersGhs: 4,
                revenueGhs: 237.55,     // 150 + 50.50 + 24.70 + 12.35
            }));
            expect(data.repeatRate).toBeCloseTo(100 / 3, 5);
        } finally {
            ORDERS.splice(ORDERS.length - walkIns.length, walkIns.length);
        }
    });

    // The live till recorded every sale against the cashier, so production
    // holds till sales whose customer is a member of staff. They are walk-in
    // sales here too, not a customer who keeps coming back.
    test('an old till sale recorded against the cashier is a walk-in, not a customer', async () => {
        const CASHIER = 9;
        const tillSales = [
            { customerId: CASHIER, orderRef: 'POS-MGK3X1-AB12C', status: 'COMPLETED', currency: null, amountUsdc: '4.00000000', amountGhs: null },
            { customerId: CASHIER, orderRef: 'POS-1764500000000-42', status: 'COMPLETED', currency: null, amountUsdc: '6.00000000', amountGhs: null },
        ].map((o) => ({ ...o, businessProfileId: BIZ, createdAt: new Date() }));
        ORDERS.push(...tillSales);
        try {
            const { data } = (await request(app()).get('/api/business-os/analytics/customer').set('Authorization', auth)).body;
            expect(data).toEqual(expect.objectContaining({
                totalOrders: 6,
                uniqueCustomers: 3,     // not the cashier
                walkInOrders: 2,
                ordersUsdc: 4,
                revenueUsdc: 50,        // still revenue: 10 + 30 + 4 + 6
            }));
            expect(data.repeatRate).toBeCloseTo(100 / 3, 5); // the cashier is no repeat customer
        } finally {
            ORDERS.splice(ORDERS.length - tillSales.length, tillSales.length);
        }
    });

    test('a figure that cannot be computed is null, not 0', async () => {
        const only = ORDERS.splice(0, ORDERS.length);
        ORDERS.push({ customerId: null, status: 'COMPLETED', currency: 'GHS', amountUsdc: null, amountGhs: '10.00', businessProfileId: BIZ, createdAt: new Date() });
        try {
            const { data } = (await request(app()).get('/api/business-os/analytics/customer').set('Authorization', auth)).body;
            // No USDC order: no USDC average. No named customer: no repeat rate.
            expect(data.avgOrderValue).toBeNull();
            expect(data.avgOrderValueGhs).toBe(10);
            expect(data.uniqueCustomers).toBe(0);
            expect(data.repeatRate).toBeNull();
        } finally {
            ORDERS.splice(0, ORDERS.length, ...only);
        }
    });
});

describe('GET /api/business-os/analytics/predictive', () => {
    test('a walk-in sale is never a customer at churn risk', async () => {
        const old = (days) => new Date(Date.now() - days * 86400000);
        const recent = [
            // A real customer who ordered twice, then stopped: at risk.
            { customerId: 1, createdAt: old(28), amountUsdc: '5', status: 'COMPLETED' },
            { customerId: 1, createdAt: old(27), amountUsdc: '5', status: 'COMPLETED' },
            // Two walk-in sales with the same gap: nobody's, so nobody at risk.
            { customerId: null, createdAt: old(28), amountUsdc: null, status: 'COMPLETED' },
            { customerId: null, createdAt: old(27), amountUsdc: null, status: 'COMPLETED' },
            // Two old till sales recorded against the cashier (9): not a customer either.
            { customerId: 9, orderRef: 'POS-A', createdAt: old(28), amountUsdc: '4', status: 'COMPLETED' },
            { customerId: 9, orderRef: 'POS-B', createdAt: old(27), amountUsdc: '4', status: 'COMPLETED' },
        ];
        const a = app();
        const prisma = a.get('prisma');
        prisma.businessOrder.findMany = jest.fn(async () => recent);
        prisma.inventoryItem = { findMany: jest.fn(async () => []) };
        const res = await request(a).get('/api/business-os/analytics/predictive').set('Authorization', auth);
        expect(res.status).toBe(200);
        expect(res.body.churnRisk.map((c) => c.customerId)).toEqual([1]);
    });
});
