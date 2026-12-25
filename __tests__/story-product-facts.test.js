// =============================================================================
// What a product on a story is shown with (pictures, how many are left, a real
// earlier price, whose shop it is), and saving a product to look at again.
//
// The real services run over an in-memory store that knows the columns and keys
// of schema.prisma. Sign-in and storage are stand-ins.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
}));

const express = require('express');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { withOffers } = require('../services/marketplace/storyItems');
const { storyAction } = require('../services/marketplace/storyActionService');

const OWNER = 1;
const FAN = 2;
const OTHER = 3;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const FAR = new Date('2099-01-01T00:00:00.000Z');

let db;
let app;

/** One stretch of a price: from and until in days before now; until null is the present one. */
const price = (amountExact, from, until = null, over = {}) => ({
    id: `p${Math.random()}`, businessProductId: 'mug', currency: 'GHS', amountExact, scope: 'DEFAULT', locationId: null,
    status: until === null ? 'ACTIVE' : 'ARCHIVED', confirmedByType: 'BUSINESS', confirmedById: '1', confirmedAt: ago(from),
    effectiveFrom: ago(from), effectiveTo: until === null ? null : ago(until), ...over,
});

beforeEach(() => {
    db = createStore({
        user: [OWNER, FAN, OTHER].map((id) => ({ id, username: `user${id}` })),
        businessProfile: [{
            id: 'shop', userId: OWNER, bizId: 'BIZ-1', businessName: 'Corner shop', logoUrl: 'https://cdn.example/logo.png', brandAccentColor: '#14513F',
            category: 'RETAIL', offeredCategories: [], businessMeta: null, isSuspended: false, isPausedByOwner: false,
        }],
        businessProduct: [{
            id: 'mug', businessProfileId: 'shop', name: 'Mug', isActive: true, isAvailable: true, stockQty: null, outOfStockDisplay: 'SHOW_SOLD_OUT',
            imageUrls: Array.from({ length: 10 }, (_, i) => `https://cdn.example/${i}.jpg`),
        }],
        businessPrice: [price('45.50', 60)],
        story: [{ id: 10, userId: OWNER, businessProfileId: 'shop', mediaUrl: 'https://cdn.example/0.jpg', caption: null, expiresAt: FAR, createdAt: ago(0), boostAzmSpent: 0 }],
        storyOffer: [{ id: 'o', storyId: 10, position: 0, productId: 'mug', roomId: null, tripId: null }],
    });
    db.businessLocation.findMany = async () => [];
    app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.use('/api/bookmarks', require('../routes/bookmarkRoutes'));
});

const story = async () => (await withOffers(db, [{ id: 10, businessProfileId: 'shop' }]))[0];
const item = async () => (await story()).offers[0];
const prices = (...rows) => { db.tables.businessPrice.splice(0, Infinity, ...rows); };

describe('what the product is shown with', () => {
    test('its own pictures in order, eight at most, and whose shop it is', async () => {
        const { offers, shop } = await story();
        expect(offers[0].pictures).toHaveLength(8);
        expect(offers[0].pictures[0]).toBe(offers[0].imageUrl);
        expect(shop).toEqual({ id: 'shop', bizId: 'BIZ-1', name: 'Corner shop', logoUrl: 'https://cdn.example/logo.png', accentColor: '#14513F', vertical: 'RETAIL' });
        db.tables.businessProfile[0].brandAccentColor = null;
        expect((await story()).shop.accentColor).toBeNull();
    });

    test.each([[null, null], [40, null], [6, null], [5, 5], [1, 1], [0, null]])('%p in stock says %p left', async (stockQty, left) => {
        db.tables.businessProduct[0].stockQty = stockQty;
        expect((await item()).stockLeft).toBe(left);
    });

    test.each([
        ['nothing written', null, null],
        ['only spaces', ' \n ', null],
        ['a short line', 'Thrown and glazed by hand', 'Thrown and glazed by hand'],
        ['the first line of several', '\nThrown   by hand\r\nHolds 300 ml', 'Thrown by hand'],
        ['a long line, cut at a word', 'word '.repeat(40), `${'word '.repeat(17).trim()}…`],
        ['a picture sign across the cut, dropped whole', `${'x'.repeat(88)}😀 and more`, `${'x'.repeat(88)}…`],
        ['a long line without a space', 'x'.repeat(200), `${'x'.repeat(89)}…`],
    ])('one short line about it: %s', async (_what, description, about) => {
        db.tables.businessProduct[0].description = description;
        expect((await item()).about).toBe(about);
    });

    test('a story that sells nothing names no shop', async () => {
        db.tables.storyOffer.length = 0;
        expect(await story()).toMatchObject({ offers: [], shop: null });
    });
});

describe('an earlier price is shown only when it was real', () => {
    test.each([
        ['a cut from a price that stood for weeks', [price('60', 40, 2), price('45.50', 2)], '60.00'],
        ['no earlier price', [price('45.50', 60)], null],
        ['a price that went up', [price('40', 40, 2), price('45.50', 2)], null],
        ['a cut made more than thirty days ago', [price('60', 90, 40), price('45.50', 40)], null],
        ['a price raised for a day just to be cut', [price('45.50', 40, 3), price('90', 3, 2), price('45.50', 2)], null],
        ['the lowest of the last thirty days, not the highest', [price('80', 40, 20), price('60', 20, 2), price('45.50', 2)], '60.00'],
        ['an earlier price that stood for under a week', [price('60', 5, 2), price('45.50', 2)], null],
        ['an earlier price nobody confirmed', [price('60', 40, 2, { confirmedAt: null }), price('45.50', 2)], null],
    ])('%s', async (_what, rows, was) => {
        prices(...rows);
        expect(await item()).toMatchObject({ priceGhs: '45.50', wasGhs: was });
    });

    test('a failed read of the past leaves the product on sale', async () => {
        const { findMany } = db.businessPrice;
        prices(price('60', 40, 2), price('45.50', 2));
        db.businessPrice.findMany = async (args) => { if (args.where.status === 'ARCHIVED') throw new Error('lost'); return findMany(args); };
        expect(await item()).toMatchObject({ priceGhs: '45.50', wasGhs: null, state: 'READY' });
    });
});

describe('saving a product', () => {
    const as = (user, method, path, body) => request(app)[method](`/api/bookmarks${path}`).set('x-user', String(user)).send(body);
    const save = (user, productId) => as(user, 'post', '/products', { productId });
    const mine = async (user) => (await as(user, 'get', '/products')).body.products;
    const savedInStory = async (viewerId) => (await storyAction(db, { storyId: 10, viewerId })).items[0].saved;

    test('it is private, can be repeated, and is known on the story', async () => {
        expect(await savedInStory(FAN)).toBe(false);
        for (let i = 0; i < 2; i += 1) expect((await save(FAN, 'mug')).body).toEqual({ success: true, saved: true });
        expect(db.tables.savedProduct).toHaveLength(1);
        expect([await savedInStory(FAN), await savedInStory(OTHER)]).toEqual([true, false]);
        expect(await mine(OTHER)).toEqual([]);
        expect(await mine(FAN)).toEqual([expect.objectContaining({ item: expect.objectContaining({ id: 'mug', priceGhs: '45.50', state: 'READY' }), shop: expect.objectContaining({ name: 'Corner shop' }) })]);
        expect((await as(OTHER, 'delete', '/products/mug')).status).toBe(200);
        expect(db.tables.savedProduct).toHaveLength(1);
        for (let i = 0; i < 2; i += 1) expect((await as(FAN, 'delete', '/products/mug')).body).toEqual({ success: true, saved: false });
        expect(await savedInStory(FAN)).toBe(false);
    });

    test('one taken off sale stays in the list as gone', async () => {
        await save(FAN, 'mug');
        db.tables.businessProduct[0].isActive = false;
        expect(await mine(FAN)).toEqual([expect.objectContaining({ shop: null, item: { kind: 'PRODUCT', id: 'mug', name: 'Mug', state: 'GONE' } })]);
    });

    test.each([['ghost', 404], [undefined, 400], [{ not: null }, 400], ['a b', 400]])('%p cannot be saved', async (productId, status) => {
        expect((await save(FAN, productId)).status).toBe(status);
        expect(db.tables.savedProduct).toHaveLength(0);
    });

    test('a product of a suspended shop cannot be saved', async () => {
        db.tables.businessProfile[0].isSuspended = true;
        expect((await save(FAN, 'mug')).status).toBe(404);
    });

    test('a failed lookup is unknown, never "not saved", and the story still answers', async () => {
        db.savedProduct.findMany = async () => { throw new Error('lost'); };
        expect(await savedInStory(FAN)).toBeNull();
    });

    test('a bad page is refused and a fault says nothing of the database', async () => {
        expect((await as(FAN, 'get', '/products?before=soon')).status).toBe(400);
        db.savedProduct.findMany = async () => { throw new Error('secret host'); };
        const res = await as(FAN, 'get', '/products');
        expect([res.status, res.body]).toEqual([500, { success: false, message: 'That did not work. Try again.' }]);
    });
});
