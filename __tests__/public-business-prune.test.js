// =============================================================================
// Public business reads send a named list of fields, never the profile row.
//
//   GET /api/business/:bizId             (businessController.getBusinessByBizId)
//   GET /api/business/search             (businessController.searchBusinesses)
//   GET /api/marketplace/business/:bizId (hotelMarketplaceController.getBusinessDetail)
//
// No trade volume, stake, balance, KYB/KYC detail or owner id on either.
// Prisma is stubbed: no database. Nothing here depends on the date.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/marketplace/businessStoryStateService', () => ({
    attachStoryState: jest.fn(async (_prisma, rows) => {
        for (const r of rows) r.storyState = { hasActiveStory: false, hasUnseenStory: null, latestStoryAt: null };
    }),
}));

const { toPublicBusinessProfile, toPublicBusinessCard, PUBLIC_FIELDS } = require('../services/marketplace/publicBusinessProfile');

const PRIVATE_FIELDS = [
    'totalVolume', 'stakeBalance', 'kybStatus', 'suspendReason', 'moolrePaymentId', 'accessEpoch',
    'userId', 'isSuspended', 'verifiedAt', 'groupId', 'storefrontDisabled', 'isPubliclyDiscoverable',
    'isFeatured', 'featuredUntil', 'allowOverbooking', 'updatedAt',
];

// A whole profile row as Prisma returns it, with the owner included.
const FULL_ROW = {
    id: 'bp-1', userId: 77, bizId: 'BIZ-000000001', moolrePaymentId: '203-secret',
    offeredCategories: ['RETAIL'], subcategory: 'GROCERY', priceRange: 2,
    amenities: ['WIFI'], cuisineTypes: [],
    businessMeta: { showcaseUrls: ['https://img/1.jpg'], penaltyPolicy: { penaltyPct: 10, gracePeriodMins: 15 }, internalNote: 'private', bankRef: 'x' },
    businessName: 'Kofi Stores', category: 'RETAIL', description: 'Fresh goods', website: 'https://kofi.example',
    logoUrl: 'https://img/logo.png', coverPhotoUrl: 'https://img/cover.png', adAccentColor: '#FFAA00', brandAccentColor: '#006254', brandNeutralColor: '#F8F4EE',
    stakeBalance: '1250.00000000', isVerified: true, verifiedAt: new Date('2026-01-01T00:00:00Z'), kybStatus: 'VERIFIED',
    isSuspended: false, isPausedByOwner: false, allowOverbooking: true, groupId: 'g1', suspendReason: null,
    isPubliclyDiscoverable: true, isFeatured: true, featuredUntil: null, selfServiceDineIn: true, acceptsReservations: false,
    accessEpoch: 4, phoneNumber: '0240000000', contactEmail: 'shop@kofi.example', address: 'Osu, Accra', country: 'GH',
    totalEscrows: 12, completedEscrows: 10, totalVolume: '98765.43210000', averageRating: '4.50', reviewCount: 8,
    storefrontDisabled: false, createdAt: new Date('2026-01-02T00:00:00Z'), updatedAt: new Date('2026-02-02T00:00:00Z'),
    user: { id: 77, username: 'kofi', profilePictureUrl: 'https://img/kofi.png', azamanId: 'AZ-123', kycStatus: 'VERIFIED' },
};

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    return res;
};
const fakeReq = (prisma, extra = {}) => ({ app: { get: () => prisma }, params: {}, query: {}, ...extra });

describe('GET /api/business/:bizId', () => {
    async function read(row = FULL_ROW) {
        const prisma = { businessProfile: { findFirst: jest.fn(async () => ({ ...row, user: row.user && { ...row.user } })) } };
        const { getBusinessByBizId } = require('../controllers/businessController');
        const res = fakeRes();
        await getBusinessByBizId(fakeReq(prisma, { params: { bizId: row.bizId } }), res);
        return res;
    }

    test('sends none of the private fields', async () => {
        const res = await read();
        expect(res.statusCode).toBe(200);
        for (const key of PRIVATE_FIELDS) expect(res.body.business).not.toHaveProperty(key);
        expect(res.body.business.user).toEqual({ username: 'kofi', profilePictureUrl: 'https://img/kofi.png' });
        expect(res.body.business.user).not.toHaveProperty('id');
        expect(res.body.business.user).not.toHaveProperty('azamanId');
        expect(res.body.business.user).not.toHaveProperty('kycStatus');
    });

    test('sends the public fields', async () => {
        const { business } = (await read()).body;
        expect(business).toMatchObject({
            id: 'bp-1', bizId: 'BIZ-000000001', businessName: 'Kofi Stores', category: 'RETAIL', subcategory: 'GROCERY',
            description: 'Fresh goods', website: 'https://kofi.example', logoUrl: 'https://img/logo.png',
            coverPhotoUrl: 'https://img/cover.png', adAccentColor: '#FFAA00', brandAccentColor: '#006254', brandNeutralColor: '#F8F4EE', isVerified: true, isPausedByOwner: false,
            phoneNumber: '0240000000', contactEmail: 'shop@kofi.example', address: 'Osu, Accra', country: 'GH',
            totalEscrows: 12, completedEscrows: 10, averageRating: '4.50', reviewCount: 8,
            featured: true, selfServiceDineIn: true, acceptsReservations: false,
            offeredCategories: ['RETAIL'], priceRange: 2, amenities: ['WIFI'], cuisineTypes: [],
            storyState: { hasActiveStory: false, hasUnseenStory: null, latestStoryAt: null },
        });
        expect(business.createdAt).toEqual(FULL_ROW.createdAt);
    });

    test('businessMeta carries only the showcase photos and the no-show policy', async () => {
        const { business } = (await read()).body;
        expect(business.businessMeta).toEqual({
            showcaseUrls: ['https://img/1.jpg'],
            penaltyPolicy: { penaltyPct: 10, gracePeriodMins: 15 },
        });
    });

    test('a column added to the table later is not sent', async () => {
        const { business } = (await read({ ...FULL_ROW, someNewPrivateColumn: 'x' })).body;
        expect(business).not.toHaveProperty('someNewPrivateColumn');
    });

    test('the whole response holds no figure from the private fields', async () => {
        const text = JSON.stringify((await read()).body);
        for (const secret of ['98765.43210000', '1250.00000000', '203-secret', 'AZ-123', 'internalNote', 'bankRef']) {
            expect(text).not.toContain(secret);
        }
    });

    test('an unknown or suspended business is a 404 with no row', async () => {
        const { getBusinessByBizId } = require('../controllers/businessController');
        for (const found of [null, { ...FULL_ROW, isSuspended: true }]) {
            const prisma = { businessProfile: { findFirst: jest.fn(async () => found) } };
            const res = fakeRes();
            await getBusinessByBizId(fakeReq(prisma, { params: { bizId: 'BIZ-000000001' } }), res);
            expect(res.statusCode).toBe(404);
            expect(res.body).not.toHaveProperty('business');
        }
    });
});

describe('GET /api/business/search', () => {
    async function search() {
        const prisma = {
            businessProfile: { findMany: jest.fn(async () => [{ ...FULL_ROW, someNewPrivateColumn: 'x', user: { id: 77, username: 'kofi', profilePictureUrl: 'https://img/kofi.png' } }]) },
            businessProduct: { groupBy: jest.fn(async () => [{ businessProfileId: 'bp-1', _min: { priceUsdc: '3.50' } }]) },
        };
        const { searchBusinesses } = require('../controllers/businessController');
        const res = fakeRes();
        await searchBusinesses(fakeReq(prisma), res);
        return res;
    }

    test('sends none of the private fields, no email address and no owner id', async () => {
        const res = await search();
        expect(res.statusCode).toBe(200);
        const [business] = res.body.businesses;
        for (const key of [...PRIVATE_FIELDS, 'contactEmail', 'someNewPrivateColumn']) expect(business).not.toHaveProperty(key);
        expect(business.user).toEqual({ username: 'kofi', profilePictureUrl: 'https://img/kofi.png' });
        const text = JSON.stringify(res.body);
        for (const secret of ['98765.43210000', '1250.00000000', '203-secret', 'shop@kofi.example', 'internalNote', 'bankRef']) {
            expect(text).not.toContain(secret);
        }
    });

    // What the app's BusinessProfile.fromJson reads from a search result. The
    // fields it no longer finds (kybStatus, isSuspended, totalVolume, the
    // owner's id, contactEmail) all have a default there.
    test('sends what a card shows', async () => {
        const res = await search();
        expect(res.body).toMatchObject({ success: true, hasMore: false, nextCursor: null });
        expect(res.body.businesses[0]).toMatchObject({
            id: 'bp-1', bizId: 'BIZ-000000001', businessName: 'Kofi Stores', category: 'RETAIL', subcategory: 'GROCERY',
            description: 'Fresh goods', logoUrl: 'https://img/logo.png', coverPhotoUrl: 'https://img/cover.png',
            adAccentColor: '#FFAA00', brandAccentColor: '#006254', brandNeutralColor: '#F8F4EE',
            isVerified: true, phoneNumber: '0240000000', address: 'Osu, Accra', country: 'GH',
            totalEscrows: 12, completedEscrows: 10, averageRating: '4.50', reviewCount: 8, createdAt: FULL_ROW.createdAt,
            offeredCategories: ['RETAIL'], priceRange: 2, amenities: ['WIFI'], cuisineTypes: [],
            featured: true, selfServiceDineIn: true, acceptsReservations: false, minProductPrice: '3.50',
            businessMeta: { showcaseUrls: ['https://img/1.jpg'], penaltyPolicy: { penaltyPct: 10, gracePeriodMins: 15 } },
            storyState: { hasActiveStory: false, hasUnseenStory: null, latestStoryAt: null },
        });
    });

    test('keeps the live card facts, and says nothing when there are none', () => {
        expect(toPublicBusinessCard({ id: 'x', cardFacts: { openNow: true } })).toMatchObject({ cardFacts: { openNow: true } });
        expect(toPublicBusinessCard({ id: 'x' })).not.toHaveProperty('cardFacts');
        expect(toPublicBusinessCard(null)).toBeNull();
    });
});

describe('GET /api/marketplace/business/:bizId', () => {
    async function read() {
        // Prisma returns only the columns a `select` names; the stub does the same.
        const findUnique = jest.fn(async ({ select }) => {
            const row = { ...FULL_ROW, locations: [], products: [], hotelRooms: [] };
            return Object.fromEntries(Object.keys(select).filter((k) => k in row).map((k) => [k, row[k]]));
        });
        const prisma = { businessProfile: { findUnique } };
        const { getBusinessDetail } = require('../controllers/hotelMarketplaceController');
        const res = fakeRes();
        await getBusinessDetail(fakeReq(prisma, { params: { bizId: FULL_ROW.bizId } }), res);
        return { res, findUnique };
    }

    test('does not ask the database for volume or KYB status', async () => {
        const { findUnique } = await read();
        const { select } = findUnique.mock.calls[0][0];
        for (const key of ['totalVolume', 'kybStatus', 'stakeBalance', 'userId', 'user']) expect(select).not.toHaveProperty(key);
    });

    test('sends none of the private fields', async () => {
        const { res } = await read();
        expect(res.statusCode).toBe(200);
        for (const key of ['totalVolume', 'stakeBalance', 'kybStatus', 'suspendReason', 'moolrePaymentId', 'accessEpoch', 'userId', 'user', 'isFeatured', 'featuredUntil']) {
            expect(res.body.data.business).not.toHaveProperty(key);
        }
        const text = JSON.stringify(res.body);
        expect(text).not.toContain('98765.43210000');
        expect(text).not.toContain('1250.00000000');
    });

    test('sends the public fields', async () => {
        const { res } = await read();
        expect(res.body.data.business).toMatchObject({
            bizId: 'BIZ-000000001', businessName: 'Kofi Stores', category: 'RETAIL', description: 'Fresh goods',
            logoUrl: 'https://img/logo.png', isVerified: true, averageRating: 4.5, reviewCount: 8,
            totalEscrows: 12, completedEscrows: 10, featured: true, selfServiceDineIn: true, acceptsReservations: false,
            products: [], locations: [],
        });
        expect(res.body.data.business.businessMeta).toEqual({
            showcaseUrls: ['https://img/1.jpg'],
            penaltyPolicy: { penaltyPct: 10, gracePeriodMins: 15 },
        });
    });
});

describe('GET /api/business/me', () => {
    test('the owner still reads their own row in full', async () => {
        jest.resetModules();
        jest.doMock('../services/businessActor', () => ({ resolveBusinessActor: async () => ({ businessProfileId: 'bp-1', isOwner: true, permissions: [] }) }));
        const prisma = { businessProfile: { findFirst: jest.fn(async () => ({ ...FULL_ROW, user: { ...FULL_ROW.user } })) } };
        const res = fakeRes();
        await require('../controllers/businessController').getMyBusiness(fakeReq(prisma, { user: { id: 77 } }), res);
        for (const key of [...PRIVATE_FIELDS, 'contactEmail']) expect(res.body.business).toHaveProperty(key);
        jest.dontMock('../services/businessActor');
    });
});

describe('the allowlist', () => {
    test('names no private field', () => {
        for (const key of PRIVATE_FIELDS) expect(PUBLIC_FIELDS).not.toContain(key);
    });

    test('a missing row passes through', () => {
        expect(toPublicBusinessProfile(null)).toBeNull();
    });

    test('a row without an owner has no user', () => {
        expect(toPublicBusinessProfile({ id: 'x', bizId: 'B' })).not.toHaveProperty('user');
    });
});

describe('a positive review follows the business without a counter column', () => {
    test('it records the follower and never writes followerCount', async () => {
        const { createReview } = require('../services/businessReviewService');
        const profileUpdates = [];
        const tx = {
            businessReview: {
                create: jest.fn(async ({ data }) => ({ id: 'r1', ...data })),
                aggregate: jest.fn(async () => ({ _avg: { rating: 5 }, _count: 1 })),
            },
            businessProfile: { update: jest.fn(async (args) => { profileUpdates.push(args); return {}; }) },
            businessFollower: { upsert: jest.fn(async () => ({})) },
        };
        const prisma = {
            businessInvoice: { findUnique: jest.fn(async () => ({ id: 'i1', businessProfileId: 'bp-1', status: 'PAID', customerId: 5 })) },
            businessProfile: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null) },
            businessEmployee: { findFirst: jest.fn(async () => null) },
            $transaction: jest.fn(async (fn) => fn(tx)),
        };
        await createReview(prisma, { businessProfileId: 'bp-1', reviewerId: 5, rating: 5, sourceType: 'INVOICE', invoiceId: 'i1' });
        expect(tx.businessFollower.upsert).toHaveBeenCalledTimes(1);
        for (const call of profileUpdates) expect(call.data).not.toHaveProperty('followerCount');
    });
});
