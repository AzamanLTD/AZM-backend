// =============================================================================
// The merchant's cedi price (2026-12-07): owner rule, cedis are authoritative.
//
//   - PUT  /api/business-os/products/:id/price-ghs and
//     POST /api/business-os/products/price-ghs/bulk: the product-edit right,
//     a confirmed BusinessPrice row by the person who typed it, an audit row,
//     PRICE_CHANGED on a stale expectedPriceGhs, all or nothing in bulk.
//   - POST/PATCH /api/business/products accept priceGhs; priceUsdc is optional
//     and stays NULL (never 0) on a cedi-only product.
//   - Option cedi prices (priceDeltaGhs) are kept as exact strings and checked
//     against the item's cedi price; a cedi-only product refuses USDC deltas.
//   - USDC charging paths refuse a product with no USDC price
//     (USDC_PRICE_UNAVAILABLE) instead of charging 0 or a guess.
//   - The installer makes priceUsdc nullable, guarded by the catalogue.
//
// The real middleware, routers, controllers and services run; Prisma is an
// in-memory stand-in whose $transaction restores its state on a throw.
// =============================================================================

// A new tab line's kitchen ticket has its own tests (kitchen-live.unit.test.js,
// kitchen-routing.pg.test.js); this suite's stub has no kitchen tables.
jest.mock('../services/businessOS/kitchenRoutingService', () => ({
    ...jest.requireActual('../services/businessOS/kitchenRoutingService'),
    ticketForTabLine: jest.fn(async () => 'kitchen-ticket-1'),
    announce: jest.fn(async () => []),
}));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 9101;
const MENU_EDITOR = 9102;   // staff with restaurant.menu.manage
const STOCK_EDITOR = 9103;  // staff with retail.manage
const VIEWER = 9104;        // staff with restaurant.menu.view only
const CUSTOMER = 9105;
const BIZ = 'biz-cedi';
const OTHER_BIZ = 'biz-other';

const baseProduct = (over = {}) => ({
    id: 'p1', businessProfileId: BIZ, name: 'Jollof', slug: 'jollof', description: null, category: 'FOOD_BEVERAGE',
    priceUsdc: null, imageUrls: [], media: null, variants: [], modifierGroups: [], tags: [],
    catalogSectionId: null, locationId: null, isActive: true, isAvailable: true, totalOrders: 0,
    ...over,
});

// where-clause matcher for the operators the price resolver uses.
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return v.some((w) => matches(row, w));
    if (v === null) return row[k] === null || row[k] === undefined;
    if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
    if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('in' in v) return v.in.includes(row[k]);
        if ('lte' in v) return row[k] instanceof Date && row[k].getTime() <= v.lte.getTime();
        if ('not' in v) return v.not === null ? row[k] !== null && row[k] !== undefined : row[k] !== v.not;
        return true;
    }
    return row[k] === v;
});

function stand({ products = [baseProduct(), baseProduct({ id: 'p2', name: 'Waakye', slug: 'waakye' }),
    baseProduct({ id: 'p9', businessProfileId: OTHER_BIZ, name: 'Elsewhere', slug: 'elsewhere' })] } = {}) {
    const state = {
        products: new Map(products.map((p) => [p.id, { ...p }])),
        prices: [],
        audits: [],
        seq: 0,
    };
    const businesses = {
        [BIZ]: { id: BIZ, userId: OWNER, bizId: 'BIZ-1', businessName: 'Cedi Kitchen', kybStatus: 'VERIFIED', isSuspended: false },
        [OTHER_BIZ]: { id: OTHER_BIZ, userId: 9999, bizId: 'BIZ-2', businessName: 'Other', kybStatus: 'VERIFIED', isSuspended: false },
    };
    const staff = {
        [MENU_EDITOR]: ['restaurant.menu.manage'],
        [STOCK_EDITOR]: ['retail.manage'],
        [VIEWER]: ['restaurant.menu.view'],
    };
    const pick = (row, select) => (select
        ? Object.fromEntries(Object.keys(select).filter((k) => select[k] && k in row).map((k) => [k, row[k]]))
        : row);
    const findBusiness = async ({ where = {}, select } = {}) => {
        const b = Object.values(businesses).find((x) => Object.entries(where).every(([k, v]) => x[k] === v));
        return b ? pick({ ...b }, select) : null;
    };
    const table = (overrides = {}) => new Proxy(overrides, {
        get: (target, method) => {
            if (method in target) return target[method];
            if (typeof method !== 'string') return undefined;
            return async () => (method === 'findMany' ? [] : method === 'count' ? 0 : null);
        },
    });
    const tables = {
        user: table({
            findUnique: async ({ where } = {}) => ([OWNER, MENU_EDITOR, STOCK_EDITOR, VIEWER, CUSTOMER].includes(where.id)
                ? { id: where.id, role: 'USER', username: `u${where.id}`, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2025-01-01') }
                : null),
        }),
        businessProfile: table({ findUnique: findBusiness, findFirst: findBusiness }),
        businessEmployee: table({
            findFirst: async ({ where } = {}) => (staff[where.userId] ? { businessProfileId: BIZ, businessProfile: { id: BIZ } } : null),
            findUnique: async ({ where } = {}) => {
                const k = where.businessProfileId_userId;
                return k && k.businessProfileId === BIZ && staff[k.userId]
                    ? { permissions: staff[k.userId], status: 'ACTIVE', role: 'STAFF' }
                    : null;
            },
        }),
        businessProduct: table({
            findUnique: async ({ where, select, include } = {}) => {
                if (where.slug) return [...state.products.values()].find((p) => p.slug === where.slug) || null;
                const row = state.products.get(where.id);
                if (!row) return null;
                const out = pick({ ...row }, select);
                if (include && include.businessProfile) out.businessProfile = { businessName: businesses[row.businessProfileId].businessName };
                return out;
            },
            findMany: async ({ where } = {}) => [...state.products.values()].filter((p) => matches(p, where)).map((p) => ({ ...p })),
            create: async ({ data }) => {
                const row = { id: `new-${++state.seq}`, isActive: true, totalOrders: 0, ...data };
                state.products.set(row.id, row);
                return { ...row };
            },
            update: async ({ where, data }) => {
                const next = { ...state.products.get(where.id), ...data };
                state.products.set(where.id, next);
                return { ...next };
            },
        }),
        businessPrice: table({
            findFirst: async ({ where } = {}) => state.prices.filter((r) => matches(r, where))
                .sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0] || null,
            findMany: async ({ where } = {}) => state.prices.filter((r) => matches(r, where)).map((r) => ({ ...r })),
            create: async ({ data }) => {
                const clash = state.prices.some((r) => r.status === 'ACTIVE' && r.effectiveTo === null
                    && r.businessProductId === data.businessProductId && r.currency === data.currency && r.scope === data.scope);
                if (clash) throw Object.assign(new Error('unique'), { code: 'P2002' });
                const row = { id: `price-${++state.seq}`, ...data };
                state.prices.push(row);
                return { ...row };
            },
            update: async ({ where, data }) => {
                const row = state.prices.find((r) => r.id === where.id);
                Object.assign(row, data);
                return { ...row };
            },
        }),
        auditLog: table({ create: async ({ data }) => { state.audits.push(data); return data; } }),
    };
    const snapshot = () => ({
        products: new Map([...state.products].map(([k, v]) => [k, { ...v }])),
        prices: state.prices.map((r) => ({ ...r })),
    });
    const prisma = new Proxy(tables, {
        get: (target, key) => {
            if (key in target) return target[key];
            if (key === '$transaction') {
                return async (fn) => {
                    const before = snapshot();
                    try { return await fn(prisma); } catch (err) {
                        state.products = before.products;
                        state.prices = before.prices;
                        throw err;
                    }
                };
            }
            if (typeof key !== 'string' || key === 'then' || key.startsWith('$')) return undefined;
            target[key] = table();
            return target[key];
        },
    });
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/business-os', require('../routes/businessOSProductPriceRoutes'));
    app.use('/api/business', require('../routes/businessRoutes'));
    return { app, state, prisma };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const activePrices = (state, productId) => state.prices.filter((r) => r.businessProductId === productId && r.status === 'ACTIVE');
const setPrice = (app, as, productId, body) => request(app).put(`/api/business-os/products/${productId}/price-ghs`)
    .set('Authorization', token(as)).send(body);

describe('PUT /api/business-os/products/:id/price-ghs', () => {
    test('the owner sets a cedi price: one confirmed row by the owner, audited, and served on product reads', async () => {
        const { app, state, prisma } = stand();
        const res = await setPrice(app, OWNER, 'p1', { priceGhs: '25.50' });
        expect(res.status).toBe(200);
        expect(res.body.price).toMatchObject({ productId: 'p1', priceGhs: '25.50', previousPriceGhs: null });
        const rows = activePrices(state, 'p1');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ amountExact: '25.50', currency: 'GHS', scope: 'DEFAULT', locationId: null, confirmedByType: 'BUSINESS', confirmedById: String(OWNER) });
        expect(rows[0].confirmedAt).toBeInstanceOf(Date);
        expect(state.audits).toEqual([expect.objectContaining({
            action: 'PRODUCT_PRICE_GHS_SET', targetId: 'p1',
            metadata: expect.objectContaining({ priceGhs: '25.50', previousPriceGhs: null, businessProfileId: BIZ }),
        })]);
        const list = await require('../services/businessProductService').listProducts(prisma, { businessProfileId: BIZ });
        expect(list.products.find((p) => p.id === 'p1').priceGhs).toBe('25.50');
        expect(state.products.get('p1').priceUsdc).toBeNull();
    });

    test('a second price archives the first, and names it as the previous price', async () => {
        const { app, state } = stand();
        await setPrice(app, OWNER, 'p1', { priceGhs: '25.50' });
        const res = await setPrice(app, OWNER, 'p1', { priceGhs: 30 });
        expect(res.status).toBe(200);
        expect(res.body.price).toMatchObject({ priceGhs: '30.00', previousPriceGhs: '25.50' });
        expect(activePrices(state, 'p1').map((r) => r.amountExact)).toEqual(['30.00']);
        expect(state.prices.filter((r) => r.status === 'ARCHIVED')).toHaveLength(1);
    });

    test('the product-edit right decides: menu and stock editors may, a viewer and a customer may not', async () => {
        const { app, state } = stand();
        expect((await setPrice(app, MENU_EDITOR, 'p1', { priceGhs: '10' })).status).toBe(200);
        expect((await setPrice(app, STOCK_EDITOR, 'p2', { priceGhs: '11' })).status).toBe(200);
        expect((await setPrice(app, VIEWER, 'p1', { priceGhs: '12' })).status).toBe(403);
        expect((await setPrice(app, CUSTOMER, 'p1', { priceGhs: '12' })).status).toBe(403);
        expect((await request(app).put('/api/business-os/products/p1/price-ghs').send({ priceGhs: '12' })).status).toBe(401);
        expect(activePrices(state, 'p1')[0]).toMatchObject({ amountExact: '10.00', confirmedById: String(MENU_EDITOR) });
    });

    test('another business\'s product is not found, and nothing is written', async () => {
        const { app, state } = stand();
        const res = await setPrice(app, OWNER, 'p9', { priceGhs: '10' });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('PRODUCT_NOT_FOUND');
        expect(state.prices).toHaveLength(0);
        expect(state.audits).toHaveLength(0);
    });

    test.each([
        ['0', 'GHS_BASE_NOT_POSITIVE'],
        ['-1', 'GHS_NEGATIVE'],
        ['1.234', 'GHS_SUB_PESAWEA'],
        ['abc', 'GHS_SUB_PESAWEA'],
        [' 5', 'GHS_MALFORMED'],
        [0.1 + 0.2, 'GHS_SUB_PESAWEA'],
        [null, 'GHS_NOT_A_STRING'],
    ])('a bad amount %p is refused with %s, nothing written', async (priceGhs, code) => {
        const { app, state } = stand();
        const res = await setPrice(app, OWNER, 'p1', { priceGhs });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe(code);
        expect(res.body.message).toMatch(/cedi amount/);
        expect(state.prices).toHaveLength(0);
    });

    test('a JSON number exact to the pesewa is accepted as that amount', async () => {
        const { app } = stand();
        const res = await setPrice(app, OWNER, 'p1', { priceGhs: 12.5 });
        expect(res.status).toBe(200);
        expect(res.body.price.priceGhs).toBe('12.50');
    });

    test('a stale expectedPriceGhs is PRICE_CHANGED (409), and the current price stays', async () => {
        const { app, state } = stand();
        await setPrice(app, OWNER, 'p1', { priceGhs: '20' });
        const stale = await setPrice(app, OWNER, 'p1', { priceGhs: '22', expectedPriceGhs: null });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('PRICE_CHANGED');
        expect(activePrices(state, 'p1').map((r) => r.amountExact)).toEqual(['20.00']);
        const fresh = await setPrice(app, OWNER, 'p1', { priceGhs: '22', expectedPriceGhs: '20.00' });
        expect(fresh.status).toBe(200);
    });

    test('a new price that the stored option discounts would take to zero is refused', async () => {
        const { app, state } = stand({ products: [baseProduct({
            modifierGroups: [{ name: 'Deal', maxSelection: 1, options: [{ name: 'Half off', priceDelta: 0, priceDeltaGhs: '-8.00' }] }],
        })] });
        const res = await setPrice(app, OWNER, 'p1', { priceGhs: '8' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('GHS_FINAL_PRICE_NOT_POSITIVE');
        expect(state.prices).toHaveLength(0);
        expect((await setPrice(app, OWNER, 'p1', { priceGhs: '8.01' })).status).toBe(200);
    });
});

describe('POST /api/business-os/products/price-ghs/bulk', () => {
    const bulk = (app, as, items) => request(app).post('/api/business-os/products/price-ghs/bulk')
        .set('Authorization', token(as)).send({ items });

    test('every price is written, with one audit row naming each change', async () => {
        const { app, state } = stand();
        const res = await bulk(app, OWNER, [{ productId: 'p1', priceGhs: '10.50' }, { productId: 'p2', priceGhs: '7' }]);
        expect(res.status).toBe(200);
        expect(res.body.changed).toBe(2);
        expect(activePrices(state, 'p1')[0].amountExact).toBe('10.50');
        expect(activePrices(state, 'p2')[0].amountExact).toBe('7.00');
        expect(state.audits).toHaveLength(1);
        expect(state.audits[0]).toMatchObject({ action: 'PRODUCT_PRICES_GHS_BULK_SET' });
        expect(state.audits[0].metadata.changes).toHaveLength(2);
    });

    test('all or nothing: one refused item leaves every price as it was, and is named', async () => {
        const { app, state } = stand();
        await bulk(app, OWNER, [{ productId: 'p1', priceGhs: '10' }]);
        const res = await bulk(app, OWNER, [{ productId: 'p1', priceGhs: '11' }, { productId: 'p2', priceGhs: '0' }]);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'GHS_BASE_NOT_POSITIVE', productId: 'p2' });
        expect(activePrices(state, 'p1').map((r) => r.amountExact)).toEqual(['10.00']);
        expect(activePrices(state, 'p2')).toHaveLength(0);
        const foreign = await bulk(app, OWNER, [{ productId: 'p1', priceGhs: '12' }, { productId: 'p9', priceGhs: '5' }]);
        expect(foreign.status).toBe(404);
        expect(foreign.body.productId).toBe('p9');
        expect(activePrices(state, 'p1').map((r) => r.amountExact)).toEqual(['10.00']);
    });

    test('an empty, duplicated or oversized list is refused before anything is read', async () => {
        const { app } = stand();
        expect((await bulk(app, OWNER, [])).body.code).toBe('BULK_PRICE_ITEMS_REQUIRED');
        expect((await bulk(app, OWNER, [{ productId: 'p1', priceGhs: '1' }, { productId: 'p1', priceGhs: '2' }])).body.code).toBe('BULK_PRICE_DUPLICATE');
        const many = Array.from({ length: 201 }, (_, i) => ({ productId: `x${i}`, priceGhs: '1' }));
        expect((await bulk(app, OWNER, many)).body.code).toBe('BULK_PRICE_TOO_MANY');
        expect((await bulk(app, VIEWER, [{ productId: 'p1', priceGhs: '1' }])).status).toBe(403);
    });
});

describe('product create and edit in cedis', () => {
    const create = (app, body) => request(app).post('/api/business/products').set('Authorization', token(OWNER)).send(body);
    const edit = (app, id, body) => request(app).patch(`/api/business/products/${id}`).set('Authorization', token(OWNER)).send(body);

    test('a product with only priceGhs: priceUsdc stays NULL, the cedi price is confirmed in the same write', async () => {
        const { app, state } = stand({ products: [] });
        const res = await create(app, { name: 'Banku', priceGhs: '18' });
        expect(res.status).toBe(201);
        expect(res.body.product).toMatchObject({ name: 'Banku', priceGhs: '18.00', priceUsdc: null });
        const row = activePrices(state, res.body.product.id)[0];
        expect(row).toMatchObject({ amountExact: '18.00', confirmedByType: 'BUSINESS', confirmedById: String(OWNER) });
        expect(state.audits[0]).toMatchObject({ action: 'PRODUCT_PRICE_GHS_SET' });
    });

    test('no price at all is PRICE_REQUIRED; a bad cedi price writes no product', async () => {
        const { app, state } = stand({ products: [] });
        expect((await create(app, { name: 'Banku' })).body.code).toBe('PRICE_REQUIRED');
        const bad = await create(app, { name: 'Banku', priceGhs: '0' });
        expect(bad.status).toBe(400);
        expect(state.products.size).toBe(0);
    });

    test('option cedi prices are kept as exact strings; a cedi-only product refuses USDC option prices', async () => {
        const { app, state } = stand({ products: [] });
        const ok = await create(app, {
            name: 'Kenkey', priceGhs: '10',
            variants: [{ name: 'Large', priceDeltaGhs: '5' }, { name: 'Small', priceDeltaGhs: -2 }],
            modifierGroups: [{ name: 'Extras', maxSelection: 2, options: [{ name: 'Fish', priceDeltaGhs: '4.5' }] }],
        });
        expect(ok.status).toBe(201);
        const stored = state.products.get(ok.body.product.id);
        expect(stored.variants).toEqual([{ name: 'Large', priceDelta: 0, priceDeltaGhs: '5.00' }, { name: 'Small', priceDelta: 0, priceDeltaGhs: '-2.00' }]);
        expect(stored.modifierGroups[0].options[0]).toEqual({ name: 'Fish', priceDelta: 0, priceDeltaGhs: '4.50' });

        const usdcDelta = await create(app, { name: 'Fufu', priceGhs: '10', variants: [{ name: 'Large', priceDelta: 2 }] });
        expect(usdcDelta.body.code).toBe('USDC_OPTION_PRICE_WITHOUT_BASE');
        const tooDeep = await create(app, { name: 'Fufu', priceGhs: '10', variants: [{ name: 'Tiny', priceDeltaGhs: '-10' }] });
        expect(tooDeep.body.code).toBe('GHS_FINAL_PRICE_NOT_POSITIVE');
        expect(state.products.size).toBe(1);
    });

    test('editing with priceGhs sets the cedi price and leaves a legacy USDC price untouched', async () => {
        const { app, state } = stand({ products: [baseProduct({ priceUsdc: '2.50000000' })] });
        const res = await edit(app, 'p1', { name: 'Jollof rice', priceGhs: '32.00' });
        expect(res.status).toBe(200);
        expect(res.body.product).toMatchObject({ name: 'Jollof rice', priceGhs: '32.00' });
        expect(state.products.get('p1').priceUsdc).toBe('2.50000000');
        expect(activePrices(state, 'p1')[0].amountExact).toBe('32.00');
        expect((await edit(app, 'p1', { priceGhs: null })).body.code).toBe('GHS_PRICE_REQUIRED');
    });

    test('option cedi prices need the item\'s cedi price first', async () => {
        const { app } = stand();
        const res = await edit(app, 'p1', { variants: [{ name: 'Large', priceDeltaGhs: '3' }] });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('GHS_PRICE_REQUIRED');
        const both = await edit(app, 'p1', { priceGhs: '20', variants: [{ name: 'Large', priceDeltaGhs: '3' }] });
        expect(both.status).toBe(200);
    });
});

describe('USDC charging paths refuse a product with no USDC price', () => {
    const dineIn = require('../services/dineInTabMutationService');
    const tabPrisma = (tab, product, prices = []) => {
        const created = [];
        const tx = {
            $queryRawUnsafe: async () => [tab],
            // The sold-out / serving-window check (menuAvailabilityService) sees the
            // product as orderable, so these tests exercise only the currency rules.
            businessProduct: {
                findFirst: async () => ({ ...product }),
                findMany: async () => [{ id: product.id, isAvailable: true, catalogSection: null }],
            },
            businessPrice: { findMany: async () => prices },
            dineInTabItem: { create: async ({ data }) => { created.push(data); return data; } },
        };
        return { prisma: { $transaction: async (fn) => fn(tx) }, created };
    };
    const tab = (currency) => ({ id: 't1', businessProfileId: BIZ, locationId: null, customerId: 77, status: 'OPEN', currency });
    const cediOnly = { id: 'p1', name: 'Jollof', priceUsdc: null, variants: [], modifierGroups: [] };
    const confirmed = [{ businessProductId: 'p1', amountExact: '25.00', confirmedByType: 'BUSINESS', confirmedAt: new Date(), effectiveFrom: new Date(Date.now() - 1000) }];

    test('a USDC tab refuses a cedi-only product with USDC_PRICE_UNAVAILABLE, and writes nothing', async () => {
        const { prisma, created } = tabPrisma(tab('USDC'), cediOnly);
        await expect(dineIn.addCustomerItem(prisma, { tabId: 't1', customerId: 77, productId: 'p1', quantity: 1 }))
            .rejects.toMatchObject({ code: 'USDC_PRICE_UNAVAILABLE' });
        await expect(dineIn.addItem(prisma, { tabId: 't1', productId: 'p1', quantity: 1 }))
            .rejects.toMatchObject({ code: 'USDC_PRICE_UNAVAILABLE' });
        expect(created).toHaveLength(0);
    });

    test('a cedi tab serves the cedi-only product at its confirmed cedi price', async () => {
        const { prisma, created } = tabPrisma(tab('GHS'), cediOnly, confirmed);
        await dineIn.addCustomerItem(prisma, { tabId: 't1', customerId: 77, productId: 'p1', quantity: 2 });
        expect(created).toHaveLength(1);
        expect(created[0]).toMatchObject({ unitPriceGhs: '25.00', lineTotalGhs: '50.00' });
    });

    test('a cedi tab sells an option at its own cedi price, and refuses one that has none', async () => {
        const product = { ...cediOnly, variants: [{ name: 'Large', priceDelta: 0, priceDeltaGhs: '5.00' }, { name: 'Small', priceDelta: 0 }, { name: 'Tray', priceDelta: 3 }] };
        const { prisma } = tabPrisma(tab('GHS'), product, confirmed);
        await expect(dineIn.addCustomerItem(prisma, { tabId: 't1', customerId: 77, productId: 'p1', quantity: 1, selection: { Size: 'Tray' } }))
            .rejects.toMatchObject({ code: 'GHS_OPTION_PRICE_UNAVAILABLE' });
        // It used to be refused at a table while a pickup of the same dish sold it.
        const { prisma: p1, created: sold } = tabPrisma(tab('GHS'), product, confirmed);
        await dineIn.addCustomerItem(p1, { tabId: 't1', customerId: 77, productId: 'p1', quantity: 1, selection: { Size: 'Large' } });
        expect(sold).toHaveLength(1);
        expect(String(sold[0].unitPriceGhs)).toMatch(/^30(\.00)?$/);
        const { prisma: p2, created } = tabPrisma(tab('GHS'), product, confirmed);
        await dineIn.addCustomerItem(p2, { tabId: 't1', customerId: 77, productId: 'p1', quantity: 1, selection: { Size: 'Small' } });
        expect(created).toHaveLength(1);
    });

    test('a USDC escrow ticket for a cedi-only product is refused, and no ticket is written', async () => {
        const { createTicket } = require('../controllers/ticketController');
        const created = [];
        const prisma = {
            businessProfile: { findUnique: async () => ({ id: BIZ, userId: OWNER, businessName: 'Cedi Kitchen' }) },
            businessProduct: { findUnique: async () => ({ id: 'p1', businessProfileId: BIZ, isActive: true, priceUsdc: null }) },
            ticket: { create: async ({ data }) => { created.push(data); return { id: 't1', ...data }; } },
            smartEscrow: { create: async ({ data }) => { created.push(data); return { id: 'e1', ...data }; } },
        };
        const req = {
            app: { get: (k) => (k === 'prisma' ? prisma : null) },
            user: { id: CUSTOMER, username: 'buyer' },
            body: { businessProfileId: BIZ, productId: 'p1', name: 'Jollof', type: 'ESCROW', targetAmount: 1, targetCurrency: 'USDC' },
        };
        const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await createTicket(req, res);
        expect(res.statusCode).toBe(422);
        expect(res.body.code).toBe('USDC_PRICE_UNAVAILABLE');
        expect(created).toHaveLength(0);
    });

    test('the storefront checkouts check priceUsdc before charging it', () => {
        const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        const store = read('routes/storefrontRoutes.js');
        expect(store.match(/code: 'USDC_PRICE_UNAVAILABLE'/g)).toHaveLength(2);
        expect(store.indexOf("code: 'USDC_PRICE_UNAVAILABLE'", store.indexOf("router.post('/:businessProfileId/order'")))
            .toBeLessThan(store.indexOf('amountUsdc: line.lineTotal'));
        const integrity = read('routes/storefrontCheckoutIntegrityRoutes.js');
        expect(integrity.indexOf("code: 'USDC_PRICE_UNAVAILABLE'")).toBeGreaterThan(-1);
        expect(integrity.indexOf("code: 'USDC_PRICE_UNAVAILABLE'")).toBeLessThan(integrity.indexOf('validateConfiguredProduct(product, item.variants)'));
    });
});

describe('priceUsdc becomes nullable through the boot-time installer', () => {
    test('the discovery overlay drops NOT NULL only when the catalogue says it is still there', async () => {
        const sql = [];
        const catalogue = { createMany: async ({ data }) => ({ count: data.length }), findMany: async () => [] };
        const prisma = {
            $executeRawUnsafe: async (s) => { sql.push(s); return 0; },
            businessStorefrontTheme: catalogue,
            businessStorefrontWidgetCatalog: catalogue,
            businessStorefrontLayoutTemplate: catalogue,
            $queryRawUnsafe: async () => [{ name: 'x', valid: true }],
            catalogSectionTaxonomy: { upsert: async () => ({}) },
            catalogSection: { findMany: async () => [], update: async () => ({}) },
        };
        const { installMarketplaceDiscoveryOverlay } = require('../infra/install-marketplace-discovery-overlay');
        await installMarketplaceDiscoveryOverlay(prisma);
        const stmt = sql.find((s) => s.includes('DROP NOT NULL'));
        expect(stmt).toMatch(/ALTER TABLE "BusinessProduct" ALTER COLUMN "priceUsdc" DROP NOT NULL/);
        expect(stmt).toMatch(/is_nullable = 'NO'/);
        const migration = fs.readFileSync(path.join(__dirname, '..', 'prisma/migrations/20261207140000_business_product_price_usdc_optional/migration.sql'), 'utf8');
        expect(migration).toMatch(/ALTER TABLE "BusinessProduct" ALTER COLUMN "priceUsdc" DROP NOT NULL;/);
        const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma/schema.prisma'), 'utf8');
        expect(schema).toMatch(/priceUsdc\s+Decimal\?\s+@db\.Decimal\(20, 8\)/);
    });
});
