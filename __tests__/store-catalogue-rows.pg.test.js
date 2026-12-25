'use strict';
// =============================================================================
// The themes, building blocks and layouts of a shop's page, as every release
// and boot leaves them (infra/lib/storeCatalogueRows.js), on real PostgreSQL.
// The live server had none for months, so no shop could open its page editor.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { PrismaClient } = require('@prisma/client');
const { ensureStoreCatalogue } = require('../infra/lib/storeCatalogueRows');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('the store catalogue (real PostgreSQL)', () => {
    let db;
    beforeAll(() => { db = new PrismaClient(); });
    afterAll(() => db.$disconnect());

    test('the free ones are there, each once, and nothing that needs a stake is added', async () => {
        const before = await db.businessStorefrontTheme.count({ where: { tier: { not: 'FREE' } } });
        await Promise.all([ensureStoreCatalogue(db), ensureStoreCatalogue(db)]); // two servers starting together
        const themes = await db.businessStorefrontTheme.findMany({ where: { key: { in: ['classic_light', 'minimal_mono'] } } });
        expect(themes).toHaveLength(2);
        expect(await db.businessStorefrontTheme.count({ where: { tier: { not: 'FREE' } } })).toBe(before);
        expect(await db.businessStorefrontWidgetCatalog.count({ where: { widgetType: { in: ['hero_header', 'product_grid', 'contact_card'] } } })).toBe(3);
        const layouts = await db.businessStorefrontLayoutTemplate.findMany({ where: { name: { in: ['Restaurant Starter', 'Retail Store', 'Hotel Showcase'] } } });
        expect(layouts.map((l) => l.name).sort()).toEqual(['Hotel Showcase', 'Restaurant Starter', 'Retail Store']);
        expect(layouts.every((l) => l.themeId)).toBe(true);
        expect(await ensureStoreCatalogue(db)).toEqual({ themes: 0, widgets: 0, templates: 0 });
    });

    test('a change made to a row, or switching it off, stays', async () => {
        await ensureStoreCatalogue(db);
        const where = { key: 'minimal_mono' };
        const was = await db.businessStorefrontTheme.findUnique({ where });
        try {
            await db.businessStorefrontTheme.update({ where, data: { name: 'Ours', isActive: false } });
            await ensureStoreCatalogue(db);
            expect(await db.businessStorefrontTheme.findUnique({ where })).toMatchObject({ name: 'Ours', isActive: false });
        } finally {
            await db.businessStorefrontTheme.update({ where, data: { name: was.name, isActive: was.isActive } });
        }
    });
});
