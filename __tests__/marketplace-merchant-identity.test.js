'use strict';
// Merchant identity on public marketplace reads, database-free:
//   - each Mix offer (services/marketplace/discoveryService) carries a
//     top-level businessLogoUrl (public https only) and businessAccentColor
//     (saved brand accent, else ad accent, else null; validated hex);
//   - the business detail (controllers/hotelMarketplaceController) carries the
//     brand and ad colours;
//   - PATCH /api/business/profile clears the cached storefront render when the
//     logo or the business name changes.

jest.mock('../src/lib/redisConnection', () => ({ getRedis: () => null }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The feed asks whether a requested category is storable; no category is
// requested here, but keep the real module for every other caller.
jest.mock('../services/businessCategoryAvailability', () => ({
    ...jest.requireActual('../services/businessCategoryAvailability'),
    isCategoryAvailable: jest.fn().mockResolvedValue(true),
}));

const priceService = require('../services/businessPriceService');
const discovery = require('../services/marketplace/discoveryService');

const { publicLogoUrl, publicAccentColor, cacheKey } = discovery._internal;

describe('Mix offer logo: public https only', () => {
    test.each([
        ['https://res.cloudinary.com/azm/image/upload/v1/logo.png', 'https://res.cloudinary.com/azm/image/upload/v1/logo.png'],
        ['http://example.com/logo.png', null],
        ['javascript:alert(1)', null],
        ['data:image/png;base64,AAAA', null],
        ['https://user:pass@example.com/logo.png', null],
        ['https://user@example.com/logo.png', null],
        ['/uploads/logo.png', null],
        ['not a url', null],
        ['', null],
        [null, null],
        [undefined, null],
        [42, null],
    ])('%p -> %p', (input, expected) => {
        expect(publicLogoUrl(input)).toBe(expected);
    });

    test('the stored address is sent unchanged, not re-serialised', () => {
        const stored = 'https://cdn.example.com/a b.png';
        expect(publicLogoUrl(stored)).toBe(stored);
    });
});

describe('Mix offer accent colour', () => {
    test('the saved brand accent wins over the ad accent', () => {
        expect(publicAccentColor({ brandAccentColor: '#1E6FD9', adAccentColor: '#FFAA00' })).toBe('#1E6FD9');
    });

    test('without a brand accent the ad accent is used', () => {
        expect(publicAccentColor({ brandAccentColor: null, adAccentColor: '#ffaa00' })).toBe('#FFAA00');
    });

    test('an invalid brand accent falls through to a valid ad accent', () => {
        expect(publicAccentColor({ brandAccentColor: 'red', adAccentColor: '#00AA55' })).toBe('#00AA55');
    });

    test('nothing valid saved is null, never an invented default', () => {
        expect(publicAccentColor({ brandAccentColor: null, adAccentColor: null })).toBeNull();
        expect(publicAccentColor({})).toBeNull();
        expect(publicAccentColor({ brandAccentColor: '#12345', adAccentColor: 'url(x)' })).toBeNull();
        expect(publicAccentColor({ brandAccentColor: '#1E6FD9;', adAccentColor: '' })).toBeNull();
    });

    test('values are sent upper-case', () => {
        expect(publicAccentColor({ brandAccentColor: '#abcdef' })).toBe('#ABCDEF');
    });
});

describe('Mix feed end to end (stub Prisma, no database)', () => {
    const row = (businessProfile) => ({
        id: 'prod-1',
        name: 'Jollof',
        slug: 'jollof',
        description: null,
        imageUrls: [],
        tags: [],
        priceUsdc: null,
        variants: null,
        modifierGroups: null,
        isAvailable: true,
        isActive: true,
        totalOrders: 3,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        preparationMins: null,
        deliveryTerms: null,
        estimatedDelivery: null,
        location: null,
        catalogSection: null,
        businessProfile: {
            id: 'biz-1',
            bizId: 'BIZ-123456789',
            businessName: 'Auntie Ama',
            category: 'RESTAURANT',
            ...businessProfile,
        },
    });

    const run = async (businessProfile) => {
        const findMany = jest.fn().mockResolvedValue([row(businessProfile)]);
        const findLayouts = jest.fn().mockResolvedValue([]);
        const prisma = {
            businessProduct: { findMany },
            businessStorefrontLayout: { findMany: findLayouts },
        };
        jest.spyOn(priceService, 'resolveEffectiveGhsPrices')
            .mockResolvedValue(new Map([['prod-1', { amountExact: '25.50' }]]));
        const out = await discovery.searchDiscoveryItems(prisma, { limit: '5' }, { useCache: false });
        return { out, findMany, findLayouts };
    };

    afterEach(() => jest.restoreAllMocks());

    test('the query reads the logo and both colours', async () => {
        const { findMany } = await run({});
        const { select } = findMany.mock.calls[0][0].include.businessProfile;
        expect(select).toMatchObject({ logoUrl: true, brandAccentColor: true, adAccentColor: true });
    });

    test('an unpublished store keeps its default card and a disabled store skips the layout lookup', async () => {
        const { out, findLayouts } = await run({});
        expect(findLayouts).toHaveBeenCalledTimes(1);
        expect(findLayouts.mock.calls[0][0].where).toEqual({
            status: 'PUBLISHED', businessProfileId: { in: ['biz-1'] },
        });
        expect(out.items[0]).not.toHaveProperty('discoveryPhoto');

        const disabled = await run({ storefrontDisabled: true });
        expect(disabled.findLayouts).not.toHaveBeenCalled();
        expect(disabled.out.items[0]).not.toHaveProperty('discoveryPhoto');
    });

    test('each offer carries businessLogoUrl and businessAccentColor at the top level', async () => {
        const { out } = await run({
            logoUrl: 'https://res.cloudinary.com/azm/logo.png',
            brandAccentColor: null,
            adAccentColor: '#ffaa00',
        });
        const [offer] = out.items;
        expect(offer.businessLogoUrl).toBe('https://res.cloudinary.com/azm/logo.png');
        expect(offer.businessAccentColor).toBe('#FFAA00');
        expect(offer.businessName).toBe('Auntie Ama');
    });

    test('unsafe logo and no colours are null, and raw columns are not leaked', async () => {
        const { out } = await run({ logoUrl: 'http://example.com/l.png', brandAccentColor: null, adAccentColor: null });
        const [offer] = out.items;
        expect(offer.businessLogoUrl).toBeNull();
        expect(offer.businessAccentColor).toBeNull();
        expect(offer).not.toHaveProperty('logoUrl');
        expect(offer).not.toHaveProperty('brandAccentColor');
        expect(offer).not.toHaveProperty('adAccentColor');
    });

    test('the first-page cache key moved to v2 so pages cached without the new fields are never served', () => {
        expect(cacheKey({ taxonomies: [], limit: 20 })).toMatch(/^discovery:mix:items:v2:/);
    });
});

describe('business detail carries the brand and ad colours', () => {
    const hotelController = require('../controllers/hotelMarketplaceController');

    const prismaFor = (business) => ({
        businessProfile: {
            findUnique: jest.fn().mockResolvedValue({
                id: 'biz-1',
                bizId: 'BIZ-123456789',
                businessName: 'Harbour House',
                category: 'RETAIL',
                logoUrl: null,
                isSuspended: false,
                averageRating: 0,
                businessMeta: {},
                locations: [],
                products: [],
                hotelRooms: [],
                ...business,
            }),
        },
        businessPrice: { findMany: jest.fn().mockResolvedValue([]) },
        purchaseOrder: { findMany: jest.fn().mockResolvedValue([]) },
    });

    const call = async (prisma) => {
        const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
        await hotelController.getBusinessDetail(
            { app: { get: (k) => (k === 'prisma' ? prisma : { error: jest.fn(), warn: jest.fn() }) }, params: { bizId: 'BIZ-123456789' } },
            res,
        );
        return res;
    };

    test('the query selects brandAccentColor, brandNeutralColor and adAccentColor', async () => {
        const prisma = prismaFor({});
        await call(prisma);
        const { select } = prisma.businessProfile.findUnique.mock.calls[0][0];
        expect(select).toMatchObject({ brandAccentColor: true, brandNeutralColor: true, adAccentColor: true });
    });

    test('the response business includes the saved colours', async () => {
        const res = await call(prismaFor({ brandAccentColor: '#1E6FD9', brandNeutralColor: '#F4F4F0', adAccentColor: '#FFAA00' }));
        const body = res.json.mock.calls[0][0];
        expect(body.success).toBe(true);
        expect(body.data.business).toMatchObject({
            brandAccentColor: '#1E6FD9',
            brandNeutralColor: '#F4F4F0',
            adAccentColor: '#FFAA00',
        });
    });
});

describe('PATCH /api/business/profile clears the storefront render on logo or name change', () => {
    const renderService = require('../services/storefrontRenderService');
    const ctrl = require('../controllers/businessController');
    const actorModule = require('../services/businessActor');

    const fakePrisma = () => {
        let profile = { id: 'biz-1', category: 'RETAIL', offeredCategories: [], businessMeta: {}, businessName: 'Old name' };
        const prisma = {
            businessProfile: {
                findUnique: async () => ({ ...profile }),
                findFirst: async () => ({ ...profile }),
                update: async ({ data }) => { profile = { ...profile, ...data }; return { ...profile }; },
            },
        };
        prisma.$transaction = async (fn) => fn(prisma);
        prisma.$queryRaw = async () => [{ id: profile.id }];
        return prisma;
    };

    let invalidate;
    beforeEach(() => {
        invalidate = jest.spyOn(renderService, 'invalidateCache').mockResolvedValue();
        jest.spyOn(actorModule, 'resolveBusinessActor').mockResolvedValue({ businessProfileId: 'biz-1', ownerUserId: 1 });
    });
    afterEach(() => jest.restoreAllMocks());

    const run = async (body) => {
        const prisma = fakePrisma();
        const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await ctrl.updateBusinessProfile({ app: { get: () => prisma }, body, user: { id: 1 }, headers: {} }, res);
        return res;
    };

    test('a new logo clears the cached storefront', async () => {
        const res = await run({ logoUrl: 'https://res.cloudinary.com/azm/new.png' });
        expect(res.statusCode).toBe(200);
        expect(invalidate).toHaveBeenCalledWith('biz-1');
    });

    test('a new business name clears the cached storefront', async () => {
        const res = await run({ businessName: 'New name' });
        expect(res.statusCode).toBe(200);
        expect(invalidate).toHaveBeenCalledWith('biz-1');
    });

    test('a refused business name is a 400 and the cache is left alone', async () => {
        const res = await run({ businessName: 'x' });
        expect(res.statusCode).toBe(400);
        expect(invalidate).not.toHaveBeenCalled();
    });

    test('an unrelated change still does not clear the cache', async () => {
        await run({ description: 'hello' });
        expect(invalidate).not.toHaveBeenCalled();
    });
});
