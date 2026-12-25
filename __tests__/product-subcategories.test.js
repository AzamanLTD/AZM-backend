'use strict';
// =============================================================================
// Subcategories to browse by, the parts that need no database:
//   - a subcategory suggested from a name, in English and Ghanaian words;
//   - the overlay's DDL and the migration say the same, and the rows are whole;
//   - GET /api/discovery/subcategories is hidden while the switch is off.
// What is saved and found runs on PostgreSQL in product-subcategories.pg.test.js.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const { suggestSubcategory, _internal: words } = require('../services/marketplace/subcategorySuggestion');
const { SUBCATEGORY_DDL } = require('../infra/lib/subcategoryDdl');
const { TAXONOMY_ROWS, ensureTaxonomyRows } = require('../infra/lib/taxonomyRows');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

describe('suggesting a subcategory', () => {
    const suggest = (category, name, section) => suggestSubcategory({ category, name, section })?.id ?? null;

    test.each([
        ['Waakye special', 'LOCAL_DISHES'], ['Banku and tilapia', 'LOCAL_DISHES'], ['Omo tuo with groundnut soup', 'LOCAL_DISHES'],
        ['Hausa koko and bofrot', 'BREAKFAST'], ['Jollof rice with grilled chicken', 'RICE_NOODLES'], ['Grilled tilapia with banku', 'GRILLS'],
        ['Chinchinga', 'GRILLS'], ['Chicken burger', 'FAST_FOOD'], ['Beef pies', 'SNACKS_PASTRIES'], ['Assorted pastries', 'SNACKS_PASTRIES'],
        ['Sobolo 500ml', 'DRINKS'], ['Vegan jollof', 'VEGETARIAN'], ['Chocolate cake slice', 'DESSERTS'], ['Chef surprise', null],
    ])('Eat: %s', (name, id) => expect(suggest('FOOD_BEVERAGE', name)).toBe(id));

    test.each([
        ['GTP wax print, 6 yards', 'CLOTH_FABRICS'], ['Ntɔma', 'CLOTH_FABRICS'], ['Kente bag', 'BAGS'], ['Fugu smock', 'CLOTHES'],
        ['Summer dresses', 'CLOTHES'], ['Ahenema sandals', 'SHOES'], ['Shoe rack', 'HOME_FURNITURE'], ['Baby shoes', 'BABY_CHILDREN'],
        ['Krobo beads', 'JEWELLERY_WATCHES'], ['Men’s watches', 'JEWELLERY_WATCHES'], ['iPhone 13 case', 'PHONES_TABLETS'], ['Laptop bag', 'BAGS'],
        ['HP laptop', 'COMPUTERS'], ['Samsung TV 43in', 'ELECTRONICS'], ['Rice cooker', 'KITCHEN'], ['Bag of rice', 'GROCERIES'],
        ['Nkuto shea butter', 'BEAUTY_HAIR'], ['Bolga basket', 'ARTS_CRAFTS'], ['Car battery', 'CAR_PARTS'], ['Cement 50kg', 'BUILDING'],
        ['Exercise books', 'BOOKS_STATIONERY'], ['Ghana jersey', 'SPORTS'], ['Blue widget', null],
    ])('Shop: %s', (name, id) => expect(suggest('RETAIL', name)).toBe(id));

    test.each([['Two bedroom apartment', 'APARTMENTS'], ['Deluxe room', 'HOTELS'], ['Beach resort villa', 'RESORTS']])(
        'Stay: %s', (name, id) => expect(suggest('HOSPITALITY', name)).toBe(id));

    test('the section speaks only when the name says nothing', () => {
        expect(suggestSubcategory({ category: 'RETAIL', name: 'Size 42, black', section: { name: 'Shoes', taxonomy: 'UNMAPPED' } })).toEqual({ id: 'SHOES', from: 'SECTION' });
        expect(suggestSubcategory({ category: 'RETAIL', name: 'Leather belt', section: { name: 'Shoes', taxonomy: 'UNMAPPED' } })).toEqual({ id: 'CLOTHES', from: 'NAME' });
        expect(suggestSubcategory({
            category: 'FOOD_BEVERAGE', name: 'Chef surprise', section: { name: 'To begin', taxonomy: 'STARTERS' }, parents: new Map([['STARTERS', 'SNACKS_PASTRIES']]),
        })).toEqual({ id: 'SNACKS_PASTRIES', from: 'SECTION' });
    });

    test('a marketplace without subcategories gets no suggestion', () => {
        expect(suggest('LOGISTICS', 'Accra to Kumasi rice')).toBeNull();
        expect(suggest(null, 'Rice')).toBeNull();
    });

    test('every list belongs to an offered subcategory of its marketplace, and none is missing', () => {
        for (const [category, groups] of Object.entries(words.WORDS)) {
            const offered = TAXONOMY_ROWS.filter((r) => r.isOffered && r.applicableCategories.includes(category)).map((r) => r.id);
            // "Main dishes" is where a menu's main-course section lands, not a guess.
            expect(Object.keys(groups).sort()).toEqual(offered.filter((id) => id !== 'MEALS').sort());
            for (const entry of Object.values(groups).flat()) expect(words.wordsIn(entry).length).toBeLessThanOrEqual(words.LONGEST);
        }
    });
});

describe('the schema', () => {
    test('the overlay adds what the migration adds', () => {
        const migration = read('prisma/migrations/20261224235500_product_subcategory/migration.sql');
        const overlay = SUBCATEGORY_DDL.join('\n');
        const columns = [...migration.matchAll(/ALTER TABLE "(\w+)" ADD COLUMN IF NOT EXISTS "(\w+)" ([^;]+);/g)];
        expect(columns.map((m) => `${m[1]}.${m[2]}`).sort()).toEqual([
            'BusinessProduct.subcategory', 'CatalogSectionTaxonomy.icon', 'CatalogSectionTaxonomy.isOffered',
            'CatalogSectionTaxonomy.parentId', 'CatalogSectionTaxonomy.pictureUrl',
        ]);
        for (const [, table, column, type] of columns) {
            expect(overlay).toContain(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${type}`);
        }
        for (const text of [migration, overlay]) {
            expect(text).toContain('CREATE INDEX IF NOT EXISTS "BusinessProduct_subcategory_idx" ON "BusinessProduct"("subcategory")');
            // It may not fill anything in: a product already there is the shop's to sort.
            expect(text).not.toMatch(/\bDROP\b|\bDELETE\b|\bUPDATE\b/);
        }
    });

    test('the rows are whole: no id twice, every parent there, every chip of the first version kept', () => {
        const ids = TAXONOMY_ROWS.map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toEqual(expect.arrayContaining(['MEALS', 'STARTERS', 'SIDES', 'DRINKS', 'DESSERTS', 'ROOMS', 'RIDES', 'RETAIL_ITEMS', 'SERVICES', 'UNMAPPED']));
        for (const row of TAXONOMY_ROWS) {
            expect(row.id).toMatch(/^[A-Z][A-Z0-9_]{1,39}$/);
            if (row.parentId) expect(ids).toContain(row.parentId);
            if (row.isOffered) expect(row.icon).toMatch(/^[a-z][A-Za-z0-9]+$/);
        }
        expect(TAXONOMY_ROWS.filter((r) => r.isOffered && r.applicableCategories.includes('RETAIL'))).toHaveLength(18);
    });

    test('writing them twice asks for the same rows twice', async () => {
        const upsert = jest.fn(async () => ({}));
        await ensureTaxonomyRows({ catalogSectionTaxonomy: { upsert } });
        expect(upsert).toHaveBeenCalledTimes(TAXONOMY_ROWS.length);
        for (const [{ where, create, update }] of upsert.mock.calls) {
            expect(create.id).toBe(where.id);
            expect(update.isActive).toBe(true);
        }
    });
});

describe('GET /api/discovery/subcategories', () => {
    const app = express();
    app.set('prisma', { nothing: true });
    app.use('/api/discovery', require('../routes/discoveryRoutes'));
    const before = process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
    afterEach(() => {
        if (before === undefined) delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED; else process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = before;
    });

    test('is hidden while the switch is off', async () => {
        delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
        expect((await request(app).get('/api/discovery/subcategories')).status).toBe(404);
    });

    test('names a wrong category, and our own fault says nothing of why', async () => {
        process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = 'true';
        for (const category of ['NOPE', 'REAL_ESTATE']) {
            const wrong = await request(app).get(`/api/discovery/subcategories?category=${category}`);
            expect([wrong.status, wrong.body.field]).toEqual([422, 'category']);
        }
        const broken = await request(app).get('/api/discovery/subcategories');
        expect(broken.status).toBe(500);
        expect(broken.body).toEqual({ success: false, message: 'Internal server error' });
    });
});
