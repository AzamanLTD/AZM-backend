'use strict';

jest.mock('uuid', () => ({ v4: () => 'abcdef12-0000-0000-0000-000000000000' }));
const express = require('express');
const request = require('supertest');
const prices = require('../services/businessPriceService');
const router = require('../routes/storefrontRoutes');

function shop({ length = 50, tiles, experience, published = true } = {}) {
  const first = Array.from({ length }, (_, i) => ({ id: 'p' + i, stockQty: null }));
  const pick = { id: 'p73', stockQty: 0, isAvailable: true };
  const read = jest.fn(async ({ where, take }) => where.id
    ? [pick].filter(p => where.id.in.includes(p.id)) : first.slice(0, take));
  const layout = jest.fn(async () => published ? { id: 'layout', publishedAt: new Date('2026-12-31T00:00:00Z'), layoutJson: { tiles, experience } } : null);
  const app = express();
  app.set('prisma', {
    businessProduct: { findMany: read },
    businessProfile: { findUnique: async () => ({ id: 'shop', isPubliclyDiscoverable: true, storefrontDisabled: false }) },
    businessStorefrontLayout: { findUnique: layout },
  });
  app.use('/api/storefront', router);
  return { read, layout, get: (suffix = '') => request(app).get('/api/storefront/shop/products' + suffix).expect(200) };
}

test('shared picks include a current publication only when both reads agree', async () => {
  const { get, layout } = shop();
  expect((await get()).body.data).toMatchObject({
    publishedAt: '2026-12-31T00:00:00.000Z',
    business: { isPubliclyDiscoverable: true, storefrontDisabled: false },
  });
  layout.mockResolvedValueOnce({ id: 'layout', publishedAt: new Date('2026-12-30T00:00:00Z') });
  expect((await get()).body.data).not.toHaveProperty('publishedAt');
});

const grid = productIds => ({ widgetType: 'product_grid', props: { productIds } });
beforeEach(() => {
  jest.spyOn(prices, 'resolveEffectiveGhsPrices').mockResolvedValue(new Map([['p73', { amountExact: '24.50' }]]));
});
afterEach(() => jest.restoreAllMocks());

test('late picks use the same workplace, visibility, sold-out and price rules without changing the first page', async () => {
  const { read, get, layout } = shop({ tiles: [grid(['p0', 'p73', 'p73', 'other-shop']), grid(['p73'])] });
  const { body: { data } } = await get();
  expect(data.products).toHaveLength(50);
  expect(data.collectionProducts).toEqual([expect.objectContaining({ id: 'p73', priceGhs: '24.50', soldOut: true })]);
  expect(layout.mock.calls[1][0].where.businessProfileId_status).toEqual({ businessProfileId: 'shop', status: 'PUBLISHED' });
  const [page, extra] = read.mock.calls.map(([q]) => q);
  expect(extra.where).toEqual({ ...page.where, id: { in: ['p73', 'other-shop'] } });
  expect(extra.where).toMatchObject({ businessProfileId: 'shop', isActive: true, isAvailable: true });
  expect(extra.select).toEqual(page.select);
  expect(prices.resolveEffectiveGhsPrices).toHaveBeenCalledTimes(1);
});

test.each([[{}, '?limit=1'], [{}, '?category=tee'], [{ length: 10 }, ''], [{ published: false }, '']])(
  'skip extra reads for filtered, short or unpublished lists %j %s', async (opts, suffix) => {
    const { get, read, layout } = shop({ ...opts, tiles: [grid(['p73'])] });
    const { body } = await get(suffix);
    expect(body.data.collectionProducts).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(layout).toHaveBeenCalledTimes(1);
  });

test('invalid tiles and picks already present require no extra catalogue query', async () => {
  const { get, read } = shop({ tiles: [null, {}, grid('p73'), grid([null, 'p2']), { ...grid(['p73']), widgetType: 'logo' }] });
  await get();
  expect(read).toHaveBeenCalledTimes(1);
});

test('bound each section and the overall extra response', async () => {
  const { get, read } = shop({ tiles: Array.from({ length: 30 }, (_, t) => grid(Array.from({ length: 99 }, (_, i) => t + '-' + i))) });
  await get();
  const extra = read.mock.calls[1][0];
  expect(extra.take).toBe(50);
  expect(extra.where.id.in).toHaveLength(50);
  expect(extra.where.id.in).not.toContain('0-12');
});

test('an item banner can reference an active product beyond the first page', async () => {
  const sections = {
    version: 1, flow: 'rail', price: 'below', paper: null, accent: null,
    blocks: [
      ...['banner', 'categories', 'products'].map(kind => ({ kind, id: kind })),
      { kind: 'feature', id: 'f1', productId: 'p73', fill: '#ffffff', sticker: null, x: 50, y: 50, size: 100, opacity: 100, blur: 0 },
    ],
  };
  const { get, read } = shop({ experience: { sections } });
  const { body: { data } } = await get();
  expect(data.collectionProducts[0].id).toBe('p73');
  expect(read.mock.calls[1][0].where.businessProfileId).toBe('shop');
  expect(read.mock.calls[1][0].select.calorieCount).toBe(true);
});
