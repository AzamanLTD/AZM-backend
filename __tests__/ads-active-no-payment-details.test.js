// =============================================================================
// GET /api/ads/active never sends vendors' payment details.
//
// The marketplace list needs no sign-in. It selected each vendor's
// User.paymentDetails (payout accounts) to score matches in AI mode and sent
// it with every ad. The details are still read for scoring, and removed from
// every ad before the answer is sent.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const ctrl = require('../controllers/adController');

const DETAILS = { momo: { number: '0244111222', name: 'Esi Mensah' } };
const AD = (id, extra = {}) => ({
    id, vendorId: 30 + id, type: 'SELL', crypto: 'USDT', pricePerUSD: 15 + id, minLimit: 10, maxLimit: 500,
    paymentMethod: 'MoMo', status: 'ACTIVE', isBoosted: false, boostExpiresAt: null, createdAt: new Date(),
    vendor: { id: 30 + id, username: `v${id}`, createdAt: new Date(), tradesCompleted: 5, completionRate: 99,
        positiveReviews: 4, negativeReviews: 0, kycStatus: 'VERIFIED', paymentDetails: DETAILS },
    ...extra,
});

function prismaStub() {
    return {
        globalSettings: { findUnique: jest.fn(async () => ({})) },
        ad: { findMany: jest.fn(async () => [AD(1), AD(2)]), updateMany: jest.fn(async () => ({})) },
        trade: { findMany: jest.fn(async () => [{ paymentMethod: 'momo' }]) },
        user: { findMany: jest.fn(async () => [{ id: 31, vendorUnallocatedBalance: 100 }, { id: 32, vendorUnallocatedBalance: 50 }]) },
    };
}

const call = async (query, user) => {
    const prisma = prismaStub();
    let status = null; let body = null;
    await ctrl.getMarketplaceAds({ app: { get: () => prisma }, query, user }, {
        status(c) { status = c; return this; },
        json(b) { body = b; return this; },
    });
    return { status, body, prisma };
};

describe('GET /api/ads/active', () => {
    test.each([
        ['plain list', {}],
        ['paged list', { limit: '10' }],
        ['AI matching', { aiFilter: 'true', preferredPayment: 'momo' }],
    ])('%s: no vendor payment details in the answer', async (_name, query) => {
        const out = await call(query, { id: 5 });
        expect(out.status).toBe(200);
        const text = JSON.stringify(out.body);
        expect(text).not.toContain('paymentDetails');
        expect(text).not.toContain('0244111222');
        const ads = Array.isArray(out.body) ? out.body : out.body.ads;
        expect(ads).toHaveLength(2);
        expect(ads[0].vendor.username).toMatch(/^v\d$/);
    });

    test('AI matching still scores on the payment details', async () => {
        const out = await call({ aiFilter: 'true' }, { id: 5 });
        // history method "momo" matches the ad (100) and the vendor's details (30),
        // plus KYC (20), completion (20), trades (10) and reviews (10).
        expect(out.body[0].aiMatchScore).toBe(190);
    });
});
