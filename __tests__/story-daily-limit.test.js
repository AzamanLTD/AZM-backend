// =============================================================================
// How many stories that sell something a shop may post in one day: the real
// routes and services over an in-memory store. The race between two phones is
// proved on PostgreSQL in story-daily-limit.pg.test.js.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({
    uploadToCloudinary: jest.fn(async () => ({ url: 'https://res.cloudinary.com/demo/image/upload/v1/azaman/stories/taken.png' })),
    deleteFromCloudinary: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
}));

const express = require('express');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { uploadToCloudinary, deleteFromCloudinary } = require('../services/cloudinaryService');
const settings = require('../services/orderExpirySettingsService');
const StoryService = require('../services/storyService');
const { SETTING, sellingToday, withPlace } = require('../services/storyDailyLimit');

const OWNER = 1;
const RIVAL = 2;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const START = settings.COUNTS[SETTING].default;

let db;
let app;

const business = (id, userId) => ({
    id, userId, bizId: `BIZ-${id}`, businessName: id, logoUrl: null, category: 'RETAIL', offeredCategories: [], businessMeta: null,
    isSuspended: false, isPausedByOwner: false,
});
const product = (id, businessProfileId) => ({
    id, businessProfileId, name: id, isActive: true, isAvailable: true, stockQty: 3, outOfStockDisplay: 'SHOW_SOLD_OUT',
    imageUrls: [`https://cdn.example/${id}.jpg`],
});
const number = (minutes, scopeKey = 'PLATFORM') => db.orderExpirySetting.create({ data: { windowKey: SETTING, scopeKey, minutes } });

beforeEach(() => {
    process.env.CLOUDINARY_CLOUD_NAME = 'demo';
    uploadToCloudinary.mockClear();
    deleteFromCloudinary.mockClear();
    db = createStore({
        user: [OWNER, RIVAL].map((id) => ({ id, username: `user${id}`, profilePictureUrl: null, isDeleted: false, banStatus: 'ACTIVE', role: 'USER' })),
        businessProfile: [business('shop', OWNER), business('rival', RIVAL)],
        businessProduct: [product('mug', 'shop'), product('theirs', 'rival')],
    });
    db.businessLocation.findMany = async () => [];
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

const post = (over = {}, user = OWNER) => request(app).post('/api/stories').set('x-user', String(user))
    .send({ linkedBizId: 'shop', offers: [{ kind: 'PRODUCT', id: 'mug' }], ...over });
const photo = (user = OWNER) => request(app).post('/api/stories').set('x-user', String(user))
    .field('linkedBizId', 'shop').attach('file', PNG, 'a.png');
const left = async (shop = 'shop', user = OWNER) => (await request(app).get(`/api/stories/selling?businessProfileId=${shop}`).set('x-user', String(user))).body.today;
const fill = async (times) => { for (let i = 0; i < times; i += 1) expect((await post()).status).toBe(201); };

test('the count is told before posting and with every story', async () => {
    expect(await left()).toMatchObject({ limit: START, used: 0, left: START });
    const res = await post();
    expect(res.status).toBe(201);
    expect(res.body.today).toMatchObject({ limit: START, used: 1, left: START - 1 });
    expect(await left()).toMatchObject({ used: 1, left: START - 1 });
});

test('at the limit the shop is told so, and when it opens again', async () => {
    await fill(START);
    const res = await post();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'STORY_LIMIT_REACHED', today: { limit: START, used: START, left: 0 } });
    expect(res.body.message).toMatch(/after midnight.*without products/);
    const opens = new Date(res.body.today.opensAt);
    expect(opens.getTime()).toBeGreaterThan(Date.now());
    expect(opens.toISOString()).toMatch(/T00:00:00\.000Z$/);
    expect(db.tables.story).toHaveLength(START);
});

test('a refused photo is not sent to storage', async () => {
    await fill(START);
    const res = await photo().field('offers', JSON.stringify([{ kind: 'PRODUCT', id: 'mug' }]));
    expect(res.body.code).toBe('STORY_LIMIT_REACHED');
    expect(uploadToCloudinary).not.toHaveBeenCalled();
});

test('when another phone takes the last place during the upload, the photo is removed again', async () => {
    await fill(START - 1);
    uploadToCloudinary.mockImplementationOnce(async () => {
        await post();
        return { url: 'https://res.cloudinary.com/demo/image/upload/v1/azaman/stories/late.png' };
    });
    const res = await photo().field('offers', JSON.stringify([{ kind: 'PRODUCT', id: 'mug' }]));
    expect(res.body.code).toBe('STORY_LIMIT_REACHED');
    await new Promise((done) => { setTimeout(done, 20); });
    expect(deleteFromCloudinary).toHaveBeenCalledWith('azaman/stories/late', 'image');
});

test('an ordinary story never counts and is never refused', async () => {
    await photo();
    expect(await left()).toMatchObject({ used: 0 });
    await fill(START);
    expect((await photo()).status).toBe(201);
    expect(await left()).toMatchObject({ used: START, left: 0 });
});

test('deleting a story gives nothing back', async () => {
    await number(1);
    const { body } = await post();
    expect((await request(app).delete(`/api/stories/${body.story.id}`).set('x-user', String(OWNER))).status).toBe(200);
    expect(db.tables.story).toHaveLength(0);
    expect(await left()).toMatchObject({ limit: 1, used: 1, left: 0 });
    expect((await post()).body.message).toMatch(/^1 story with products is allowed/);
});

test('every shop has its own count, and its own number where one is given', async () => {
    await number(2);
    await number(3, 'rival');
    await fill(2);
    expect((await post()).status).toBe(409);
    expect(await left('rival', RIVAL)).toMatchObject({ limit: 3, used: 0, left: 3 });
});

test('a lower number set during the day leaves nothing, never less than nothing', async () => {
    await fill(3);
    await number(2);
    expect(await left()).toMatchObject({ limit: 2, used: 3, left: 0 });
});

test('an unknown number falls back to the start value', async () => {
    db.orderExpirySetting.findMany = async () => { throw new Error('unreadable'); };
    expect(await left()).toMatchObject({ limit: START });
    await fill(START);
    expect((await post()).status).toBe(409);
});

test('the day is the day in Accra', async () => {
    const late = new Date('2026-12-25T23:59:59.000Z');
    const early = new Date('2026-12-26T00:00:00.000Z');
    await withPlace(db, 'shop', async () => 'ok', late);
    expect(await sellingToday(db, 'shop', late)).toMatchObject({ used: 1, opensAt: early });
    expect(await sellingToday(db, 'shop', early)).toMatchObject({ used: 0, opensAt: new Date('2026-12-27T00:00:00.000Z') });
});

test('a story that could not be written takes no place', async () => {
    await expect(withPlace(db, 'shop', async () => { throw new Error('down'); })).rejects.toThrow('down');
    expect(await left()).toMatchObject({ used: 0 });
});

test('only those who may post for the shop see its count; without a shop the answer is as before', async () => {
    const res = await request(app).get('/api/stories/selling?businessProfileId=shop').set('x-user', String(RIVAL));
    expect(res.status).toBe(403);
    expect((await request(app).get('/api/stories/selling').set('x-user', String(OWNER))).body).toEqual({ success: true, maxItems: 5 });
});

test('a count that cannot be read is unknown, not zero', async () => {
    db.storySellingDay.findUnique = async () => { throw new Error('unreadable'); };
    expect(await left()).toBeNull();
});
