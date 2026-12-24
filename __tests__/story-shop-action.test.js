// =============================================================================
// What someone can do from a shop's story (GET /api/stories/:id/action).
//
// The real route and services run over an in-memory store that knows the columns
// of schema.prisma. A button is offered only when the job can be finished: each
// vertical is asked in the state where it can, and in each state where it cannot.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
}));

const express = require('express');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const StoryService = require('../services/storyService');
const { linkedItem, storyAction } = require('../services/marketplace/storyActionService');

const ME = 1;
const OWNER = 4;
const PAST = new Date(Date.now() - 60_000);
const LATER = new Date(Date.now() + 3_600_000);
// A Thursday at ten in the morning in Ghana; the story and trip are later still.
const TEN = new Date('2026-12-24T10:00:00.000Z');
const FAR = new Date('2099-01-01T00:00:00.000Z');

let db;
let branches;

const setUp = (category, over = {}) => {
    branches = [{ operatingHours: { thu: '08:00-22:00', wed: '08:00-22:00' }, hoursExceptions: [] }];
    db = createStore({
        businessProfile: [{
            id: 'biz', userId: OWNER, bizId: 'BIZ-1', businessName: 'Auntie Muni', logoUrl: null, category, offeredCategories: [],
            businessMeta: null, isSuspended: false, isPausedByOwner: false, ...over,
        }, { id: 'other', userId: 9, bizId: 'BIZ-2', businessName: 'Other', category, offeredCategories: [], businessMeta: null, isSuspended: false, isPausedByOwner: false }],
        story: [{ id: 10, userId: OWNER, businessProfileId: 'biz', mediaUrl: 'https://cdn.example/a.jpg', caption: 'Fresh today', expiresAt: FAR, createdAt: PAST, boostAzmSpent: 0 }],
        businessLocation: [{ id: 'loc', businessProfileId: 'biz', isActive: true }],
        businessProduct: [
            { id: 'jollof', businessProfileId: 'biz', name: 'Jollof', isActive: true, isAvailable: true, stockQty: null, outOfStockDisplay: 'SHOW_SOLD_OUT', imageUrls: ['https://cdn.example/j.jpg'] },
            { id: 'theirs', businessProfileId: 'other', name: 'Theirs', isActive: true, isAvailable: true, stockQty: null, outOfStockDisplay: 'SHOW_SOLD_OUT', imageUrls: [] },
        ],
        businessPrice: [{
            id: 'p', businessProductId: 'jollof', currency: 'GHS', amountExact: '45.50', scope: 'DEFAULT', locationId: null, status: 'ACTIVE',
            confirmedByType: 'BUSINESS', confirmedById: '4', confirmedAt: PAST, effectiveFrom: PAST, effectiveTo: null,
        }],
        hotelRoom: [{ id: 'deluxe', businessProfileId: 'biz', roomType: 'DELUXE', status: 'AVAILABLE', imageUrls: [], basePriceGhs: '600', basePriceUsdc: 40 }],
        transitTrip: [{ id: 'trip', businessProfileId: 'biz', status: 'SCHEDULED', origin: 'Accra', destination: 'Kumasi', departureAt: FAR, availableSeats: 3, fareGhs: '120', fareUsdc: 9, metadata: null }],
    });
    // Relations the store cannot follow.
    db.businessLocation.findMany = async () => branches;
    const { findFirst } = db.transitTrip;
    db.transitTrip.findFirst = async ({ include, ...args }) => {
        const trip = await findFirst(args);
        return trip && include ? { ...trip, vehicle: { seatMap: null } } : trip;
    };
};
const caption = (text) => { db.tables.story[0].caption = text; };
const act = (viewerId = ME, now = TEN) => storyAction(db, { storyId: 10, viewerId, now });

describe('one per vertical, when the job can be finished', () => {
    test.each([
        ['Eat', 'FOOD_BEVERAGE', 'https://azaman.tech/business/BIZ-1?product=jollof', { kind: 'PRODUCT', id: 'jollof', name: 'Jollof', priceGhs: '45.50', imageUrl: 'https://cdn.example/j.jpg' }],
        ['Shop', 'RETAIL', 'https://azaman.tech/business/BIZ-1?product=jollof', { kind: 'PRODUCT', id: 'jollof', priceGhs: '45.50' }],
        ['Stay', 'HOSPITALITY', 'https://azaman.tech/business/BIZ-1?room=deluxe', { kind: 'ROOM', id: 'deluxe', name: 'DELUXE', priceGhs: '600.00' }],
        ['Ride', 'LOGISTICS', 'https://azaman.tech/ride/trip', { kind: 'TRIP', id: 'trip', name: 'Accra to Kumasi', priceGhs: '120.00' }],
    ])('%s opens the exact item with the merchant\'s cedi price', async (_name, category, link, item) => {
        setUp(category);
        caption(`Look at this\n${link}`);
        const action = await act();
        expect(action).toMatchObject({ state: 'READY', item, business: { id: 'biz', bizId: 'BIZ-1', name: 'Auntie Muni', vertical: category } });
        expect(JSON.stringify(action)).not.toMatch(/usdc/i);
    });

    test.each(['FOOD_BEVERAGE', 'RETAIL', 'HOSPITALITY', 'LOGISTICS', 'FUEL', 'EDUCATION'])('%s without an item opens the business', async (category) => {
        setUp(category);
        expect(await act()).toMatchObject({ state: 'READY', item: null, reopensAt: null });
    });
});

describe('when it cannot be finished, the answer says why', () => {
    test.each([
        ['FOOD_BEVERAGE', () => { db.tables.businessProduct[0].isAvailable = false; }],
        ['RETAIL', () => { db.tables.businessProduct[0].stockQty = 0; }],
        ['HOSPITALITY', () => { db.tables.hotelRoom[0].status = 'MAINTENANCE'; }],
        ['LOGISTICS', () => { db.tables.transitTrip[0].availableSeats = 0; }],
        ['FUEL', () => { db.tables.businessLocation[0].isActive = false; }],
    ])('%s with nothing to order or book', async (category, arrange) => {
        setUp(category);
        arrange();
        expect((await act()).state).toBe('NOTHING');
    });

    test.each([
        ['a sold-out product', 'RETAIL', '?product=jollof', () => { db.tables.businessProduct[0].stockQty = 0; }, 'SOLD_OUT'],
        ['a product hidden at zero', 'RETAIL', '?product=jollof', () => { Object.assign(db.tables.businessProduct[0], { stockQty: 0, outOfStockDisplay: 'HIDE' }); }, 'ITEM_GONE'],
        ['a product taken off sale', 'RETAIL', '?product=jollof', () => { db.tables.businessProduct[0].isActive = false; }, 'ITEM_GONE'],
        ['a room out of use', 'HOSPITALITY', '?room=deluxe', () => { db.tables.hotelRoom[0].status = 'MAINTENANCE'; }, 'ITEM_GONE'],
    ])('%s', async (_what, category, query, arrange, state) => {
        setUp(category);
        caption(`https://azaman.tech/business/BIZ-1${query}`);
        arrange();
        expect((await act()).state).toBe(state);
    });

    test('a full coach is sold out; one that has left is gone', async () => {
        setUp('LOGISTICS');
        caption('https://azaman.tech/ride/trip');
        db.tables.transitTrip[0].availableSeats = 0;
        expect((await act()).state).toBe('SOLD_OUT');
        db.tables.transitTrip[0].departureAt = PAST;
        expect((await storyAction(db, { storyId: 10, viewerId: ME, now: new Date() })).state).toBe('ITEM_GONE');
    });

    test('a business that paused itself', async () => {
        setUp('RETAIL', { isPausedByOwner: true });
        expect((await act()).state).toBe('PAUSED');
    });

    test('a price nobody entered is unknown, never a number', async () => {
        setUp('RETAIL');
        caption('https://azaman.tech/business/BIZ-1?product=jollof');
        db.tables.businessPrice.length = 0;
        expect((await act()).item.priceGhs).toBeNull();
    });

    test('closing hours stop a kitchen and a fuel station, not a shop, a hotel or a coach', async () => {
        const night = new Date('2026-12-24T23:30:00.000Z');
        const states = {};
        for (const category of ['FOOD_BEVERAGE', 'FUEL', 'RETAIL', 'HOSPITALITY', 'LOGISTICS']) {
            setUp(category);
            states[category] = (await act(ME, night)).state;
        }
        expect(states).toEqual({ FOOD_BEVERAGE: 'CLOSED', FUEL: 'CLOSED', RETAIL: 'READY', HOSPITALITY: 'READY', LOGISTICS: 'READY' });
    });

    test('hours nobody entered close nothing', async () => {
        setUp('FOOD_BEVERAGE');
        branches[0].operatingHours = null;
        expect((await act()).state).toBe('READY');
    });

    test('a holiday closes a shop, with the time it opens again when it is known', async () => {
        setUp('RETAIL');
        branches[0].hoursExceptions = [{ date: new Date('2026-12-24T00:00:00.000Z'), isClosed: false, openTime: '12:00', closeTime: '18:00' }];
        expect(await act()).toMatchObject({ state: 'CLOSED', reopensAt: '12:00' });
    });
});

describe('what a story is tied to', () => {
    test('only our own links, one item each, and never another shop\'s item', async () => {
        expect(linkedItem('x https://azaman.me/business/BIZ-1?product=p1')).toEqual({ kind: 'PRODUCT', id: 'p1', bizId: 'BIZ-1' });
        for (const text of [
            null, '', 'no link', '/menu', 'http://azaman.tech/business/BIZ-1?product=p1', 'https://evil.example/business/BIZ-1?product=p1',
            'https://azaman.tech@evil.example/business/BIZ-1?product=p1', 'https://azaman.tech/business/BIZ-1', 'https://azaman.tech/business/BIZ-1?product=a&room=b',
            'https://azaman.tech/business/BIZ-1?product=a&product=b', 'https://azaman.tech/business/BIZ-1?product=a%2Fb', 'https://azaman.tech/user/1',
        ]) expect(linkedItem(text)).toBeNull();

        setUp('RETAIL');
        caption('https://azaman.tech/business/BIZ-2?product=theirs');
        expect(await act()).toMatchObject({ item: null, state: 'READY' });
        caption('https://azaman.tech/business/BIZ-1?product=theirs');
        expect(await act()).toMatchObject({ item: null, state: 'ITEM_GONE' });
    });

    test('the target of the promotion it carries comes first', async () => {
        setUp('RETAIL');
        db.tables.businessAdPost.push({ id: 'ad', storyId: 10, ctaTarget: 'https://azaman.tech/business/BIZ-1?product=jollof' });
        expect((await act()).item.id).toBe('jollof');
    });
});

describe('follow and message', () => {
    test('a follower is told so, and the owner is offered neither', async () => {
        setUp('RETAIL');
        expect(await act()).toMatchObject({ isOwner: false, following: false, message: null });
        db.tables.businessFollower.push({ id: 'f', businessProfileId: 'biz', customerId: ME });
        expect((await act()).following).toBe(true);
        caption('https://azaman.tech/business/BIZ-1?product=jollof');
        expect(await act(OWNER)).toMatchObject({ isOwner: true, following: false, message: null });
    });

    test('a message is offered only where the server takes one', async () => {
        setUp('RETAIL');
        caption('https://azaman.tech/business/BIZ-1?product=jollof');
        expect((await act()).message).toBe('PRODUCT');
        db.tables.businessProduct[0].isAvailable = false;
        expect((await act()).message).toBeNull();
        db.tables.businessConversation.push({ id: 'c', businessProfileId: 'biz', channel: 'CUSTOMER_SUPPORT', participantBId: ME, lastMessagePreview: 'Hi' });
        expect((await act()).message).toBe('THREAD');
        setUp('FOOD_BEVERAGE');
        caption('https://azaman.tech/business/BIZ-1?product=jollof');
        expect((await act()).message).toBeNull();
        setUp('LOGISTICS');
        caption('https://azaman.tech/ride/trip');
        expect((await act()).message).toBe('TRIP');
    });
});

describe('over HTTP', () => {
    const get = (id) => {
        const app = express();
        app.set('prisma', db);
        app.set('storyService', new StoryService(null, db, null, null));
        app.use('/api/stories', require('../routes/storyRoutes'));
        return request(app).get(`/api/stories/${id}/action`).set('x-user', String(ME));
    };

    test('a story that is gone, one of a suspended business and one of a person are refused', async () => {
        setUp('HOSPITALITY');
        expect((await get(10)).body).toMatchObject({ success: true, action: { state: 'READY' } });
        db.tables.story.push({ id: 11, userId: ME, businessProfileId: null, caption: null, expiresAt: LATER, mediaUrl: 'x' }, { id: 12, userId: OWNER, businessProfileId: 'biz', caption: null, expiresAt: PAST, mediaUrl: 'x' });
        const answers = [];
        for (const id of [11, 12, 99, 'abc']) { const r = await get(id); answers.push([r.status, r.body.code]); }
        expect(answers).toEqual([[409, 'NOT_A_BUSINESS_STORY'], [410, 'STORY_GONE'], [410, 'STORY_GONE'], [400, 'INVALID_STORY']]);
        db.tables.businessProfile[0].isSuspended = true;
        expect((await get(10)).status).toBe(410);
    });

    test('a failure is not shown as a closed shop', async () => {
        setUp('RETAIL');
        db.businessFollower.findFirst = async () => { throw new Error('secret host lost'); };
        const res = await get(10);
        expect([res.status, res.body]).toEqual([500, { success: false, message: 'We could not load this shop. Try again.' }]);
    });
});
