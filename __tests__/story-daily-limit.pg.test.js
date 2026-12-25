'use strict';

/**
 * The daily number of stories a shop sells from, on real PostgreSQL: posts that
 * arrive together cannot pass it, and the setting is written with its audit row.
 */
const express = require('express');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedBusiness } = require('./helpers/factories');
const { SETTING, sellingToday } = require('../services/storyDailyLimit');
const StoryService = require('../services/storyService');
const expiryWindows = require('../controllers/adminExpiryWindowsController');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('stories a shop sells from in one day (PostgreSQL)', () => {
    let db; let stories; let owner; let biz; let bag;
    const clean = () => db.orderExpirySetting.deleteMany({ where: { windowKey: SETTING } });
    const post = () => stories.create({
        authorId: owner.id, mediaUrl: 'https://cdn.example/bag.jpg', linkedBizId: biz.id, offers: [{ kind: 'PRODUCT', id: bag.id }],
    });

    beforeAll(async () => {
        db = new PrismaClient();
        stories = new StoryService(null, db, null, null);
    }, 120000);
    afterAll(async () => {
        await clean();
        await db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await db.$disconnect();
    }, 120000);
    beforeEach(async () => {
        await clean();
        ({ owner, biz } = await seedBusiness(db, { owner: { availableBalance: 0 } }));
        bag = await db.businessProduct.create({ data: { businessProfileId: biz.id, name: 'Bag', slug: `bag-${biz.id}`, priceUsdc: '0', imageUrls: ['https://cdn.example/bag.jpg'] } });
    }, 120000);

    test('twelve posts at once: exactly the allowed number go up', async () => {
        await db.orderExpirySetting.create({ data: { windowKey: SETTING, scopeKey: 'PLATFORM', minutes: 3 } });
        const results = await Promise.allSettled(Array.from({ length: 12 }, post));
        const refused = results.filter((r) => r.status === 'rejected');
        expect(refused).toHaveLength(9);
        for (const { reason } of refused) expect(reason).toMatchObject({ code: 'STORY_LIMIT_REACHED', today: { limit: 3, used: 3, left: 0 } });
        expect(await db.story.count({ where: { businessProfileId: biz.id } })).toBe(3);
        expect(await sellingToday(db, biz.id)).toMatchObject({ used: 3, left: 0 });
    }, 120000);

    test('deleted and expired stories still count', async () => {
        const story = await post();
        await stories.remove(story.id, owner.id);
        await post();
        await db.story.deleteMany({ where: { businessProfileId: biz.id } });
        expect(await sellingToday(db, biz.id)).toMatchObject({ used: 2 });
    }, 120000);

    test('an administrator changes the number, and the audit log keeps who and from what', async () => {
        const app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use((req, _res, next) => { req.user = { id: owner.id, username: 'boss' }; next(); });
        app.get('/w', expiryWindows.list);
        app.put('/w/:key', expiryWindows.update);
        const shown = (await request(app).get('/w')).body.windows.find((w) => w.key === SETTING);
        expect(shown).toEqual({ key: SETTING, default: 5, min: 1, max: 50, unit: 'count', minutes: 5 });
        expect((await request(app).put(`/w/${SETTING}`).send({ minutes: 0 })).body.code).toBe('OUT_OF_BOUNDS');
        expect((await request(app).put(`/w/${SETTING}`).send({ minutes: 8 })).status).toBe(200);
        expect(await sellingToday(db, biz.id)).toMatchObject({ limit: 8 });
        const [entry] = await db.auditLog.findMany({ where: { action: 'UPDATE_EXPIRY_WINDOW', targetId: `${SETTING}:PLATFORM` }, orderBy: { createdAt: 'desc' }, take: 1 });
        expect(entry).toMatchObject({ actorId: owner.id, metadata: { from: null, to: 8 } });
    }, 120000);
});
