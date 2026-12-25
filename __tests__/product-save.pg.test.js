'use strict';

/**
 * One save of a product, the business's own list, and a SKU that is unique inside
 * one business only, on real PostgreSQL behind the real routes.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `save-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp, unique } = require('./helpers/shopApp');
const { migrationSql } = require('../infra/install-app-schema-overlay');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const PICTURES = ['https://pics.test/a.jpg', 'https://pics.test/b.jpg'];

run('products as the business works on them (PostgreSQL)', () => {
    let world; let shop; let other; let keeper; let cook; let photographer; let section;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/business', require('../routes/businessRoutes'));
        });
        shop = await world.shop();
        other = await world.shop();
        keeper = await world.staff(shop.biz, ['retail.manage']);
        cook = await world.staff(shop.biz, ['restaurant.menu.manage']);
        photographer = await world.staff(shop.biz, ['products.photos.manage']);
        section = await world.db.catalogSection.create({ data: { businessProfileId: shop.biz.id, name: 'Shoes' } });
    }, 120000);
    afterAll(() => world?.close(), 120000);

    const create = (body, who = shop.owner) => world.call(who, 'post', '/business/products/save', { idempotencyKey: unique(), name: 'Sneaker', priceGhs: '250.00', ...body });
    const save = (product, body, who = shop.owner) => world.call(who, 'put', `/business/products/${product.id}/save`, { idempotencyKey: unique(), revision: product.revision, ...body });
    const read = async (product, who = shop.owner) => (await world.call(who, 'get', `/business/products/manage/${product.id}`)).body.product;
    const list = async (query = '', who = shop.owner) => (await world.call(who, 'get', `/business/products/manage${query}`)).body;

    describe('one save', () => {
        test('a new product with everything at once, and the same save sent again is one product', async () => {
            const body = {
                idempotencyKey: unique(), name: 'Runner', priceGhs: '250', description: 'Light', imageUrls: PICTURES, catalogSectionId: section.id, locationId: shop.places[0].id,
                variants: [{ name: '42' }, { name: '43', priceDeltaGhs: '10' }], modifierGroups: [{ name: 'Extras', options: [{ name: 'Laces', priceDeltaGhs: '5.50' }] }],
                stockQty: 4, lowStockThreshold: 0, costPriceGhs: '180.50', sku: ` RUN-${unique()} `, barcode: '600100', isActive: false,
            };
            const both = await Promise.all([create(body), create(body)]);
            expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
            expect(both[0].body.product.id).toBe(both[1].body.product.id);
            const { product } = both.find((r) => r.status === 201).body;
            expect(product).toMatchObject({
                name: 'Runner', priceGhs: '250.00', description: 'Light', imageUrl: PICTURES[0], imageUrls: PICTURES, section: { name: 'Shoes' }, branch: { id: shop.places[0].id },
                counted: true, stockQty: 4, lowStockAt: 0, stockLevel: 'OK', costPriceGhs: '180.50', sku: body.sku.trim(), barcode: '600100', hidden: true, isActive: false,
                variants: [{ name: '42' }, { name: '43', priceDeltaGhs: '10.00' }], modifierGroups: [{ name: 'Extras', options: [{ name: 'Laces', priceDeltaGhs: '5.50' }] }],
            });
            expect(await world.db.businessPrice.count({ where: { businessProductId: product.id } })).toBe(1);
            // The first figure is in the stock history with who typed it.
            const [row] = await world.db.auditLog.findMany({ where: { action: 'RETAIL_STOCK_ADJUSTED', metadata: { path: ['productId'], equals: product.id } } });
            expect(row).toMatchObject({ actorId: shop.owner.id, metadata: { before: null, after: 4 } });
            // The same key for something else is not this save.
            expect((await create({ ...body, name: 'Walker' })).body.code).toBe('KEY_USED');
        });

        test('a field left out stays, an emptied one is emptied, name and price cannot be', async () => {
            const { product } = (await create({ description: 'Light', imageUrls: PICTURES, catalogSectionId: section.id, sku: `S-${unique()}`, variants: [{ name: 'S' }], stockQty: 3 })).body;
            const renamed = (await save(product, { name: 'Trainer' })).body.product;
            expect(renamed).toMatchObject({ name: 'Trainer', priceGhs: '250.00', description: 'Light', imageUrls: PICTURES, sku: product.sku, stockQty: 3, section: { id: section.id } });
            const emptied = (await save(renamed, { description: '', catalogSectionId: null, sku: '', variants: null, imageUrls: [], stockQty: null, expectedStockQty: 3 })).body.product;
            expect(emptied).toMatchObject({ name: 'Trainer', description: null, section: null, sku: null, variants: [], imageUrls: [], noPicture: true, counted: false, stockQty: null });
            expect((await save(emptied, { name: '' })).body.code).toBe('NAME_REQUIRED');
            expect((await save(emptied, { priceGhs: null })).body.code).toBe('PRICE_REQUIRED');
        });

        test('all or nothing: one wrong part leaves every part as it was', async () => {
            const { product } = (await create({ stockQty: 3 })).body;
            const foreign = await world.db.catalogSection.create({ data: { businessProfileId: other.biz.id, name: 'Theirs' } });
            for (const [bad, code] of [
                [{ catalogSectionId: foreign.id }, 'SECTION_NOT_FOUND'], [{ locationId: other.places[0].id }, 'BRANCH_NOT_FOUND'], [{ costPriceGhs: '1.234' }, 'INVALID_COST_GHS'],
                [{ imageUrls: ['javascript:alert(1)'] }, 'INVALID_FIELD'], [{ variants: [{ name: 'S' }, { name: 's' }] }, 'OPTION_TWICE'],
                [{ variants: [{ name: 'S', priceDeltaGhs: '-300' }] }, 'GHS_FINAL_PRICE_NOT_POSITIVE'], [{ lowStockThreshold: -1 }, 'INVALID_LOW_LEVEL'],
                [{ stockQty: 9, expectedStockQty: 2 }, 'STOCK_COUNT_CHANGED'],
            ]) {
                const res = await save(product, { name: 'Changed', priceGhs: '99.00', ...bad });
                expect(res.body.code).toBe(code);
                expect(res.status).toBeGreaterThanOrEqual(400);
            }
            expect(await read(product)).toEqual(product);
        });

        test('two people edit the same product: the later save is refused and shown what is there', async () => {
            const { product } = (await create()).body;
            const both = await Promise.all([save(product, { name: 'By Ama' }), save(product, { name: 'By Kofi' }, keeper)]);
            expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
            const refused = both.find((r) => r.status === 409).body;
            const now = await read(product);
            expect(refused).toMatchObject({ code: 'PRODUCT_CHANGED', product: { name: now.name, revision: now.revision } });
            // A change through an older route counts too.
            await world.call(shop.owner, 'patch', `/business/products/${product.id}`, { description: 'Older app' });
            expect((await save(now, { name: 'Again' })).body.code).toBe('PRODUCT_CHANGED');
        });

        test('a sale in between does not stop the save and is not undone by it', async () => {
            const { product } = (await create({ stockQty: 10 })).body;
            await world.db.businessProduct.update({ where: { id: product.id }, data: { stockQty: { decrement: 2 }, totalOrders: { increment: 1 } } });
            // The editor sends back the figure it showed.
            const res = await save(product, { name: 'Sold meanwhile', stockQty: 10, expectedStockQty: 10 });
            expect(res.body.product).toMatchObject({ name: 'Sold meanwhile', stockQty: 8 });
            expect((await save(res.body.product, { stockQty: 12, expectedStockQty: 10 })).body).toMatchObject({ code: 'STOCK_COUNT_CHANGED', stockQty: 8 });
            expect((await save(res.body.product, { stockQty: 12, expectedStockQty: 8 })).body.product.stockQty).toBe(12);
        });

        test('each part needs its own right, and another business finds nothing', async () => {
            const { product } = (await create()).body;
            expect((await save(product, { name: 'Soup', sku: 'X' }, cook)).body).toMatchObject({ code: 'NOT_ALLOWED', fields: ['sku'] });
            expect((await save(product, { imageUrls: PICTURES, name: 'Mine' }, photographer)).body).toMatchObject({ code: 'NOT_ALLOWED', fields: ['name'] });
            expect((await create({}, photographer)).status).toBe(403);
            const shot = await save(product, { imageUrls: PICTURES }, photographer);
            expect(shot.body.product).toMatchObject({ imageUrls: PICTURES });
            expect(shot.body.product.priceGhs).toBeUndefined();
            expect((await save(await read(product), { name: 'Soup' }, cook)).body.product.name).toBe('Soup');
            expect((await save(product, { name: 'Mine' }, other.owner)).status).toBe(404);
            expect((await world.call(other.owner, 'get', `/business/products/manage/${product.id}`)).status).toBe(404);
            expect((await create({}, await world.user())).status).toBe(403);
        });
    });

    describe('a SKU', () => {
        test('is unique inside one business only, with a plain answer when taken', async () => {
            const sku = `SAME-${unique()}`;
            const first = (await create({ sku })).body.product;
            expect((await create({ sku }, other.owner)).status).toBe(201);
            const taken = await create({ sku });
            expect(taken.status).toBe(409);
            expect(taken.body).toMatchObject({ code: 'SKU_TAKEN', message: 'Another of your products already has this SKU.', field: 'sku' });
            // The older route answers the same, and an emptied code never clashes.
            const plain = (await create()).body.product;
            const old = await world.call(shop.owner, 'patch', `/business-os/retail/products/${plain.id}/barcode`, { sku });
            expect([old.status, old.body.code]).toEqual([409, 'SKU_TAKEN']);
            for (const id of [plain.id, first.id]) expect((await world.call(shop.owner, 'patch', `/business-os/retail/products/${id}/barcode`, { sku: '' })).body.product.sku).toBe(null);
        });

        test('the migration moves the rule on a table with products, and leaves the old one when it cannot finish', async () => {
            const { Client } = require('pg');
            const client = new Client({ connectionString: process.env.DATABASE_URL.split('?')[0] });
            await client.connect();
            const indexes = async () => (await client.query('SELECT indexname FROM pg_indexes WHERE schemaname=\'sku_move\' AND indexname LIKE \'%sku%\' ORDER BY 1')).rows.map((r) => r.indexname);
            try {
                await client.query(`CREATE SCHEMA sku_move; SET search_path TO sku_move;
                    CREATE TABLE "BusinessProfile" (id TEXT PRIMARY KEY); CREATE TABLE "BusinessProduct" (id TEXT PRIMARY KEY,"businessProfileId" TEXT NOT NULL,sku VARCHAR(50));
                    CREATE UNIQUE INDEX "BusinessProduct_sku_key" ON "BusinessProduct"("sku");
                    INSERT INTO "BusinessProfile" VALUES ('a'),('b'); INSERT INTO "BusinessProduct" VALUES ('1','a','X'),('2','a',NULL),('3','a',NULL),('4','b','Y')`);
                await expect(client.query("INSERT INTO \"BusinessProduct\" VALUES ('5','b','X')")).rejects.toThrow(/unique/);
                // Stopped after the last line: everything is as before.
                await client.query('BEGIN');
                await client.query(migrationSql('20261226101000_shop_products'));
                await client.query('ROLLBACK');
                expect(await indexes()).toEqual(['BusinessProduct_sku_key']);

                await client.query('BEGIN');
                await client.query(migrationSql('20261226101000_shop_products'));
                await client.query('COMMIT');
                expect(await indexes()).toEqual(['BusinessProduct_businessProfileId_sku_key']);
                await client.query("INSERT INTO \"BusinessProduct\" VALUES ('5','b','X')");
                await expect(client.query("INSERT INTO \"BusinessProduct\" VALUES ('6','a','X')")).rejects.toThrow(/unique/);
            } finally {
                await client.query('DROP SCHEMA IF EXISTS sku_move CASCADE');
                await client.end();
            }
            // Every release runs this one again: it must not bring the old rule back.
            const overlay = require('fs').readFileSync(require.resolve('../infra/install-business-os-overlay'), 'utf8');
            expect(overlay).not.toMatch(/CREATE UNIQUE INDEX[^\n]*"BusinessProduct"\("sku"\)/);
        });
    });

    describe('the list', () => {
        let mine; let own;
        beforeAll(async () => {
            mine = await world.shop({ category: 'FOOD_BEVERAGE' });
            // The one every seeded business comes with.
            await world.db.businessProduct.deleteMany({ where: { businessProfileId: mine.biz.id } });
            own = await world.db.catalogSection.create({ data: { businessProfileId: mine.biz.id, name: 'Soups' } });
            const add = (name, data) => world.product(mine.biz, { name, imageUrls: PICTURES, ...data });
            await add('Light soup', { catalogSectionId: own.id, isAvailable: false });
            await add('Palm nut 100%', { catalogSectionId: own.id, stockQty: 0, sku: `P-${unique()}` });
            await add('Kenkey', { stockQty: 2, lowStockThreshold: null });
            await add('Waakye', { stockQty: 2, lowStockThreshold: 0 });
            await add('Banku', { isActive: false, imageUrls: [], barcode: '777001' });
            await world.product(other.biz, { name: 'Light soup of others' });
        });
        const names = async (query) => (await list(query, mine.owner)).products.map((p) => p.name).sort();

        test('each row has its picture, stock and marks; the counts say how many of each', async () => {
            const { products, counts } = await list('', mine.owner);
            expect(counts).toEqual({ all: 5, hidden: 1, soldOut: 2, low: 1, noPicture: 1 });
            const row = (name) => products.find((p) => p.name === name);
            expect(row('Light soup')).toMatchObject({ imageUrl: PICTURES[0], section: { id: own.id, name: 'Soups' }, counted: false, stockQty: null, stockLevel: 'UNTRACKED', soldOut: true, hidden: false, priceGhs: '45.00' });
            expect(row('Kenkey')).toMatchObject({ stockLevel: 'LOW', lowStockAt: 5, soldOut: false });
            // A level of 0 warns only when it is gone.
            expect(row('Waakye')).toMatchObject({ stockLevel: 'OK', lowStockAt: 0 });
            expect(row('Banku')).toMatchObject({ hidden: true, noPicture: true, imageUrl: null });
        });

        test('a word, a section and the marks narrow it; the marks say what the rows say', async () => {
            expect(await names('?q=soup')).toEqual(['Light soup']);
            expect(await names('?q=100%25')).toEqual(['Palm nut 100%']);
            expect(await names('?q=%25')).toEqual(['Palm nut 100%']);
            expect(await names('?q=7770')).toEqual(['Banku']);
            expect(await names(`?sectionId=${own.id}`)).toEqual(['Light soup', 'Palm nut 100%']);
            expect(await names('?sectionId=none')).toEqual(['Banku', 'Kenkey', 'Waakye']);
            const { products } = await list('', mine.owner);
            for (const [mark, has] of [['SOLD_OUT', (p) => p.soldOut], ['LOW', (p) => p.stockLevel === 'LOW'], ['HIDDEN', (p) => p.hidden], ['SHOWN', (p) => !p.hidden], ['NO_PICTURE', (p) => p.noPicture]]) {
                expect(await names(`?marks=${mark}`)).toEqual(products.filter(has).map((p) => p.name).sort());
            }
            expect(await names('?marks=HIDDEN,LOW')).toEqual([]);
            expect((await world.call(mine.owner, 'get', '/business/products/manage?marks=ODD')).body.code).toBe('MARK_UNKNOWN');
        });

        test('pages neither repeat nor miss, also when many were made at once', async () => {
            const at = new Date();
            await world.db.businessProduct.updateMany({ where: { businessProfileId: mine.biz.id }, data: { createdAt: at } });
            const seen = [];
            let cursor = '';
            do {
                const page = await list(`?limit=2${cursor && `&cursor=${cursor}`}`, mine.owner);
                seen.push(...page.products.map((p) => p.id));
                cursor = page.nextCursor || '';
            } while (cursor);
            expect(seen).toHaveLength(5);
            expect(new Set(seen).size).toBe(5);
        });
    });
});
