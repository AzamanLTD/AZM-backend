// =============================================================================
// The store's sales figures count counter sales too, with the split.
//
// storefrontService.getAnalytics used to leave till sales out, so that cash
// rung up at the counter would not swell the storefront's figure. Shop stage 5
// (the counter till, 2026-12-08) changes the intent: the owner reads ONE sales
// figure for the store, online orders and counter sales (cash or Azaman QR)
// together, the same way the Business OS reports (/analytics/customer) already
// count them, and the split says which is which:
//   onlineOrders / counterOrders, onlineRevenueGhs / counterRevenueGhs, and
//   revenueGhs = their sum over the orders the store was paid for
//   (PAID, DELIVERED, COMPLETED).
// Till sales are still marked by orderRef 'POS-' (src/lib/tillOrder.js). An
// unpaid Azaman QR sale is a TillQrSale, not an order, so it never reaches
// these figures.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { getAnalytics } = require('../services/storefrontService');

const ORDERS = [
    { id: 's1', orderRef: 'ORD-A', status: 'PAID', currency: 'GHS', amountGhs: new Prisma.Decimal('40.00'), amountUsdc: null },
    { id: 's2', orderRef: 'ORD-B', status: 'AWAITING_PAYMENT', currency: null, amountGhs: null, amountUsdc: new Prisma.Decimal('3.5') },
    { id: 's3', orderRef: 'ORD-C', status: 'AWAITING_PAYMENT', currency: 'GHS', amountGhs: new Prisma.Decimal('15.00'), amountUsdc: null },
    // Till sales: a cash one in cedis, an Azaman QR one (handed over, held in
    // the cedi escrow), and an old USDC one.
    { id: 't1', orderRef: 'POS-MGK3X1-AB12C', status: 'COMPLETED', currency: 'GHS', amountGhs: new Prisma.Decimal('900.00'), amountUsdc: null },
    { id: 't2', orderRef: 'POS-MGK3X2-QR001', status: 'DELIVERED', currency: 'GHS', amountGhs: new Prisma.Decimal('1850.00'), amountUsdc: null },
    { id: 't3', orderRef: 'POS-1764500000000-42', status: 'COMPLETED', currency: null, amountGhs: null, amountUsdc: new Prisma.Decimal('70') },
];

test('counter sales are in the store\'s sales, split from online orders', async () => {
    const findMany = jest.fn(async () => ORDERS);
    const prisma = {
        storefrontAnalyticsEvent: { findMany: jest.fn(async () => []) },
        businessOrder: { findMany },
    };

    const { orderStats } = await getAnalytics(prisma, 'biz-1', { days: 30 });

    expect(orderStats).toEqual({
        totalOrders: 6,
        totalOrderValue: 73.5,
        totalOrderValueByCurrency: { USDC: '73.50000000', GHS: '2805.00' },
        pendingOrders: 2,
        onlineOrders: 3,
        counterOrders: 3,
        // Paid cedis only: ORD-C is still waiting to be paid.
        onlineRevenueGhs: '40.00',
        counterRevenueGhs: '2750.00',
        revenueGhs: '2790.00',
    });
    // No till-sale exclusion any more: both channels are read.
    const { where } = findMany.mock.calls[0][0];
    expect(where.businessProfileId).toBe('biz-1');
    expect(where.orderRef).toBeUndefined();
});

test('a store with only counter sales still shows its sales', async () => {
    const prisma = {
        storefrontAnalyticsEvent: { findMany: jest.fn(async () => []) },
        businessOrder: { findMany: jest.fn(async () => ORDERS.filter((o) => o.id === 't1')) },
    };
    const { orderStats } = await getAnalytics(prisma, 'biz-1', { days: 30 });
    expect(orderStats).toMatchObject({ onlineOrders: 0, counterOrders: 1, revenueGhs: '900.00', counterRevenueGhs: '900.00', onlineRevenueGhs: '0.00' });
});
