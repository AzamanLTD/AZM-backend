// =============================================================================
// What a shop sells from a story: which items may be put on one, and what every
// read of the story says about them now.
//
// The real routes and services run over an in-memory store that knows the
// columns and unique keys of schema.prisma. Sign-in and storage are stand-ins.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({
    uploadToCloudinary: jest.fn(async () => ({ url: 'https://cdn.example/taken.png' })), deleteFromCloudinary: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
}));

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { uploadToCloudinary } = require('../services/cloudinaryService');
const StoryService = require('../services/storyService');
const { withOffers, MAX_ITEMS } = require('../services/marketplace/storyItems');
const { getBusinessStories } = require('../services/reviewStoryService');

const OWNER = 1;
const FAN = 2;
const RIVAL = 3;
const PAST = new Date(Date.now() - 60_000);
const FAR = new Date('2099-01-01T00:00:00.000Z');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let db;
let app;

const product = (id, over = {}) => ({
    id, businessProfileId: 'shop', name: `Item ${id}`, isActive: true, isAvailable: true, stockQty: 3, outOfStockDisplay: 'SHOW_SOLD_OUT',
    imageUrls: [`https://cdn.example/${id}.jpg`, `https://cdn.example/${id}-2.jpg`], ...over,
});
const price = (productId, amountExact) => ({
    id: `price-${productId}`, businessProductId: productId, currency: 'GHS', amountExact, scope: 'DEFAULT', locationId: null, status: 'ACTIVE',
    confirmedByType: 'BUSINESS', confirmedById: '1', confirmedAt: PAST, effectiveFrom: PAST, effectiveTo: null,
});
const business = (id, userId, over = {}) => ({
    id, userId, bizId: `BIZ-${id}`, businessName: id, logoUrl: null, category: 'RETAIL', offeredCategories: [], businessMeta: null,
    isSuspended: false, isPausedByOwner: false, ...over,
});

beforeEach(() => {
    uploadToCloudinary.mockClear();
    db = createStore({
        user: [OWNER, FAN, RIVAL].map((id) => ({ id, username: `user${id}`, profilePictureUrl: null, isDeleted: false, banStatus: 'ACTIVE', role: 'USER' })),
        businessProfile: [business('shop', OWNER), business('rival', RIVAL)],
        businessFollower: [{ id: 'f', customerId: FAN, businessProfileId: 'shop' }],
        businessProduct: [
            product('mug'), product('cap'), product('bag'), product('pen'), product('hat'), product('tie'),
            product('bare', { imageUrls: [] }), product('theirs', { businessProfileId: 'rival' }),
        ],
        businessPrice: [price('mug', '45.50'), price('cap', '30'), price('bare', '5'), price('theirs', '9')],
        hotelRoom: [{ id: 'deluxe', businessProfileId: 'shop', roomType: 'DELUXE', status: 'AVAILABLE', imageUrls: [], basePriceGhs: '600', capacity: 2 }],
        transitTrip: [{ id: 'trip', businessProfileId: 'shop', status: 'SCHEDULED', origin: 'Accra', destination: 'Kumasi', departureAt: FAR, availableSeats: 3, fareGhs: '120', metadata: null }],
    });
    // Relations the store cannot follow, and a nested create.
    const trips = db.transitTrip.findMany;
    db.transitTrip.findMany = async ({ include, ...args }) => (await trips(args)).map((t) => ({ ...t, vehicle: { seatMap: null } }));
    db.businessLocation.findMany = async () => [];
    const stories = db.story.findMany;
    db.story.findMany = async ({ include, ...args }) => (await stories(args)).map((s) => ({ ...s, user: { id: s.userId }, businessProfile: null, views: [] }));
    const { create } = db.story;
    db.story.create = async ({ data: { offers, ...data } }) => {
        const story = await create({ data });
        for (const row of offers?.create || []) await db.storyOffer.create({ data: { ...row, storyId: story.id } });
        return story;
    };
    app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.set('storyService', new StoryService(null, db, null, null));
    app.use('/api/stories', require('../routes/storyRoutes'));
});

const of = (...ids) => ids.map((id) => ({ kind: 'PRODUCT', id }));
const post = (offers, over = {}, user = OWNER) => request(app).post('/api/stories').set('x-user', String(user)).send({ linkedBizId: 'shop', offers, ...over });
const sold = async (offers = of('mug')) => {
    const res = await post(offers);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.story.id;
};
const offersIn = async (id) => {
    const res = await request(app).get('/api/stories/feed').set('x-user', String(FAN));
    return res.body.groups.flatMap((g) => g.stories).find((s) => s.id === id).offers;
};

test('an open feed can retire each story at its own server deadline', async () => {
    const current = await sold();
    const ended = await sold();
    await db.story.update({ where: { id: current }, data: { expiresAt: FAR } });
    await db.story.update({ where: { id: ended }, data: { expiresAt: PAST } });

    const feed = await request(app).get('/api/stories/feed').set('x-user', String(FAN)).expect(200);
    expect(feed.body.groups.flatMap((group) => group.stories)).toEqual([
        expect.objectContaining({ id: current, expiresAt: FAR.toISOString() }),
    ]);
    const profile = await getBusinessStories(db, { businessProfileId: 'shop', viewerId: FAN });
    expect(profile.map((story) => [story.id, story.expiresAt])).toEqual([[current, FAR]]);
});

describe('posting', () => {
    test('a product\'s own picture is the story, with nothing uploaded', async () => {
        const res = await post(of('mug', 'cap'), { caption: 'New in' });
        expect(res.status).toBe(201);
        expect(uploadToCloudinary).not.toHaveBeenCalled();
        expect(res.body.story).toMatchObject({
            businessProfileId: 'shop', mediaUrl: 'https://cdn.example/mug.jpg', caption: 'New in',
            offers: [
                { kind: 'PRODUCT', id: 'mug', name: 'Item mug', priceGhs: '45.50', state: 'READY', imageUrl: 'https://cdn.example/mug.jpg' },
                { kind: 'PRODUCT', id: 'cap', priceGhs: '30.00', state: 'READY' },
            ],
        });
        // Only ids are stored, never a name or a price.
        expect(db.tables.storyOffer.map(({ position, productId, roomId, tripId }) => [position, productId, roomId, tripId]))
            .toEqual([[0, 'mug', null, null], [1, 'cap', null, null]]);
    });

    test('another of its pictures can be chosen; a stranger\'s address cannot', async () => {
        expect((await post(of('mug', 'cap'), { picture: 'https://cdn.example/cap-2.jpg' })).body.story.mediaUrl).toBe('https://cdn.example/cap-2.jpg');
        for (const picture of ['https://evil.example/x.jpg', 'https://cdn.example/bag.jpg', ['https://cdn.example/mug.jpg']]) {
            expect((await post(of('mug'), { picture })).body.code).toBe('INVALID_PICTURE');
        }
    });

    test('with a photo of its own, sent as a form', async () => {
        const res = await request(app).post('/api/stories').set('x-user', String(OWNER))
            .field('linkedBizId', 'shop').field('offers', JSON.stringify(of('bare')))
            .attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
        expect([res.status, res.body.story.mediaUrl, res.body.story.offers[0].id]).toEqual([201, 'https://cdn.example/taken.png', 'bare']);
    });

    test('a room and a trip', async () => {
        const res = await post([{ kind: 'ROOM', id: 'deluxe' }, { kind: 'TRIP', id: 'trip' }, ...of('mug')]);
        expect(res.body.story.offers.map((o) => [o.kind, o.name, o.priceGhs, o.state])).toEqual([
            ['ROOM', 'DELUXE', '600.00', 'READY'], ['TRIP', 'Accra to Kumasi', '120.00', 'READY'], ['PRODUCT', 'Item mug', '45.50', 'READY'],
        ]);
        expect(res.body.story.offers.map((o) => o.about)).toEqual(['For 2 guests', undefined, null]);
    });

    test.each([
        ['six items', of('mug', 'cap', 'bag', 'pen', 'hat', 'tie'), {}, 400, 'INVALID_OFFERS'],
        ['none', [], {}, 400, 'INVALID_OFFERS'],
        ['the same item twice', of('mug', 'mug'), {}, 400, 'INVALID_OFFERS'],
        ['an unknown kind', [{ kind: 'constructor', id: 'mug' }], {}, 400, 'INVALID_OFFERS'],
        ['an id that is not one', [{ kind: 'PRODUCT', id: { not: null } }], {}, 400, 'INVALID_OFFERS'],
        ['words', 'not a list', {}, 400, 'INVALID_OFFERS'],
        ['another shop\'s product', of('mug', 'theirs'), {}, 409, 'OFFER_NOT_AVAILABLE'],
        ['a product that does not exist', of('ghost'), {}, 409, 'OFFER_NOT_AVAILABLE'],
        ['a product without a picture, and no photo', of('bare'), {}, 400, 'OFFER_HAS_NO_PICTURE'],
        ['no business', of('mug'), { linkedBizId: undefined }, 400, 'OFFERS_NEED_A_BUSINESS'],
    ])('refused before anything is stored: %s', async (_what, offers, over, status, code) => {
        const res = await post(offers, over);
        expect([res.status, res.body.code]).toEqual([status, code]);
        expect([db.tables.story.length, db.tables.storyOffer.length, uploadToCloudinary.mock.calls.length]).toEqual([0, 0, 0]);
    });

    test('someone with no right to the shop cannot sell in its name', async () => {
        expect((await post(of('mug'), {}, RIVAL)).status).toBe(403);
        expect((await post(of('theirs'), {}, RIVAL)).status).toBe(403);
        expect(db.tables.story).toHaveLength(0);
    });

    test('a product taken off sale cannot be put on a story', async () => {
        db.tables.businessProduct[0].isActive = false;
        expect((await post(of('mug'))).body.code).toBe('OFFER_NOT_AVAILABLE');
    });

    test('a client can ask first whether items are taken here', async () => {
        const res = await request(app).get('/api/stories/selling').set('x-user', String(FAN));
        expect([res.status, res.body]).toEqual([200, { success: true, maxItems: 5 }]);
    });

    test(`${MAX_ITEMS} items are allowed`, async () => {
        expect((await post(of('mug', 'cap', 'bag', 'pen', 'hat'))).status).toBe(201);
    });
});

describe('every read tells how it is now', () => {
    const both = async (id) => {
        const inFeed = await offersIn(id);
        const inShop = (await getBusinessStories(db, { businessProfileId: 'shop' })).find((s) => s.id === id).offers;
        const action = (await request(app).get(`/api/stories/${id}/action`).set('x-user', String(FAN))).body.action;
        expect(inShop).toEqual(inFeed.map((o) => expect.objectContaining({ id: o.id, state: o.state, priceGhs: o.priceGhs })));
        expect(action.items.map((i) => [i.id, i.state])).toEqual(inFeed.map((i) => [i.id, i.state]));
        return { items: inFeed.map((o) => [o.id, o.priceGhs, o.state]), state: action.state };
    };

    test('a new name and price show at once', async () => {
        const id = await sold();
        db.tables.businessProduct[0].name = 'Blue mug';
        db.tables.businessPrice[0].amountExact = '52';
        expect(await both(id)).toEqual({ items: [['mug', '52.00', 'READY']], state: 'READY' });
        expect((await offersIn(id))[0].name).toBe('Blue mug');
    });

    test('one that has run out says so while the others sell', async () => {
        const id = await sold(of('mug', 'cap'));
        db.tables.businessProduct[0].stockQty = 0;
        expect(await both(id)).toEqual({ items: [['mug', '45.50', 'SOLD_OUT'], ['cap', '30.00', 'READY']], state: 'READY' });
        db.tables.businessProduct[1].stockQty = 0;
        expect((await both(id)).state).toBe('SOLD_OUT');
    });

    test('one that is removed or hidden drops out', async () => {
        const id = await sold(of('mug', 'cap'));
        db.tables.businessProduct[0].isActive = false;
        expect((await both(id)).items).toEqual([['cap', '30.00', 'READY']]);
        Object.assign(db.tables.businessProduct[1], { stockQty: 0, outOfStockDisplay: 'HIDE' });
        expect(await both(id)).toEqual({ items: [], state: 'ITEM_GONE' });
    });

    test('one that moved to another business is not sold here', async () => {
        const id = await sold();
        db.tables.businessProduct[0].businessProfileId = 'rival';
        expect((await both(id)).items).toEqual([]);
    });

    test('without a cedi price it cannot be bought', async () => {
        const id = await sold(of('bag'));
        expect(await both(id)).toEqual({ items: [['bag', null, 'NO_PRICE']], state: 'NO_PRICE' });
    });

    test('a paused shop sells nothing; a suspended one shows nothing', async () => {
        const id = await sold();
        db.tables.businessProfile[0].isPausedByOwner = true;
        expect(await both(id)).toEqual({ items: [['mug', '45.50', 'PAUSED']], state: 'PAUSED' });
        db.tables.businessProfile[0].isSuspended = true;
        expect(await offersIn(id)).toEqual([]);
        expect(await getBusinessStories(db, { businessProfileId: 'shop' })).toEqual([]);
    });

    test('a story without items has none; a failed read is unknown, and the stories still load', async () => {
        const id = await sold();
        const [plain] = await withOffers(db, [{ id: 999, businessProfileId: 'shop' }]);
        expect(plain.offers).toEqual([]);
        db.storyOffer.findMany = async () => { throw new Error('no such table'); };
        expect(await offersIn(id)).toBeNull();
    });

    test('a feed of many stories asks for the items once', async () => {
        for (let i = 0; i < 4; i += 1) await sold();
        const asked = jest.spyOn(db.businessProduct, 'findMany');
        await offersIn(db.tables.story[0].id);
        expect(asked).toHaveBeenCalledTimes(1);
    });
});

test('the migration, run as written, keeps one item per row and lets rows go with what they name', () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/story-offers-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
    expect(JSON.parse(/RESULT (.*)/.exec(out)[1])).toEqual({
        product: 'accepted', room: 'accepted', trip: 'accepted',
        nothing: '23514', two: '23514', sixth: '23514', samePlace: '23505', sameProduct: '23505', noStory: '23503',
        afterProductDeleted: 2, afterStoryDeleted: 0, untouched: 1,
    });
}, 90000);
