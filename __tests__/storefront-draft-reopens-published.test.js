'use strict';

// =============================================================================
// After a publish, the next draft load reopens the published storefront.
//
// publishLayout deletes the DRAFT row. getOrCreateDraft used to answer the
// next load with the category default (a blank starter grid on the default
// theme), so the editor lost the live layout, theme and Experience after every
// publish and the next publish replaced the live storefront with the starter.
// It now reopens the PUBLISHED row as the draft: same themeId, a verbatim copy
// of layoutJson (tile ids, Experience blueprint, stored page ids). The
// default is kept for a business that has never published. The published row
// is never written and an existing draft is never replaced.
//
// Everything runs against an in-memory Prisma stand-in: no database, no
// installer, no provider.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const storefrontService = require('../services/storefrontService');
const { getOrCreateDraftSafe } = require('../services/storefrontDraftBootstrapSafeService');
const { publishLayoutSafe } = require('../services/storefrontPublishSafeService');

const OWNER = 902;
const BIZ = 'biz-reopen';

const THEMES = [
  { id: 'theme-classic', key: 'classic_light', isActive: true, displayOrder: 0 },
  { id: 'theme-midnight', key: 'midnight', isActive: true, displayOrder: 1 },
];

const PUBLISHED_LAYOUT = {
  schemaVersion: 1,
  gridColumns: 4,
  tiles: [
    { id: 'tile_hero01', widgetType: 'hero_header', position: { row: 0, col: 0, rowSpan: 2, colSpan: 4 }, props: { title: 'Mama Esi Kitchen' } },
    { id: 'tile_menu02', widgetType: 'product_grid', position: { row: 2, col: 0, rowSpan: 3, colSpan: 4 }, props: { title: 'Jollof and more', maxItems: 8 } },
  ],
  experience: {
    schemaVersion: 1,
    category: 'FOOD_BEVERAGE',
    mode: 'kitchen',
    sections: [{ id: 'sec_hours', kind: 'hours' }],
  },
  pages: [{ id: 'page_home', slug: 'home', title: 'Home' }],
};

function clone(value) {
  return structuredClone(value);
}

// In-memory stand-in for the parts of Prisma the storefront draft and
// publish paths use. Rows are stored by (businessProfileId, status) as the
// schema's @@unique does, and a duplicate create throws as Postgres would.
function makeStore({ draft = null, published = null, themes = THEMES } = {}) {
  let seq = 0;
  let clock = Date.parse('2026-12-21T09:00:00.000Z');
  const rows = new Map();
  const versions = [];
  const lockCalls = [];
  const events = [];
  const key = (businessProfileId, status) => `${businessProfileId}|${status}`;
  const themeById = (id) => themes.find((t) => t.id === id) || null;
  const withTheme = (row, include) => (row && include && include.theme ? { ...clone(row), theme: themeById(row.themeId) } : row && clone(row));

  function put(row) {
    const k = key(row.businessProfileId, row.status);
    if (rows.has(k)) {
      throw Object.assign(new Error('Unique constraint failed on the fields: (`businessProfileId`,`status`)'), { code: 'P2002' });
    }
    clock += 1000;
    const stored = { id: row.id || `layout-${++seq}`, publishedAt: null, publishedBy: null, createdAt: new Date(clock), updatedAt: new Date(clock), ...clone(row) };
    stored.createdAt = new Date(clock);
    stored.updatedAt = new Date(clock);
    rows.set(k, stored);
    return stored;
  }

  if (draft) put({ status: 'DRAFT', businessProfileId: BIZ, ...draft });
  if (published) put({ status: 'PUBLISHED', businessProfileId: BIZ, ...published });

  const layout = {
    findUnique: jest.fn(async ({ where, include }) => {
      if (where.businessProfileId_status) {
        const { businessProfileId, status } = where.businessProfileId_status;
        events.push(`find:${status}`);
        return withTheme(rows.get(key(businessProfileId, status)) || null, include);
      }
      const found = [...rows.values()].find((r) => r.id === where.id) || null;
      return withTheme(found, include);
    }),
    create: jest.fn(async ({ data, include }) => {
      events.push(`create:${data.status}`);
      return withTheme(put(data), include);
    }),
    update: jest.fn(async () => { throw new Error('update must not be called by getOrCreateDraft'); }),
    upsert: jest.fn(async () => { throw new Error('upsert must not be called by getOrCreateDraft'); }),
    delete: jest.fn(async ({ where }) => {
      const entry = [...rows.entries()].find(([, r]) => r.id === where.id);
      if (!entry) throw Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' });
      events.push(`delete:${entry[1].status}`);
      rows.delete(entry[0]);
      return entry[1];
    }),
  };

  const prisma = {
    businessStorefrontLayout: layout,
    businessStorefrontLayoutVersion: {
      findFirst: jest.fn(async () => versions.at(-1) || null),
      aggregate: jest.fn(async () => ({ _max: { version: versions.length ? Math.max(...versions.map((v) => v.version)) : null } })),
      create: jest.fn(async ({ data }) => { versions.push(clone(data)); return data; }),
    },
    businessStorefrontTheme: {
      findFirst: jest.fn(async ({ where } = {}) => themes.find((t) => (where.key === undefined || t.key === where.key) && (where.isActive === undefined || t.isActive === where.isActive)) || null),
    },
    businessProfile: {
      findUnique: jest.fn(async ({ where, select } = {}) => {
        if (where.id !== BIZ) return null;
        const business = { id: BIZ, userId: OWNER, category: 'FOOD_BEVERAGE', storefrontDisabled: false };
        return select ? Object.fromEntries(Object.keys(select).map((k) => [k, business[k]])) : business;
      }),
      findFirst: jest.fn(async ({ where } = {}) => ((where.id === undefined || where.id === BIZ) && (where.userId === undefined || where.userId === OWNER)
        ? { id: BIZ, userId: OWNER, category: 'FOOD_BEVERAGE', businessMeta: {} } : null)),
    },
    businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
    user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
    azmStake: { findMany: jest.fn(async () => []) },
    $queryRawUnsafe: jest.fn(async (sql, id) => { lockCalls.push({ sql, id }); events.push('lock'); return [{ locked: 1 }]; }),
  };
  prisma.$transaction = jest.fn(async (fn) => fn(prisma));

  return {
    prisma,
    rows,
    versions,
    lockCalls,
    events,
    get: (status) => rows.get(key(BIZ, status)) || null,
  };
}

afterEach(() => jest.clearAllMocks());

describe('getOrCreateDraft reopens the published storefront', () => {
  test('no draft and a published layout: the draft is a verbatim copy with the published theme', async () => {
    const store = makeStore({ published: { id: 'pub-1', themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT, publishedAt: new Date('2026-12-20T10:00:00Z'), publishedBy: OWNER } });
    const publishedBefore = clone(store.get('PUBLISHED'));

    const draft = await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'FOOD_BEVERAGE');

    expect(draft.status).toBe('DRAFT');
    expect(draft.businessProfileId).toBe(BIZ);
    expect(draft.id).not.toBe('pub-1');
    expect(draft.themeId).toBe('theme-midnight');
    expect(draft.theme).toEqual(expect.objectContaining({ id: 'theme-midnight', key: 'midnight' }));
    expect(draft.layoutJson).toEqual(PUBLISHED_LAYOUT);
    expect(draft.layoutJson.tiles.map((t) => t.id)).toEqual(['tile_hero01', 'tile_menu02']);
    expect(draft.layoutJson.experience).toEqual(PUBLISHED_LAYOUT.experience);
    expect(draft.layoutJson.pages).toEqual([{ id: 'page_home', slug: 'home', title: 'Home' }]);
    expect(draft.publishedAt).toBeNull();
    expect(draft.publishedBy).toBeNull();

    // Exactly one write: the DRAFT create. The published row is untouched.
    const createArgs = store.prisma.businessStorefrontLayout.create.mock.calls;
    expect(createArgs).toHaveLength(1);
    expect(Object.keys(createArgs[0][0].data).sort()).toEqual(['businessProfileId', 'layoutJson', 'status', 'themeId']);
    expect(createArgs[0][0].data.status).toBe('DRAFT');
    expect(store.prisma.businessStorefrontLayout.update).not.toHaveBeenCalled();
    expect(store.prisma.businessStorefrontLayout.upsert).not.toHaveBeenCalled();
    expect(store.prisma.businessStorefrontLayout.delete).not.toHaveBeenCalled();
    expect(store.get('PUBLISHED')).toEqual(publishedBefore);
    // No default theme lookup and no generated starter grid.
    expect(store.prisma.businessStorefrontTheme.findFirst).not.toHaveBeenCalled();
  });

  test('the reopened layoutJson is a copy, not the published object', async () => {
    const store = makeStore({ published: { themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT } });
    const publishedRow = { id: 'pub-x', businessProfileId: BIZ, status: 'PUBLISHED', themeId: 'theme-midnight', layoutJson: clone(PUBLISHED_LAYOUT) };
    store.prisma.businessStorefrontLayout.findUnique.mockImplementation(async ({ where }) => (
      where.businessProfileId_status.status === 'PUBLISHED' ? publishedRow : null
    ));

    await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'FOOD_BEVERAGE');

    const sent = store.prisma.businessStorefrontLayout.create.mock.calls[0][0].data.layoutJson;
    expect(sent).toEqual(publishedRow.layoutJson);
    expect(sent).not.toBe(publishedRow.layoutJson);
    expect(sent.tiles).not.toBe(publishedRow.layoutJson.tiles);
    expect(sent.experience).not.toBe(publishedRow.layoutJson.experience);
  });

  test('an existing draft is returned as it is, even when a different layout is published', async () => {
    const draftLayout = { schemaVersion: 1, gridColumns: 4, tiles: [{ id: 'tile_wip', widgetType: 'contact_card', position: { row: 0, col: 0, rowSpan: 1, colSpan: 4 }, props: {} }] };
    const store = makeStore({
      draft: { id: 'draft-wip', themeId: 'theme-classic', layoutJson: draftLayout },
      published: { id: 'pub-1', themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT },
    });

    const draft = await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'FOOD_BEVERAGE');

    expect(draft.id).toBe('draft-wip');
    expect(draft.themeId).toBe('theme-classic');
    expect(draft.layoutJson).toEqual(draftLayout);
    expect(store.events).toEqual(['find:DRAFT']);
    expect(store.prisma.businessStorefrontLayout.create).not.toHaveBeenCalled();
    expect(store.prisma.businessStorefrontLayout.update).not.toHaveBeenCalled();
  });

  test('a business that never published still gets the category default on the default theme', async () => {
    const store = makeStore();

    const draft = await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'FOOD_BEVERAGE');

    expect(store.events).toEqual(['find:DRAFT', 'find:PUBLISHED', 'create:DRAFT']);
    expect(draft.status).toBe('DRAFT');
    expect(draft.themeId).toBe('theme-classic');
    expect(draft.layoutJson.schemaVersion).toBe(1);
    expect(draft.layoutJson.tiles.map((t) => t.widgetType)).toEqual(['hero_header', 'quick_info_bar', 'product_grid', 'review_carousel']);
    expect(draft.layoutJson).not.toHaveProperty('experience');
  });

  test('a business that never published and has no themes still gets the no-themes error', async () => {
    const store = makeStore({ themes: [] });

    const error = await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'RETAIL').catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(storefrontService.isNoThemesError(error)).toBe(true);
    expect(store.prisma.businessStorefrontLayout.create).not.toHaveBeenCalled();
  });

  test('a published business reopens even when no theme is active any more', async () => {
    const store = makeStore({
      themes: [{ id: 'theme-midnight', key: 'midnight', isActive: false, displayOrder: 1 }],
      published: { themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT },
    });

    const draft = await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'FOOD_BEVERAGE');

    expect(draft.themeId).toBe('theme-midnight');
    expect(draft.layoutJson).toEqual(PUBLISHED_LAYOUT);
  });

  test('a published layout that stores a parked Studio V2 page document is reopened as stored', async () => {
    const studioLayout = {
      schemaVersion: 1,
      gridColumns: 4,
      tiles: [],
      experience: { schemaVersion: 2, pages: [{ id: 'pg_main', root: [] }], nodes: {} },
    };
    const store = makeStore({ published: { themeId: 'theme-classic', layoutJson: studioLayout } });

    const draft = await storefrontService.getOrCreateDraft(store.prisma, BIZ, 'RETAIL');

    expect(draft.layoutJson).toEqual(studioLayout);
  });
});

describe('through the serialized draft boundary', () => {
  test('the advisory lock is taken before the DRAFT and PUBLISHED reads and the create', async () => {
    const store = makeStore({ published: { themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT } });

    const draft = await getOrCreateDraftSafe(store.prisma, BIZ, 'FOOD_BEVERAGE');

    expect(store.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(store.lockCalls).toEqual([{ sql: 'SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))', id: BIZ }]);
    // withDraftMutation reads the draft once for its CAS check, then the
    // service reads it, then the published row, then creates the draft.
    expect(store.events).toEqual(['lock', 'find:DRAFT', 'find:DRAFT', 'find:PUBLISHED', 'create:DRAFT']);
    expect(draft.layoutJson).toEqual(PUBLISHED_LAYOUT);
  });

  test('a second load returns the reopened draft and creates nothing more', async () => {
    const store = makeStore({ published: { themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT } });

    const first = await getOrCreateDraftSafe(store.prisma, BIZ, 'FOOD_BEVERAGE');
    const second = await getOrCreateDraftSafe(store.prisma, BIZ, 'FOOD_BEVERAGE');

    expect(second.id).toBe(first.id);
    expect(store.prisma.businessStorefrontLayout.create).toHaveBeenCalledTimes(1);
  });

  test('publish then load: the draft is the layout just published, and publishing it again keeps the live storefront', async () => {
    const editedLayout = clone(PUBLISHED_LAYOUT);
    editedLayout.tiles[1].props.title = 'Waakye Fridays';
    const store = makeStore({
      draft: { id: 'draft-edit', themeId: 'theme-midnight', layoutJson: editedLayout },
      published: { id: 'pub-old', themeId: 'theme-classic', layoutJson: PUBLISHED_LAYOUT },
    });

    const published = await publishLayoutSafe(store.prisma, BIZ, OWNER);
    expect(published.status).toBe('PUBLISHED');
    expect(store.get('DRAFT')).toBeNull();

    const reopened = await getOrCreateDraftSafe(store.prisma, BIZ, 'FOOD_BEVERAGE');
    expect(reopened.status).toBe('DRAFT');
    expect(reopened.themeId).toBe('theme-midnight');
    expect(reopened.layoutJson).toEqual(editedLayout);
    expect(reopened.layoutJson.tiles[1].props.title).toBe('Waakye Fridays');

    const livePublished = clone(store.get('PUBLISHED'));
    const republished = await publishLayoutSafe(store.prisma, BIZ, OWNER);
    expect(republished.themeId).toBe(livePublished.themeId);
    expect(republished.layoutJson).toEqual(livePublished.layoutJson);
    expect(store.versions.map(v => v.version)).toEqual([1, 2, 3]);
    expect(store.versions[0].layoutJson).toEqual(PUBLISHED_LAYOUT);
    expect(store.versions.slice(1).map(v => v.layoutJson)).toEqual([editedLayout, editedLayout]);
  });
});

describe('GET /api/storefront/me/draft after a publish', () => {
  function app(store) {
    const a = express();
    a.set('prisma', store.prisma);
    a.use(express.json());
    a.use('/api/storefront', require('../routes/storefrontDraftBootstrapSafeRoutes'));
    a.use((err, req, res, next) => res.status(500).json({ success: false, message: 'Internal server error' }));
    return a;
  }
  const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;

  test('answers 200 with the reopened published draft in the existing envelope', async () => {
    const store = makeStore({ published: { id: 'pub-1', themeId: 'theme-midnight', layoutJson: PUBLISHED_LAYOUT } });
    const publishedBefore = clone(store.get('PUBLISHED'));

    const res = await request(app(store)).get('/api/storefront/me/draft').set('Authorization', auth);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(expect.objectContaining({
      businessProfileId: BIZ,
      status: 'DRAFT',
      themeId: 'theme-midnight',
      layoutJson: PUBLISHED_LAYOUT,
      theme: expect.objectContaining({ id: 'theme-midnight', key: 'midnight' }),
      updatedAt: expect.any(String),
    }));
    expect(res.body.data.id).not.toBe('pub-1');
    expect(JSON.parse(JSON.stringify(store.get('PUBLISHED')))).toEqual(JSON.parse(JSON.stringify(publishedBefore)));
  });
});
