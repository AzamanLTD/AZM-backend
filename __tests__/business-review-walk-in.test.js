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

test('an order still needs its own customer to review it', async () => {
    const { prisma } = prismaWith({ ...walkIn, customerId: 40 });
    await expect(createReview(prisma, {
        businessProfileId: 'biz-1', reviewerId: 41, rating: 5, sourceType: 'ORDER', orderId: 'o-walk',
    })).rejects.toThrow('Only the customer can review this order.');
    expect(prisma.$transaction).not.toHaveBeenCalled();
});
