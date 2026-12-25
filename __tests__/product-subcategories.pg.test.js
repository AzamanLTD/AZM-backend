'use strict';
// =============================================================================
// Subcategories on real PostgreSQL:
//   - the SQL twins used by browsing agree with the JavaScript they copy (a
//     current cedi price; a menu section's hours);
//   - only subcategories with something to show are listed;
//   - the feed installed apps use finds a thing by its own subcategory, by its
//     section's, and by the wide chip above it;
//   - a shop sorts its own things: suggestions are only suggestions, nothing it
//     chose is overwritten, and another shop's things are out of reach.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient, Prisma } = require('@prisma/client');
const prices = require('../services/businessPriceService');
const discovery = require('../services/marketplace/discoveryService');
const { servedSql } = require('../services/marketplace/browseSql');
const { browseSubcategories, forget } = require('../services/marketplace/browseSubcategories');
const { ensureTaxonomyRows } = require('../infra/lib/taxonomyRows');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MARK = 'SubcatT';

run('subcategories (real PostgreSQL)', () => {
    let db;
    let n = 0;
    const next = () => { n += 1; return `${Date.now()}${n}`; };

    async function clean() {
        const mine = { businessProfile: { businessName: { startsWith: MARK } } };
        await db.businessPrice.deleteMany({ where: { businessProduct: mine } });
        await db.businessProduct.deleteMany({ where: mine });
        await db.catalogSection.deleteMany({ where: mine });
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: MARK } } });
        await db.auditLog.deleteMany({ where: { action: 'PRODUCT_SUBCATEGORIES_SET' } });
        await db.user.deleteMany({ where: { username: { startsWith: MARK } } });
    }
    beforeAll(async () => {
        db = new PrismaClient();
        await ensureTaxonomyRows(db);
    });
    beforeEach(async () => { await clean(); forget(); discovery.invalidateDiscoveryFeedCache(); });
    afterAll(async () => { await clean(); await db.$disconnect(); });

    async function shop(category = 'RETAIL') {
        const id = next();
        const user = await db.user.create({ data: { username: `${MARK}${id}`, email: `${id}@t.test`, password: 'x' } });
        const profile = await db.businessProfile.create({
            data: { userId: user.id, businessName: `${MARK} ${id}`, bizId: `BIZ-S${id}`.slice(0, 20), category },
        });
        return { ...profile, owner: user };
    }
    async function thing(biz, name, { price = '10.00', ...data } = {}) {
        const product = await db.businessProduct.create({ data: { businessProfileId: biz.id, name, slug: `${MARK}-${next()}`, imageUrls: [], ...data } });
        if (price) {
            await prices.setPrice(db, {
                businessProductId: product.id, amountGhs: price, currency: 'GHS', scope: 'DEFAULT', locationId: null,
                confirm: true, confirmedByType: 'BUSINESS', confirmedById: '1', note: MARK,
            });
        }
        return product;
    }
    const section = (biz, name, taxonomy = 'UNMAPPED') => db.catalogSection.create({ data: { businessProfileId: biz.id, name, taxonomy } });

    // ─── the SQL twins ───────────────────────────────────────────────────────

    test('a current cedi price is the same thing in SQL and in JavaScript', async () => {
        const biz = await shop();
        const past = new Date(Date.now() - 60_000);
        const good = { currency: 'GHS', scope: 'DEFAULT', status: 'ACTIVE', effectiveFrom: past, confirmedByType: 'BUSINESS', confirmedById: '1', confirmedAt: past };
        const changes = [
            {}, { confirmedByType: 'ADMIN' }, { currency: 'USD' }, { status: 'SUPERSEDED', effectiveTo: past }, { effectiveTo: past },
            { effectiveFrom: new Date(Date.now() + 3_600_000) }, { confirmedByType: 'MIGRATION' }, { confirmedAt: null, confirmedByType: null, confirmedById: null },
        ];
        const ids = [];
        for (const change of changes) {
            const product = await thing(biz, 'x', { price: null });
            // Some of these the database itself may refuse; those need no twin.
            const row = await db.businessPrice.create({
                data: { businessProductId: product.id, amountExact: new Prisma.Decimal('5.00'), note: MARK, ...good, ...change },
            }).catch(() => null);
            if (row) ids.push(row.id);
        }
        // The two good ones, and at least two that must not count.
        expect(ids.length).toBeGreaterThanOrEqual(4);
        const js = await db.businessPrice.findMany({ where: { id: { in: ids }, ...prices.eligibleCurrentGhsPriceWhere() }, select: { id: true } });
        const sql = await db.$queryRaw`SELECT price."id" FROM "BusinessPrice" price WHERE price."id" = ANY(${ids}) AND ${prices.eligibleCurrentGhsPriceSql('price')}`;
        expect(sql.map((r) => r.id).sort()).toEqual(js.map((r) => r.id).sort());
        expect(js).toHaveLength(2);
    });

    test('a section’s hours are read the same in SQL and in JavaScript', async () => {
        const { sectionWindowOpen } = discovery._internal;
        const hours = [null, '06:00', '11:00', '23:30', ' 08:15 ', '24:00', '7:00', 'noon', ''];
        const pairs = hours.flatMap((from) => hours.map((to) => ({ from, to })));
        for (const now of [0, 360, 400, 660, 661, 1410, 1439]) {
            const rows = await db.$queryRaw`SELECT ${servedSql('s', now)} AS served
                FROM (SELECT x->>'from' AS "availableFrom", x->>'to' AS "availableTo", i
                        FROM jsonb_array_elements(${JSON.stringify(pairs)}::jsonb) WITH ORDINALITY AS t(x, i)) s ORDER BY i`;
            expect(rows.map((r) => r.served)).toEqual(
                pairs.map(({ from, to }) => sectionWindowOpen({ availableFrom: from, availableTo: to }, now)));
        }
    });

    // ─── what people browse by ───────────────────────────────────────────────

    test('only subcategories with something to show now are listed, in their order', async () => {
        const biz = await shop();
        await thing(biz, 'Sandals', { subcategory: 'SHOES' });
        await thing(biz, 'Tote', { subcategory: 'BAGS', isAvailable: false });     // sold out
        await thing(biz, 'Drum', { subcategory: 'ARTS_CRAFTS', price: null });     // no price yet
        await thing(biz, 'Tyre', { catalogSectionId: (await section(biz, 'Parts', 'CAR_PARTS')).id });
        const [{ category, subcategories }] = await browseSubcategories(db, { category: 'RETAIL' });
        expect(category).toBe('RETAIL');
        const ids = subcategories.map((s) => s.id);
        expect(ids).toEqual(expect.arrayContaining(['SHOES', 'CAR_PARTS']));
        expect(ids.indexOf('SHOES')).toBeLessThan(ids.indexOf('CAR_PARTS'));
        for (const absent of ['BAGS', 'ARTS_CRAFTS', 'RETAIL_ITEMS']) expect(ids).not.toContain(absent);
        expect(subcategories.find((s) => s.id === 'SHOES')).toEqual({ id: 'SHOES', label: 'Shoes', icon: 'runningShoes', pictureUrl: null });
    });

    test('installed apps: a chip finds a thing by its own subcategory, its section’s, and the finer ones below', async () => {
        const biz = await shop();
        const mark = `find${next()}`;
        const drawer = await section(biz, 'Everything');
        const own = await thing(biz, `${mark} sandals`, { subcategory: 'SHOES', catalogSectionId: drawer.id });
        const bySection = await thing(biz, `${mark} heels`, { catalogSectionId: (await section(biz, 'Shoes', 'SHOES')).id });
        const moved = await thing(biz, `${mark} belt`, { subcategory: 'CLOTHES', catalogSectionId: (await section(biz, 'Shoes 2', 'SHOES')).id });
        const none = await thing(biz, `${mark} mystery`, { catalogSectionId: drawer.id });
        const closed = await section(biz, 'Closed');
        await db.catalogSection.update({ where: { id: closed.id }, data: { isActive: false } });
        await thing(biz, `${mark} hidden`, { subcategory: 'SHOES', catalogSectionId: closed.id });

        const find = async (query) => (await discovery.searchDiscoveryItems(db, { q: mark, ...query })).items;
        const ids = (items) => items.map((i) => i.id).sort();
        const shoes = await find({ taxonomy: 'SHOES' });
        expect(ids(shoes)).toEqual([own.id, bySection.id].sort());
        expect(shoes.find((i) => i.id === own.id).subcategory).toBe('SHOES');
        expect(shoes.find((i) => i.id === bySection.id).subcategory).toBeNull();
        expect(ids(await find({ taxonomy: 'RETAIL_ITEMS' }))).toEqual([own.id, bySection.id, moved.id].sort());
        expect(ids(await find({}))).toEqual([own.id, bySection.id, moved.id, none.id].sort());
        await expect(find({ taxonomy: 'SHOOZ' })).rejects.toMatchObject({ field: 'taxonomy' });
    });

    // ─── a shop sorting its things ───────────────────────────────────────────

    const app = express();
    app.use(express.json());
    app.use('/api/business-os', require('../routes/businessOSSubcategoryRoutes'));
    app.use('/api/business', require('../routes/businessRoutes'));
    beforeEach(() => app.set('prisma', db));
    const as = (user, method, url) => request(app)[method](url)
        .set('Authorization', `Bearer ${jwt.sign({ id: user.id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`);

    test('the unsorted list counts and suggests, and saves nothing by itself', async () => {
        const biz = await shop();
        const drawer = await section(biz, 'Everything');
        const kente = await thing(biz, 'Kente cloth, 6 yards', { catalogSectionId: drawer.id });
        const odd = await thing(biz, 'Blue widget', { price: null });
        await thing(biz, 'Sorted', { subcategory: 'BAGS' });
        await thing(biz, 'Sorted by section', { catalogSectionId: (await section(biz, 'Shoes', 'SHOES')).id });
        await thing(biz, 'Taken down', { isActive: false });

        const first = (await as(biz.owner, 'get', '/api/business-os/products/unsorted?limit=1')).body;
        expect(first).toMatchObject({ success: true, total: 2 });
        const second = (await as(biz.owner, 'get', `/api/business-os/products/unsorted?limit=1&cursor=${first.nextCursor}`)).body;
        expect(second.nextCursor).toBeNull();
        const listed = Object.fromEntries([...first.products, ...second.products].map((p) => [p.id, p]));
        expect(Object.keys(listed).sort()).toEqual([kente.id, odd.id].sort());
        expect(listed[kente.id]).toEqual({
            id: kente.id, name: 'Kente cloth, 6 yards', category: 'RETAIL', imageUrl: null, section: { id: drawer.id, name: 'Everything' },
            suggestion: { id: 'CLOTH_FABRICS', label: 'Cloth and fabrics', from: 'NAME' },
        });
        expect(listed[odd.id].suggestion).toBeNull();
        expect(await db.businessProduct.count({ where: { businessProfileId: biz.id, subcategory: { not: null } } })).toBe(1);
    });

    test('accepting in one go saves only what is still unsorted, and says what it skipped', async () => {
        const biz = await shop();
        const a = await thing(biz, 'Sandals');
        const b = await thing(biz, 'Handbag', { subcategory: 'CLOTHES' });
        const res = await as(biz.owner, 'post', '/api/business-os/products/subcategories')
            .send({ items: [{ productId: a.id, subcategory: 'SHOES' }, { productId: b.id, subcategory: 'BAGS' }] });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, saved: [{ productId: a.id, subcategory: 'SHOES' }], skipped: [b.id] });
        expect((await db.businessProduct.findUnique({ where: { id: b.id } })).subcategory).toBe('CLOTHES');
        expect(await db.auditLog.count({ where: { action: 'PRODUCT_SUBCATEGORIES_SET', actorId: biz.owner.id } })).toBe(1);
    });

    test('one wrong line saves nothing, and names the product', async () => {
        const biz = await shop();
        const other = await shop();
        const mine = await thing(biz, 'Sandals');
        const theirs = await thing(other, 'Heels');
        const cases = [
            [{ productId: theirs.id, subcategory: 'SHOES' }, 404, 'PRODUCT_NOT_FOUND', theirs.id],
            [{ productId: mine.id, subcategory: 'SHOES' }, 400, 'PRODUCT_TWICE', mine.id],
        ];
        const extra = await thing(biz, 'Rice');
        cases.push(
            [{ productId: extra.id, subcategory: 'NOPE' }, 400, 'SUBCATEGORY_UNKNOWN', extra.id],
            [{ productId: extra.id, subcategory: 'RETAIL_ITEMS' }, 400, 'SUBCATEGORY_UNKNOWN', extra.id],
            [{ productId: extra.id, subcategory: 'GRILLS' }, 400, 'SUBCATEGORY_NOT_FOR_CATEGORY', extra.id],
        );
        for (const [line, status, code, productId] of cases) {
            const res = await as(biz.owner, 'post', '/api/business-os/products/subcategories').send({ items: [{ productId: mine.id, subcategory: 'SHOES' }, line] });
            expect([res.status, res.body.code, res.body.productId]).toEqual([status, code, productId]);
        }
        expect(await db.businessProduct.count({ where: { id: { in: [mine.id, theirs.id, extra.id] }, subcategory: { not: null } } })).toBe(0);
    });

    test('only the shop’s own people get in', async () => {
        const biz = await shop();
        const stranger = await db.user.create({ data: { username: `${MARK}${next()}`, email: `${next()}@t.test`, password: 'x' } });
        for (const [method, url] of [
            ['get', '/api/business-os/subcategories'], ['get', '/api/business-os/products/unsorted'],
            ['get', '/api/business-os/products/subcategories/suggest?name=rice'], ['post', '/api/business-os/products/subcategories'],
        ]) {
            expect([url, (await request(app)[method](url)).status]).toEqual([url, 401]);
            expect([url, (await as(stranger, method, url)).status]).toEqual([url, 403]);
        }
        const mine = await as(biz.owner, 'get', '/api/business-os/subcategories');
        expect(mine.body.businessCategory).toBe('RETAIL');
        expect(mine.body.categories.find((c) => c.category === 'RETAIL').subcategories).toHaveLength(18);
    });

    test('a product is saved with a subcategory, or answered with a suggestion', async () => {
        const biz = await shop();
        const add = (body) => as(biz.owner, 'post', '/api/business/products').send({ priceGhs: '25.00', ...body });
        const chosen = await add({ name: 'Leather sandals', subcategory: 'BAGS' });
        expect([chosen.status, chosen.body.product.subcategory, chosen.body.subcategorySuggestion]).toEqual([201, 'BAGS', null]);
        const without = await add({ name: 'Leather sandals 2' });
        expect(without.body.product.subcategory).toBeNull();
        expect(without.body.subcategorySuggestion).toEqual({ id: 'SHOES', label: 'Shoes', from: 'NAME' });
        const wrong = await add({ name: 'Leather sandals 3', subcategory: 'GRILLS' });
        expect([wrong.status, wrong.body.code]).toEqual([400, 'SUBCATEGORY_NOT_FOR_CATEGORY']);
        expect(await db.businessProduct.count({ where: { businessProfileId: biz.id } })).toBe(2);
    });

    test('an edit that does not mention it keeps it; null takes it off; another marketplace drops a misfit', async () => {
        const biz = await shop();
        const sandals = await thing(biz, 'Sandals', { subcategory: 'SHOES' });
        const edit = async (body) => {
            const res = await as(biz.owner, 'patch', `/api/business/products/${sandals.id}`).send(body);
            expect(res.status).toBe(200);
            return res.body.product.subcategory;
        };
        expect(await edit({ name: 'Brown sandals' })).toBe('SHOES');
        expect(await edit({ category: 'RETAIL' })).toBe('SHOES');
        expect(await edit({ category: 'FOOD_BEVERAGE' })).toBeNull();
        expect(await edit({ category: 'RETAIL', subcategory: 'BAGS' })).toBe('BAGS');
        expect(await edit({ subcategory: null })).toBeNull();
    });
});
