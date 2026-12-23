/**
 * Shop shelves on PostgreSQL: the store page as one shelf per catalogue
 * section in the merchant's order with the featured one first, a section as a
 * full wall with search and filters, and the owner arranging and featuring
 * shelves.
 */
const { PrismaClient } = require('@prisma/client');
const { seedBusiness } = require('./helpers/factories');
const priceSvc = require('../services/businessPriceService');
const shelvesSvc = require('../services/shopShelvesService');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('Shop shelves (PostgreSQL)', () => {
    let prisma;
    let biz;
    let other;
    const sections = {};
    const products = {};

    const legacyRouter = require('../routes/storefrontRoutes');
    const handlerOf = (router, routePath, method = 'get') => {
        const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
        return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const app = { settings: {}, get(k) { return this.settings[k]; }, set(k, v) { this.settings[k] = v; } };
    const read = (routePath, params, query = {}) => new Promise((resolve, reject) => {
        const req = { method: 'GET', headers: {}, params, query, body: {}, app, get: (k) => app.get(k) };
        const res = {
            app, statusCode: 200,
            status(c) { this.statusCode = c; return this; },
            json(b) { resolve({ status: this.statusCode, body: b }); return this; },
            setHeader() {},
        };
        Promise.resolve(handlerOf(legacyRouter, routePath)(req, res, (e) => (e ? reject(e) : undefined))).catch(reject);
    });
    const shelves = () => read('/:businessProfileId/shelves', { businessProfileId: biz.id });
    const wall = (sectionId, query) => read('/:businessProfileId/shelves/:sectionId', { businessProfileId: biz.id, sectionId }, query);

    const cediPrice = (productId, amountGhs) => prisma.$transaction((tx) => priceSvc.setPrice(tx, {
        businessProductId: productId, amountGhs, confirmedByType: 'BUSINESS', confirmedById: 'owner', confirm: true,
    }));

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        prisma = new PrismaClient();
        app.set('prisma', prisma);
        app.set('logger', { info() {}, warn() {}, error() {} });
        biz = (await seedBusiness(prisma)).biz;
        other = (await seedBusiness(prisma)).biz;
        const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        const section = (name, displayOrder, extra = {}) => prisma.catalogSection.create({
            data: { businessProfileId: biz.id, name, displayOrder, ...extra },
        });
        sections.phones = await section('Phones', 0);
        sections.cases = await section('Cases', 1);
        sections.chargers = await section('Chargers', 2);
        sections.hidden = await section('Old stock', 3, { isActive: false });
        sections.empty = await section('Coming soon', 4);
        sections.foreign = await prisma.catalogSection.create({ data: { businessProfileId: other.id, name: 'Theirs' } });

        const product = (key, name, sectionKey, extra = {}) => prisma.businessProduct.create({
            data: {
                businessProfileId: biz.id, name, slug: `shelf-${key}-${stamp}`, priceUsdc: null,
                isActive: true, isAvailable: true, catalogSectionId: sectionKey ? sections[sectionKey].id : null, ...extra,
            },
        });
        const colours = (...names) => [{ name: 'Colour', options: names.map((n) => ({ name: n, priceDelta: 0, priceDeltaGhs: '0.00' })) }];
        products.spark = await product('spark', 'Tecno Spark 20', 'phones', {
            stockQty: 2, totalOrders: 40,
            media: { cutoutUrl: 'https://res.cloudinary.com/demo/image/upload/spark-cutout.png', studio: { secret: true } },
            variants: [...colours('Black', 'Gold'), { name: 'Storage', options: [{ name: '128GB', priceDelta: 0, priceDeltaGhs: '0.00' }, { name: '256GB', priceDelta: 0, priceDeltaGhs: '300.00' }] }],
        });
        products.hot = await product('hot', 'Infinix Hot 40', 'phones', { stockQty: 0, totalOrders: 90, variants: colours('Blue') });
        products.gone = await product('gone', 'Itel A70', 'phones', { stockQty: 0, outOfStockDisplay: 'HIDE' });
        products.galaxy = await product('galaxy', 'Galaxy A15', 'phones', { stockQty: 12, totalOrders: 10, variants: colours('Black') });
        products.case = await product('case', 'Clear case', 'cases', {});
        products.charger = await product('charger', 'Fast charger', 'chargers', {});
        products.old = await product('old', 'Nokia 3310', 'hidden', {});
        products.loose = await product('loose', 'Screen wipe', null, {});
        products.off = await product('off', 'Withdrawn', 'phones', { isActive: false });
        await cediPrice(products.spark.id, '1800.00');
        await cediPrice(products.hot.id, '2100.00');
        await cediPrice(products.galaxy.id, '2600.00');
        await cediPrice(products.case.id, '45.00');
    });

    afterAll(async () => {
        if (biz) {
            await prisma.businessPrice.deleteMany({ where: { businessProduct: { businessProfileId: biz.id } } });
            await prisma.businessProduct.deleteMany({ where: { businessProfileId: biz.id } });
            await prisma.catalogSection.deleteMany({ where: { businessProfileId: { in: [biz.id, other.id] } } });
        }
        await prisma?.$disconnect();
    });

    test('one shelf per active section in the merchant order, then More; empty and inactive shelves left out', async () => {
        const { status, body } = await shelves();
        expect(status).toBe(200);
        expect(body.data.shelves.map((s) => s.name)).toEqual(['Phones', 'Cases', 'Chargers', 'More']);
        // seedBusiness gives the shop one product with no section ("Test Product").
        const more = body.data.shelves[3];
        expect(more.id).toBeNull();
        expect(more.products.map((p) => p.name).sort()).toEqual(['Nokia 3310', 'Screen wipe', 'Test Product']);
        expect(body.data.featuredSectionId).toBeNull();
    });

    test('a shelf leads with what can be bought, tells the stock truth and carries the cut-out', async () => {
        const { body } = await shelves();
        const phones = body.data.shelves[0];
        // The HIDE product at 0 and the inactive one are not on the shelf.
        expect(phones.products.map((p) => p.name)).toEqual(['Tecno Spark 20', 'Galaxy A15', 'Infinix Hot 40']);
        expect(phones.productCount).toBe(3);
        const [spark, galaxy, hot] = phones.products;
        expect(spark).toMatchObject({ priceGhs: '1800.00', priceUsdc: null, stockState: 'LOW', stockLeft: 2, soldOut: false });
        expect(spark.cutoutUrl).toBe('https://res.cloudinary.com/demo/image/upload/spark-cutout.png');
        expect(spark.media).toBeUndefined();
        expect(JSON.stringify(spark)).not.toContain('secret');
        expect(spark.colours).toEqual(['Black', 'Gold']);
        expect(spark.sizes).toEqual(['128GB', '256GB']);
        expect(galaxy).toMatchObject({ stockState: 'IN_STOCK', stockLeft: null });
        expect(hot).toMatchObject({ soldOut: true, stockState: 'SOLD_OUT' });
        expect(JSON.stringify(body)).not.toMatch(/stockQty|totalOrders|totalRevenue|costPrice/);
    });

    test('the owner features a shelf: it comes first; featuring another moves it; only one at a time', async () => {
        let out = await shelvesSvc.featureSection(prisma, { businessProfileId: biz.id, sectionId: sections.chargers.id, featured: true });
        expect(out.status).toBe(200);
        let { body } = await shelves();
        expect(body.data.shelves.map((s) => s.name)).toEqual(['Chargers', 'Phones', 'Cases', 'More']);
        expect(body.data.shelves[0].featured).toBe(true);
        expect(body.data.featuredSectionId).toBe(sections.chargers.id);

        out = await shelvesSvc.featureSection(prisma, { businessProfileId: biz.id, sectionId: sections.cases.id, featured: true });
        expect(out.status).toBe(200);
        expect(await prisma.catalogSection.count({ where: { businessProfileId: biz.id, isFeatured: true } })).toBe(1);
        ({ body } = await shelves());
        expect(body.data.shelves[0].name).toBe('Cases');

        out = await shelvesSvc.featureSection(prisma, { businessProfileId: biz.id, sectionId: sections.cases.id, featured: false });
        expect(out.body.featuredSectionId).toBeNull();
        expect(await prisma.catalogSection.count({ where: { businessProfileId: biz.id, isFeatured: true } })).toBe(0);

        // Another business's section, or a bad value: refused, nothing changed.
        expect((await shelvesSvc.featureSection(prisma, { businessProfileId: biz.id, sectionId: sections.foreign.id, featured: true })).status).toBe(404);
        expect((await shelvesSvc.featureSection(prisma, { businessProfileId: biz.id, sectionId: sections.cases.id, featured: 'yes' })).status).toBe(400);
    });

    test('the owner arranges the shelves; sections left out follow; a foreign id is refused and nothing moves', async () => {
        const before = await prisma.catalogSection.findMany({ where: { businessProfileId: biz.id }, orderBy: { displayOrder: 'asc' }, select: { id: true } });
        const refused = await shelvesSvc.arrangeSections(prisma, { businessProfileId: biz.id, orderedIds: [sections.cases.id, sections.foreign.id] });
        expect(refused).toMatchObject({ status: 404, code: 'SECTION_NOT_FOUND', sectionIds: [sections.foreign.id] });
        const unchanged = await prisma.catalogSection.findMany({ where: { businessProfileId: biz.id }, orderBy: { displayOrder: 'asc' }, select: { id: true } });
        expect(unchanged).toEqual(before);

        const out = await shelvesSvc.arrangeSections(prisma, { businessProfileId: biz.id, orderedIds: [sections.chargers.id, sections.cases.id] });
        expect(out.status).toBe(200);
        const { body } = await shelves();
        expect(body.data.shelves.map((s) => s.name)).toEqual(['Chargers', 'Cases', 'Phones', 'More']);
        expect((await shelvesSvc.arrangeSections(prisma, { businessProfileId: biz.id, orderedIds: [sections.cases.id, sections.cases.id] })).status).toBe(400);
    });

    test('a section opens as a full wall: search, colour, size, cedi price, in stock, sort, and the filters it has', async () => {
        let { status, body } = await wall(sections.phones.id, {});
        expect(status).toBe(200);
        expect(body.data.section).toMatchObject({ id: sections.phones.id, name: 'Phones' });
        expect(body.data.total).toBe(3);
        expect(body.data.facets).toEqual({
            colours: ['Black', 'Blue', 'Gold'],
            sizes: ['128GB', '256GB'],
            priceGhs: { min: '1800.00', max: '2600.00' },
        });

        ({ body } = await wall(sections.phones.id, { colour: 'black' }));
        expect(body.data.products.map((p) => p.name).sort()).toEqual(['Galaxy A15', 'Tecno Spark 20']);
        ({ body } = await wall(sections.phones.id, { size: '256GB' }));
        expect(body.data.products.map((p) => p.name)).toEqual(['Tecno Spark 20']);
        ({ body } = await wall(sections.phones.id, { minGhs: '2000', maxGhs: '2500' }));
        expect(body.data.products.map((p) => p.name)).toEqual(['Infinix Hot 40']);
        ({ body } = await wall(sections.phones.id, { inStock: 'true', sort: 'price_desc' }));
        expect(body.data.products.map((p) => p.name)).toEqual(['Galaxy A15', 'Tecno Spark 20']);
        ({ body } = await wall(sections.phones.id, { q: 'galaxy' }));
        expect(body.data.products.map((p) => p.name)).toEqual(['Galaxy A15']);
        ({ body } = await wall(sections.phones.id, { limit: '1' }));
        expect(body.data.products).toHaveLength(1);
        expect(body.data.nextOffset).toBe(1);

        ({ body } = await wall('more', {}));
        expect(body.data.section).toMatchObject({ id: null, name: 'More' });
        expect(body.data.products.map((p) => p.name).sort()).toEqual(['Nokia 3310', 'Screen wipe', 'Test Product']);
    });

    test('a wall refuses what it cannot answer', async () => {
        expect((await wall(sections.hidden.id, {})).status).toBe(404);
        expect((await wall(sections.foreign.id, {})).status).toBe(404);
        const bad = await wall(sections.phones.id, { minGhs: 'cheap' });
        expect(bad).toMatchObject({ status: 400, body: { code: 'INVALID_FILTER' } });
        expect((await read('/:businessProfileId/shelves', { businessProfileId: '00000000-0000-0000-0000-000000000000' })).status).toBe(404);
    });
});
