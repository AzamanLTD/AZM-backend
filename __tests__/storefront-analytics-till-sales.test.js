// =============================================================================
// The storefront's order figures are the storefront's.
//
// storefrontService.getAnalytics summed every order of the business, so once
// the till sells in cedis, every cash sale rung up at the counter would land
// in the storefront's cedi figure. Till sales (orderRef 'POS-',
// src/lib/tillOrder.js) are left out of the count, the pending count and both
// currencies' order value. BusinessOrder has no field that names the
// storefront itself, so "not a till sale" is the limit stated.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { getAnalytics } = require('../services/storefrontService');

const ORDERS = [
    { id: 's1', orderRef: 'ORD-A', status: 'PAID', currency: 'GHS', amountGhs: new Prisma.Decimal('40.00'), amountUsdc: null },
    { id: 's2', orderRef: 'ORD-B', status: 'AWAITING_PAYMENT', currency: null, amountGhs: null, amountUsdc: new Prisma.Decimal('3.5') },
    // Till sales: a new walk-in one in cedis, and an old USDC one.
    { id: 't1', orderRef: 'POS-MGK3X1-AB12C', status: 'COMPLETED', currency: 'GHS', amountGhs: new Prisma.Decimal('900.00'), amountUsdc: null },
    { id: 't2', orderRef: 'POS-1764500000000-42', status: 'COMPLETED', currency: null, amountGhs: null, amountUsdc: new Prisma.Decimal('70') },
];

// Answers the order query the way the database would: it honours the
// till-sale exclusion, so a query without it gets the till sales back.
const notStartingWith = (where, row) => {
    const prefix = where.orderRef?.not?.startsWith;
    return prefix === undefined || !row.orderRef.startsWith(prefix);
};

test('till sales are not storefront orders: not counted, not pending, not in either currency', async () => {
    const findMany = jest.fn(async ({ where }) => ORDERS.filter((o) => notStartingWith(where, o)));
    const prisma = {
        storefrontAnalyticsEvent: { findMany: jest.fn(async () => []) },
        businessOrder: { findMany },
    };

    const { orderStats } = await getAnalytics(prisma, 'biz-1', { days: 30 });

    expect(orderStats).toEqual({
        totalOrders: 2,
        totalOrderValue: 3.5,
        totalOrderValueByCurrency: { USDC: '3.50000000', GHS: '40.00' },
        pendingOrders: 1,
    });
    expect(findMany.mock.calls[0][0].where).toEqual(expect.objectContaining({
        businessProfileId: 'biz-1',
        orderRef: { not: { startsWith: 'POS-' } },
    }));
});
