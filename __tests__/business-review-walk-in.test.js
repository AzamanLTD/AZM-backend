// =============================================================================
// A review of an order needs the order's customer.
//
// A walk-in till sale was recorded against the cashier who rang it up, so
// staff could ring up a 1 cedi sale and post a "verified purchase" review of
// their own business. A walk-in sale now belongs to no one (customerId NULL),
// and an order with no customer cannot be reviewed by anyone: not the cashier,
// not the owner, not a stranger. Nothing is written.
// =============================================================================
'use strict';

const { createReview } = require('../services/businessReviewService');

function prismaWith(order) {
    const writes = [];
    const tx = {
        businessReview: {
            create: jest.fn(async ({ data }) => { writes.push('businessReview.create'); return { id: 'r-1', ...data }; }),
            aggregate: jest.fn(async () => ({ _avg: { rating: 5 }, _count: { rating: 1 } })),
            count: jest.fn(async () => 1),
        },
        businessProfile: { update: jest.fn(async () => { writes.push('businessProfile.update'); return {}; }) },
        businessFollower: { upsert: jest.fn(async () => ({})) },
    };
    const prisma = {
        businessOrder: { findUnique: jest.fn(async () => order) },
        businessProfile: { findFirst: jest.fn(async () => null) },
        businessEmployee: { findFirst: jest.fn(async () => null) },
        $transaction: jest.fn(async (fn) => fn(tx)),
    };
    return { prisma, writes };
}

const walkIn = { id: 'o-walk', businessProfileId: 'biz-1', status: 'COMPLETED', customerId: null };

test.each([
    ['the cashier who rang it up', 7],
    ['the owner', 1],
    ['anyone else', 99],
])('a walk-in sale cannot be reviewed by %s, and nothing is written', async (_who, reviewerId) => {
    const { prisma, writes } = prismaWith(walkIn);
    await expect(createReview(prisma, {
        businessProfileId: 'biz-1', reviewerId, rating: 5, sourceType: 'ORDER', orderId: 'o-walk',
    })).rejects.toThrow('This sale has no customer, so it cannot be reviewed.');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
});

// Production holds till sales from before walk-ins had no customer: the live
// till recorded every one against the cashier. Such an order still carries the
// cashier's id, and is refused all the same: a till sale is never a purchase
// to review, whoever it was recorded against.
test.each([
    ['the live till', 'POS-MGK3X1-AB12C'],
    ['the retired cash-sale route and sync outbox', 'POS-1764500000000-42'],
])('an old till sale from %s, recorded against the cashier, cannot be reviewed by them', async (_from, orderRef) => {
    const { prisma, writes } = prismaWith({ ...walkIn, orderRef, customerId: 7 });
    await expect(createReview(prisma, {
        businessProfileId: 'biz-1', reviewerId: 7, rating: 5, sourceType: 'ORDER', orderId: 'o-walk',
    })).rejects.toThrow('A till sale cannot be reviewed.');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
});

test('a storefront order is still reviewed by its customer', async () => {
    const { prisma, writes } = prismaWith({ ...walkIn, orderRef: 'ORD-MGK3X1-9F2A1B', customerId: 40 });
    await createReview(prisma, {
        businessProfileId: 'biz-1', reviewerId: 40, rating: 4, sourceType: 'ORDER', orderId: 'o-walk',
    });
    expect(writes).toContain('businessReview.create');
});

test('an order still needs its own customer to review it', async () => {
    const { prisma } = prismaWith({ ...walkIn, customerId: 40 });
    await expect(createReview(prisma, {
        businessProfileId: 'biz-1', reviewerId: 41, rating: 5, sourceType: 'ORDER', orderId: 'o-walk',
    })).rejects.toThrow('Only the customer can review this order.');
    expect(prisma.$transaction).not.toHaveBeenCalled();
});
