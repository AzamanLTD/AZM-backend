'use strict';
// Brand colours: businessService validation on PATCH /api/business/profile,
// the profile controller's cache invalidation, and the storefront render.

jest.mock('../services/storefrontService', () => ({
  validateNitroEligibility: jest.fn().mockResolvedValue({ eligible: true, violations: [], tier: 'FREE', stakedBalance: 0 }),
  downgradePremiumWidgets: jest.fn((layout) => ({ layoutJson: layout, downgraded: [] })),
}));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const businessService = require('../services/businessService');
const renderService = require('../services/storefrontRenderService');

function fakePrisma(initial) {
  let profile = { id: 'biz-1', category: 'RETAIL', offeredCategories: [], businessMeta: {}, ...initial };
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
}
const patch = (prisma, updates) => businessService.updateBusinessProfile(prisma, { userId: 1, updates });

describe('businessService.updateBusinessProfile: brand colours', () => {
  test('accepts valid hex colours and stores them upper-case', async () => {
    const out = await patch(fakePrisma({}), { brandAccentColor: '#1e6fd9', brandNeutralColor: '#f4f4f0' });
    expect(out.brandAccentColor).toBe('#1E6FD9');
    expect(out.brandNeutralColor).toBe('#F4F4F0');
  });

  test('either colour can be set alone and the other is left as it was', async () => {
    const out = await patch(fakePrisma({ brandAccentColor: '#112233', brandNeutralColor: '#445566' }), { brandNeutralColor: '#ABCDEF' });
    expect(out.brandAccentColor).toBe('#112233');
    expect(out.brandNeutralColor).toBe('#ABCDEF');
  });

  test.each(['red', '#FA0', '1E6FD9', '#1E6FD', '#1E6FD9A', '#GGGGGG', ' #1E6FD9', 123, true, {}, []])(
    'refuses %p with a 400 and writes nothing', async (bad) => {
      const prisma = fakePrisma({ brandAccentColor: '#112233' });
      for (const key of ['brandAccentColor', 'brandNeutralColor']) {
        await expect(patch(prisma, { [key]: bad })).rejects.toMatchObject({ name: 'ProfileValidationError', statusCode: 400 });
      }
      const row = await prisma.businessProfile.findUnique();
      expect(row.brandAccentColor).toBe('#112233');
      expect(row.brandNeutralColor).toBeUndefined();
    });

  test('null or an empty string clears the colour back to "never chosen"', async () => {
    const out = await patch(fakePrisma({ brandAccentColor: '#112233', brandNeutralColor: '#445566' }), { brandAccentColor: null, brandNeutralColor: '' });
    expect(out.brandAccentColor).toBeNull();
    expect(out.brandNeutralColor).toBeNull();
  });

  test('a bad colour beside a good field changes nothing at all', async () => {
    const prisma = fakePrisma({ businessName: 'Old Name' });
    await expect(patch(prisma, { businessName: 'New Name', brandAccentColor: 'nope' })).rejects.toThrow(/brandAccentColor/);
    expect((await prisma.businessProfile.findUnique()).businessName).toBe('Old Name');
  });

  test('adAccentColor still works beside the brand colours and stays separate', async () => {
    const out = await patch(fakePrisma({}), { adAccentColor: '#FFAA00', brandAccentColor: '#1E6FD9' });
    expect(out.adAccentColor).toBe('#FFAA00');
    expect(out.brandAccentColor).toBe('#1E6FD9');
  });
});

describe('businessService.updateBusinessProfile: Ride livery name', () => {
    test('stores a trimmed short name inside businessMeta and surfaces it as rideLiveryName', async () => {
        const out = await patch(fakePrisma({}), { rideLiveryName: '  Jeoun Lines  ' });
        expect(out.businessMeta.rideLivery).toEqual({ name: 'Jeoun Lines' });
        expect(out.rideLiveryName).toBe('Jeoun Lines');
    });

    test('null or an empty/whitespace name clears it back to unset', async () => {
        for (const blank of [null, '', '   ']) {
            const out = await patch(fakePrisma({ businessMeta: { rideLivery: { name: 'Old' } } }), { rideLiveryName: blank });
            expect(out.businessMeta.rideLivery).toBeUndefined();
            expect(out.rideLiveryName).toBeNull();
        }
    });

    test('a name over 24 characters is a 400 and nothing is written', async () => {
        const prisma = fakePrisma({ businessName: 'Keep' });
        await expect(patch(prisma, { rideLiveryName: 'x'.repeat(25) })).rejects.toMatchObject({ name: 'ProfileValidationError', statusCode: 400 });
        expect((await prisma.businessProfile.findUnique()).businessName).toBe('Keep');
    });

    test.each([42, true, {}, []])('a non-string %p is refused with a 400', async (bad) => {
        await expect(patch(fakePrisma({}), { rideLiveryName: bad })).rejects.toMatchObject({ name: 'ProfileValidationError', statusCode: 400 });
    });

    test('it coexists with escrow and brand colours in one PATCH without dropping either', async () => {
        const out = await patch(fakePrisma({ businessMeta: { escrowProtection: { enabled: true } } }), {
            rideLiveryName: 'Metro', offerEscrowProtection: false, brandAccentColor: '#1E6FD9',
        });
        expect(out.businessMeta.rideLivery).toEqual({ name: 'Metro' });
        expect(out.businessMeta.escrowProtection).toEqual({ enabled: false });
        expect(out.brandAccentColor).toBe('#1E6FD9');
    });

    test('other businessMeta content is preserved when the livery name changes', async () => {
        const out = await patch(fakePrisma({ businessMeta: { showcaseUrls: ['a'], rideLivery: { name: 'Old' } } }), { rideLiveryName: 'New' });
        expect(out.businessMeta.showcaseUrls).toEqual(['a']);
        expect(out.businessMeta.rideLivery).toEqual({ name: 'New' });
    });
});

describe('PATCH /api/business/profile controller', () => {
  const ctrl = require('../controllers/businessController');
  const actorModule = require('../services/businessActor');
  let invalidate;
  beforeEach(() => {
    invalidate = jest.spyOn(renderService, 'invalidateCache').mockResolvedValue();
    jest.spyOn(actorModule, 'resolveBusinessActor').mockResolvedValue({ businessProfileId: 'biz-1', ownerUserId: 1 });
  });
  afterEach(() => jest.restoreAllMocks());
  const run = async (body, actor) => {
    if (actor === null) actorModule.resolveBusinessActor.mockResolvedValue(null);
    const prisma = fakePrisma({});
    const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await ctrl.updateBusinessProfile({ app: { get: () => prisma }, body, user: { id: 1 }, headers: {} }, res);
    return res;
  };

  test('saves a brand colour and clears the cached storefront so customers see it', async () => {
    const res = await run({ brandAccentColor: '#1E6FD9' });
    expect(res.statusCode).toBe(200);
    expect(res.body.businessProfile.brandAccentColor).toBe('#1E6FD9');
    expect(invalidate).toHaveBeenCalledWith('biz-1');
  });

  test('uses the same right as the other profile fields (settings.manage), and refuses without it', async () => {
    const res = await run({ brandAccentColor: '#1E6FD9' }, null);
    expect(res.statusCode).toBe(403);
    expect(actorModule.resolveBusinessActor.mock.calls[0][2]).toEqual({ anyOf: ['settings.manage'] });
    expect(invalidate).not.toHaveBeenCalled();
  });

  test('a bad colour is a 400 and the cache is left alone', async () => {
    const res = await run({ brandNeutralColor: 'blue' });
    expect(res.statusCode).toBe(400);
    expect(invalidate).not.toHaveBeenCalled();
  });

  test('an unrelated change does not clear the cache', async () => {
    await run({ description: 'hello' });
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('storefront render with brand colours', () => {
  const makePrisma = (business) => ({
    businessStorefrontLayout: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'p1', businessProfileId: 'biz-1', status: 'PUBLISHED', themeId: 't1', publishedAt: new Date('2026-09-01T00:00:00Z'),
        layoutJson: { schemaVersion: 1, gridColumns: 4, tiles: [] },
        theme: { id: 't1', key: 'classic_light', name: 'Classic', tokenSet: { accent: '#6C4FD1', background: '#F7F5F2' }, typography: {}, borderRadius: 8, spacingScale: 1 },
      }),
    },
    businessProfile: {
      findUnique: jest.fn().mockResolvedValue({
        storefrontDisabled: false, isSuspended: false, businessName: 'Test Biz', category: 'FOOD_BEVERAGE',
        logoUrl: null, coverPhotoUrl: null, averageRating: 4, phoneNumber: null, businessMeta: {}, ...business,
      }),
    },
    businessStorefrontWidgetCatalog: { findMany: jest.fn().mockResolvedValue([]) },
    businessStorefrontTheme: { findFirst: jest.fn() },
    storefrontAnalyticsEvent: { create: jest.fn().mockResolvedValue({}) },
  });
  beforeEach(() => renderService.invalidateCache('biz-1'));

  test('the query asks for both colours', async () => {
    const prisma = makePrisma({});
    await renderService.renderStorefront(prisma, 'biz-1');
    const { select } = prisma.businessProfile.findUnique.mock.calls[0][0];
    expect(select.brandAccentColor).toBe(true);
    expect(select.brandNeutralColor).toBe(true);
  });

  test('with colours chosen, both go out and the accent replaces the theme accent', async () => {
    const out = await renderService.renderStorefront(makePrisma({ brandAccentColor: '#1E6FD9', brandNeutralColor: '#F4F4F0' }), 'biz-1');
    expect(out.business.brandAccentColor).toBe('#1E6FD9');
    expect(out.business.brandNeutralColor).toBe('#F4F4F0');
    expect(out.theme.tokenSet.accent).toBe('#1E6FD9');
    expect(out.theme.tokenSet.background).toBe('#F7F5F2');
  });

  test('with none chosen they are null and the theme is untouched: no default colour is invented', async () => {
    const out = await renderService.renderStorefront(makePrisma({ brandAccentColor: null, brandNeutralColor: null }), 'biz-1');
    expect(out.business.brandAccentColor).toBeNull();
    expect(out.business.brandNeutralColor).toBeNull();
    expect(out.theme.tokenSet).toEqual({ accent: '#6C4FD1', background: '#F7F5F2' });
  });

  test('an old row without the fields at all (undefined) reads as null', async () => {
    const out = await renderService.renderStorefront(makePrisma({}), 'biz-1');
    expect(out.business.brandAccentColor).toBeNull();
    expect(out.business.brandNeutralColor).toBeNull();
  });

  test('the theme row itself is never mutated', async () => {
    const prisma = makePrisma({ brandAccentColor: '#1E6FD9' });
    const layout = await prisma.businessStorefrontLayout.findUnique();
    prisma.businessStorefrontLayout.findUnique.mockResolvedValue(layout);
    await renderService.renderStorefront(prisma, 'biz-1');
    expect(layout.theme.tokenSet.accent).toBe('#6C4FD1');
  });
});
