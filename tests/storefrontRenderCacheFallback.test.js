const mockRedisClient = {
  status: 'ready',
  on: jest.fn(),
  eval: jest.fn(),
  del: jest.fn(),
};

jest.mock('ioredis', () => jest.fn(() => mockRedisClient));

jest.mock('../services/storefrontService', () => ({
  validateNitroEligibility: async () => ({ eligible: true }),
}));

function store(publishedAt) {
  return {
    businessStorefrontLayout: { findUnique: jest.fn(async () => ({ layoutJson: {}, theme: {}, publishedAt })) },
    businessProfile: { findUnique: async () => ({ category: 'RETAIL' }) },
    businessStorefrontWidgetCatalog: { findMany: async () => [] },
  };
}

function loadRenderService() {
  jest.resetModules();
  process.env.REDIS_URL = 'redis://cache.test:6379';
  return require('../services/storefrontRenderService');
}

describe('storefront render cache fallback', () => {
  const originalRedisUrl = process.env.REDIS_URL;

  beforeEach(() => {
    mockRedisClient.status = 'ready';
    mockRedisClient.on.mockReset();
    mockRedisClient.eval.mockReset().mockResolvedValueOnce([null, 'ticket']);
    mockRedisClient.del.mockReset();
  });

  afterAll(() => {
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
  });

  test('stores a memory fallback when a ready Redis client rejects a write', async () => {
    mockRedisClient.eval.mockRejectedValueOnce(new Error('redis write unavailable'));
    const service = loadRenderService();

    const published = await service.renderStorefront(store(7), 'biz-1');
    expect(published.publishedAt).toBe(7);
    expect(mockRedisClient.eval).toHaveBeenCalledTimes(2);

    expect(service._memoryCache.get('storefront:render:biz-1')?.value).toEqual(published);
  });

  test('reads the memory fallback when a ready Redis client rejects a read', async () => {
    mockRedisClient.eval.mockRejectedValueOnce(new Error('redis write unavailable'));
    mockRedisClient.eval.mockRejectedValueOnce(new Error('redis read unavailable'));
    const service = loadRenderService();

    const prisma = store(8);
    const published = await service.renderStorefront(prisma, 'biz-2');
    const cached = await service.renderStorefront(prisma, 'biz-2');

    expect(cached.publishedAt).toBe(8);
    expect(cached).toEqual(published);
    expect(prisma.businessStorefrontLayout.findUnique).toHaveBeenCalledTimes(1);
    expect(mockRedisClient.eval).toHaveBeenCalledTimes(3);
  });

  test('does not populate process memory when Redis succeeds', async () => {
    mockRedisClient.eval.mockResolvedValueOnce(1);
    const service = loadRenderService();

    const published = await service.renderStorefront(store(9), 'biz-3');
    expect(published.publishedAt).toBe(9);
    expect(mockRedisClient.eval).toHaveBeenCalledTimes(2);

    expect(service._memoryCache.has('storefront:render:biz-3')).toBe(false);
  });
});
