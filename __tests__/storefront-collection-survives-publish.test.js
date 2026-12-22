'use strict';

// =============================================================================
// A product collection's own settings (heading, palette, card layout, picks)
// reach the customer exactly as the business saved them: through the draft
// schema, the draft save, publish, the public render, and the draft reopened
// afterwards. Only product ids are stored; the render adds no items of its
// own (the app reads them live from GET /api/storefront/:id/products).
//
// In-memory Prisma stand-in: no database, no installer, no provider.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/lib/redisConnection', () => ({ getRedis: () => null }));

const storefrontService = require('../services/storefrontService');
const { renderStorefront, invalidateCache } = require('../services/storefrontRenderService');
const { saveDraftSchema } = require('../services/validation/storefrontSchemas');

const BIZ = 'biz-collection';
const THEME = { id: '8f14e45f-ceea-467f-a8d4-3a3f6c1b2d10', key: 'classic_light', name: 'Classic', tokenSet: { accent: '#224466' }, isActive: true };
const COLLECTION = {
  title: 'The weekend edit', maxItems: 6, columns: 2, showPrice: true,
  palette: 'clay', cardStyle: 'feature', productIds: ['prod-tee', 'prod-bag'],
};
const layoutWith = (props) => ({
  schemaVersion: 1, gridColumns: 4,
  tiles: [{ id: 'tile_grid01', widgetType: 'product_grid', position: { row: 0, col: 0, rowSpan: 3, colSpan: 4 }, props }],
});

function makePrisma() {
  const rows = new Map();
  const versions = [];
  let seq = 0;
  const put = (data) => {
    const row = { id: `layout-${++seq}`, updatedAt: new Date(), ...structuredClone(data) };
    rows.set(row.status, row);
    return { ...structuredClone(row), theme: THEME };
  };
  return {
    businessStorefrontLayout: {
      findUnique: async ({ where }) => {
        const row = rows.get(where.businessProfileId_status.status);
        return row ? { ...structuredClone(row), theme: THEME } : null;
      },
      create: async ({ data }) => put(data),
      upsert: async ({ create }) => put(create),
      delete: async ({ where }) => { for (const [k, r] of rows) if (r.id === where.id) rows.delete(k); },
    },
    businessStorefrontLayoutVersion: {
      findFirst: async ({ where, orderBy }) => {
        expect(orderBy).toEqual({ version: 'desc' });
        return versions.findLast(row => row.businessProfileId === where.businessProfileId) ?? null;
      },
      create: jest.fn(async ({ data }) => {
        versions.push(structuredClone(data));
        return data;
      }),
    },
    // The catalogue's defaults, which the render lays under a section's props.
    businessStorefrontWidgetCatalog: { findMany: async () => [{ widgetType: 'product_grid', defaultProps: { title: 'Featured Products', maxItems: 6, columns: 2, showPrice: true } }] },
    businessProfile: { findUnique: async () => ({ id: BIZ, userId: 1, businessName: 'Sunday Goods', category: 'RETAIL', storefrontDisabled: false, isSuspended: false }) },
    azmStake: { findMany: async () => [] },
  };
}

async function saveAndPublish(prisma, props) {
  const { layoutJson, themeId } = saveDraftSchema.parse({ layoutJson: layoutWith(props), themeId: THEME.id });
  await storefrontService.saveDraft(prisma, BIZ, layoutJson, themeId);
  await storefrontService.publishLayout(prisma, BIZ, 1);
  await invalidateCache(BIZ);
}

afterEach(() => invalidateCache(BIZ));

test('heading, palette, card layout and picks reach the public render and the next draft unchanged', async () => {
  const prisma = makePrisma();
  await saveAndPublish(prisma, COLLECTION);

  const shown = await renderStorefront(prisma, BIZ);
  expect(shown.layout.tiles).toHaveLength(1);
  expect(shown.layout.tiles[0].props).toEqual(COLLECTION);
  expect(shown.layout.tiles[0].props).not.toHaveProperty('items');

  const draft = await storefrontService.getOrCreateDraft(prisma, BIZ, 'RETAIL');
  expect(draft.layoutJson.tiles[0].props).toEqual(COLLECTION);
});

test('a cleared list of picks and a blank heading stay cleared', async () => {
  const prisma = makePrisma();
  await saveAndPublish(prisma, { ...COLLECTION, title: '', palette: 'store', productIds: [] });
  const shown = await renderStorefront(prisma, BIZ);
  expect(shown.layout.tiles[0].props).toMatchObject({ title: '', palette: 'store', productIds: [] });
});

test('republishing a collection archives the changed picks exactly once', async () => {
  const prisma = makePrisma();
  await saveAndPublish(prisma, COLLECTION);
  await saveAndPublish(prisma, { ...COLLECTION, productIds: ['prod-bag'] });
  const writes = prisma.businessStorefrontLayoutVersion.create.mock.calls;
  expect(writes.map(([{ data }]) => [data.version, data.layoutJson.tiles[0].props.productIds])).toEqual([
    [1, ['prod-tee', 'prod-bag']],
    [2, ['prod-bag']],
  ]);
});
