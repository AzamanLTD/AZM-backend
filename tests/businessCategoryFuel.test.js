// The FUEL business category, with the database stubbed.
//
// FUEL reaches a database only when infra/lib/fuelCategoryDdl.js has been
// applied. These tests pin what the server does BEFORE that: FUEL is a known
// category name everywhere, but nothing sends it to Postgres until pg_enum
// shows it, so the answer is a clean 4xx (or an empty result), never a 500.
// The real-database proof of the installer is __tests__/fuel-category-ddl.pglite.test.js.
const businessService = require('../services/businessService');
const availability = require('../services/businessCategoryAvailability');
const discoveryService = require('../services/marketplace/discoveryService');

const probeRows = (present) => jest.fn().mockResolvedValue(present ? [{ present: 1 }] : []);

beforeEach(() => availability.resetCategoryAvailabilityForTests());

describe('category lists', () => {
  test('FUEL is a valid category in the service and discovery lists; REAL_ESTATE still is', () => {
    for (const set of [businessService.VALID_CATEGORIES, discoveryService._internal.VALID_CATEGORIES]) {
      expect(set.has('FUEL')).toBe(true);
      expect(set.has('REAL_ESTATE')).toBe(true);
      expect(set.has('HOSPITALITY')).toBe(true);
    }
  });
});

describe('businessCategoryAvailability', () => {
  test('categories that always existed are never probed', async () => {
    const $queryRaw = probeRows(false);
    await expect(availability.isCategoryAvailable({ $queryRaw }, 'RETAIL')).resolves.toBe(true);
    await expect(availability.isCategoryAvailable({ $queryRaw }, 'REAL_ESTATE')).resolves.toBe(true);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  test('FUEL is unavailable while pg_enum lacks it, and checked again after the recheck window', async () => {
    const $queryRaw = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ present: 1 }]);
    const prisma = { $queryRaw };
    const t0 = 1_000_000;
    await expect(availability.isCategoryAvailable(prisma, 'FUEL', t0)).resolves.toBe(false);
    await expect(availability.isCategoryAvailable(prisma, 'FUEL', t0 + 1000)).resolves.toBe(false);
    expect($queryRaw).toHaveBeenCalledTimes(1);
    await expect(availability.isCategoryAvailable(prisma, 'FUEL', t0 + availability.RECHECK_MS + 1)).resolves.toBe(true);
    // Once present it is remembered: no further probes.
    await expect(availability.isCategoryAvailable(prisma, 'FUEL', t0 + 10 * availability.RECHECK_MS)).resolves.toBe(true);
    expect($queryRaw).toHaveBeenCalledTimes(2);
  });

  test('a failing probe (no database, stub client) means unavailable, never available', async () => {
    await expect(availability.isCategoryAvailable({ $queryRaw: jest.fn().mockRejectedValue(new Error('down')) }, 'FUEL')).resolves.toBe(false);
    availability.resetCategoryAvailabilityForTests();
    await expect(availability.isCategoryAvailable({}, 'FUEL')).resolves.toBe(false);
  });
});

describe('registerBusiness with FUEL', () => {
  const makePrisma = (present) => ({
    $queryRaw: probeRows(present),
    businessProfile: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }) => ({ id: 'b1', ...data })),
    },
  });

  test('refused with a typed 400 and nothing written while the enum value is missing', async () => {
    const prisma = makePrisma(false);
    const err = await businessService.registerBusiness(prisma, { userId: 1, businessName: 'Pump One', category: 'FUEL' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(businessService.ProfileValidationError);
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('CATEGORY_NOT_AVAILABLE');
    expect(prisma.businessProfile.create).not.toHaveBeenCalled();
  });

  test('FUEL as an extra offering is refused the same way', async () => {
    const prisma = makePrisma(false);
    const err = await businessService.registerBusiness(prisma, {
      userId: 1, businessName: 'Pump One', category: 'RETAIL', offeredCategories: ['FUEL'],
    }).catch((e) => e);
    expect(err.code).toBe('CATEGORY_NOT_AVAILABLE');
    expect(prisma.businessProfile.create).not.toHaveBeenCalled();
  });

  test('stored as FUEL once the enum value exists', async () => {
    const prisma = makePrisma(true);
    const res = await businessService.registerBusiness(prisma, { userId: 1, businessName: 'Pump One', category: 'FUEL' });
    expect(res.businessProfile.category).toBe('FUEL');
    expect(prisma.businessProfile.create.mock.calls[0][0].data.category).toBe('FUEL');
  });

  test('other categories never touch the probe', async () => {
    const prisma = makePrisma(false);
    await businessService.registerBusiness(prisma, { userId: 1, businessName: 'Cafe', category: 'FOOD_BEVERAGE', offeredCategories: ['REAL_ESTATE'] });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('updateBusinessProfile with FUEL', () => {
  test('refused before any transaction while the enum value is missing', async () => {
    const prisma = { $queryRaw: probeRows(false), $transaction: jest.fn() };
    const err = await businessService.updateBusinessProfile(prisma, { userId: 7, updates: { category: 'FUEL' } }).catch((e) => e);
    expect(err.name).toBe('ProfileValidationError');
    expect(err.code).toBe('CATEGORY_NOT_AVAILABLE');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('an update that does not mention FUEL does not probe', async () => {
    const prisma = { $queryRaw: probeRows(false), $transaction: jest.fn().mockResolvedValue({}) };
    await businessService.updateBusinessProfile(prisma, { userId: 7, updates: { category: 'RETAIL', offeredCategories: ['REAL_ESTATE'] } });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });
});

describe('searchBusinesses with FUEL', () => {
  test('an empty page, and no query to Postgres for the missing value', async () => {
    const prisma = { $queryRaw: probeRows(false), businessProfile: { findMany: jest.fn() } };
    const out = await businessService.searchBusinesses(prisma, { category: 'FUEL' });
    expect(out).toEqual({ rows: [], hasMore: false, nextCursor: null });
    expect(prisma.businessProfile.findMany).not.toHaveBeenCalled();
  });

  test('filters by FUEL once the value exists', async () => {
    const prisma = { $queryRaw: probeRows(true), businessProfile: { findMany: jest.fn().mockResolvedValue([]) } };
    await businessService.searchBusinesses(prisma, { category: 'FUEL' });
    expect(prisma.businessProfile.findMany.mock.calls[0][0].where.category).toBe('FUEL');
  });
});

describe('discovery with FUEL', () => {
  test('parseParams accepts FUEL as a category name', () => {
    expect(discoveryService.parseParams({ category: 'FUEL' }).category).toBe('FUEL');
  });

  test('a FUEL feed is a 422-style param error until the value exists, with no item query', async () => {
    const prisma = { $queryRaw: probeRows(false), businessProduct: { findMany: jest.fn() } };
    const err = await discoveryService.searchDiscoveryItems(prisma, { category: 'FUEL' }, { useCache: false }).catch((e) => e);
    expect(err).toBeInstanceOf(discoveryService.DiscoveryParamError);
    expect(err.field).toBe('category');
    expect(prisma.businessProduct.findMany).not.toHaveBeenCalled();
  });
});
