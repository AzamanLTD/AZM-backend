/**
 * Story deletion, replies, viewers, figures and the shop action on real
 * PostgreSQL, through the real routes (only sign-in is stood in for, and
 * nothing is pushed or uploaded).
 *
 * WHAT THIS PROVES
 *   • several sends of one reply at the same moment are one message;
 *   • the figures find replies by the story they answer;
 *   • deleting a story takes its views, reactions, figures and highlight copies
 *     with it, and leaves the reply with its words and without the picture;
 *   • a story for close friends reaches them only: in the feed, the live event,
 *     a reply and a highlight;
 *   • one friend's stories can be muted, for the viewer alone;
 *   • each vertical's action can be read from the real tables.
 */
process.env.STORY_HIGHLIGHTS = 'on'; // the rules of what was kept before still hold
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({ protect: (req, _res, next) => { req.user = global.__SA_USER__; next(); } }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(async () => ({ url: `https://cdn.example/${Math.random()}.jpg` })), deleteFromCloudinary: jest.fn(async () => {}) }));

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[story-actions] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;
const PHOTO = Buffer.concat([Buffer.from('ffd8ffe000104a46', 'hex'), Buffer.alloc(24)]);

run('stories (real PostgreSQL)', () => {
    const StoryService = require('../services/storyService');
    const dms = require('../controllers/directMessageController');
    const USER = 'storyact-user';
    let db;
    let app;
    let emitted;
    let seq = 0;

    async function cleanup() {
        const user = { username: { startsWith: USER } };
        await db.businessProfile.deleteMany({ where: { user } });
        await db.user.deleteMany({ where: user });
    }

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        const io = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }), in: () => ({ allSockets: async () => new Set() }) };
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('socketio', io);
        app.set('storyService', new StoryService(io, db, null, null));
        app.use('/api/stories', require('../routes/storyRoutes'));
        app.use('/api/stories', require('../routes/storyHighlightRoutes'));
        app.use('/api/bookmarks', require('../routes/bookmarkRoutes'));
        app.get('/chat/:friendshipId', require('../middleware/authMiddleware').protect, dms.getMessages);
    });
    beforeEach(async () => { await cleanup(); emitted = []; });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function person(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`, email: `storyact-${tag}${stamp}@t.test`, password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }
    const story = (userId, over = {}) => db.story.create({
        data: { userId, mediaUrl: 'https://cdn.example/a.jpg', expiresAt: new Date(Date.now() + 3_600_000), ...over },
    });
    const as = (user) => { global.__SA_USER__ = { id: user.id, username: user.username }; return request(app); };

    test('a reply is stored once, counted, shown with its picture, and outlives the story without it', async () => {
        const [ama, kojo] = [await person('ama'), await person('kojo')];
        const friendship = await db.friendship.create({ data: { requesterId: kojo.id, addresseeId: ama.id, status: 'ACCEPTED' } });
        const posted = await story(ama.id);
        const highlight = await db.storyHighlight.create({
            data: { userId: ama.id, title: 'Kept', items: { create: [{ storyId: posted.id, mediaUrl: posted.mediaUrl }] } },
        });
        await as(kojo).post(`/api/stories/${posted.id}/view`);

        const client = as(kojo);
        const sends = await Promise.all([1, 2, 3, 4].map(() => client.post(`/api/stories/${posted.id}/reply`).send({ text: 'Lovely', localId: 'k1' })));
        expect(sends.map((r) => r.status)).toEqual([201, 201, 201, 201]);
        expect(new Set(sends.map((r) => r.body.message.id)).size).toBe(1);
        expect(emitted.filter((e) => e.event === 'friend_message')).toHaveLength(1);
        expect((await client.post(`/api/stories/${posted.id}/reply`).send({ reaction: '🔥', localId: 'k2' })).status).toBe(201);

        const viewers = (await as(ama).get(`/api/stories/${posted.id}/viewers`)).body;
        expect(viewers).toMatchObject({ success: true, total: 1, viewers: [{ id: kojo.id, reaction: '🔥' }] });
        const figures = (await as(ama).get(`/api/stories/analytics/${posted.id}`)).body.data;
        expect(figures).toMatchObject({ viewCount: 1, reactionCount: 1, replyCount: 2 });

        const pictures = async () => (await as(ama).get(`/chat/${friendship.id}`)).body.messages
            .map((m) => [m.content, m.metadata.storyReply.picture?.mediaUrl ?? null]);
        expect(await pictures()).toEqual([['Lovely', posted.mediaUrl], ['🔥', posted.mediaUrl]]);

        expect((await as(kojo).delete(`/api/stories/${posted.id}`)).status).toBe(403);
        expect((await as(ama).delete(`/api/stories/${posted.id}`)).body).toEqual({ success: true, alreadyGone: false });
        expect((await as(ama).delete(`/api/stories/${posted.id}`)).body).toEqual({ success: true, alreadyGone: true });
        const where = { storyId: posted.id };
        expect(await Promise.all([db.storyView.count({ where }), db.storyReaction.count({ where }), db.storyAnalytics.count({ where })])).toEqual([0, 0, 0]);
        expect(await db.storyHighlightItem.count({ where: { highlightId: highlight.id } })).toBe(0);
        expect(await pictures()).toEqual([['Lovely', null], ['🔥', null]]);
    });

    test('highlights keep the author\'s own stories, for the author\'s friends', async () => {
        const [ama, kojo, yaw] = [await person('ama'), await person('kojo'), await person('yaw')];
        await db.friendship.create({ data: { requesterId: kojo.id, addresseeId: ama.id, status: 'ACCEPTED' } });
        const [mine, second, notMine] = [await story(ama.id), await story(ama.id), await story(kojo.id)];

        const made = await as(ama).post('/api/stories/highlights').send({ title: 'Accra', storyIds: [mine.id] });
        expect(made.status).toBe(201);
        const at = `/api/stories/highlights/${made.body.data.id}`;
        await as(ama).post('/api/stories/highlights').send({ title: 'Empty' });
        expect((await as(ama).post(`${at}/items`).send({ storyId: notMine.id })).status).toBe(404);
        // Kept twice is kept once.
        for (let i = 0; i < 2; i += 1) expect((await as(ama).post(`${at}/items`).send({ storyId: second.id })).status).toBe(201);
        expect((await as(kojo).post(`${at}/items`).send({ storyId: notMine.id })).status).toBe(404);

        const list = async (who, of) => (await as(who).get(`/api/stories/highlights${of ? `?userId=${of.id}` : ''}`)).body.data.map((h) => [h.title, h.itemCount]);
        expect(await list(ama)).toEqual([['Empty', 0], ['Accra', 2]]);
        expect(await list(kojo, ama)).toEqual([['Accra', 2]]);
        expect(await list(yaw, ama)).toEqual([]);
        expect((await as(kojo).get(at)).body.data.items).toHaveLength(2);
        expect((await as(yaw).get(at)).status).toBe(404);
    });

    const befriend = (a, b) => db.friendship.create({ data: { requesterId: a.id, addresseeId: b.id, status: 'ACCEPTED' } });
    const feedOf = async (who) => (await as(who).get('/api/stories/feed')).body.groups;

    test('a story for close friends reaches them only', async () => {
        const [ama, kojo, yaw, esi] = [await person('ama'), await person('kojo'), await person('yaw'), await person('esi')];
        await befriend(ama, kojo);
        await befriend(yaw, ama);
        const post = (body) => as(ama).post('/api/stories').field(body).attach('file', PHOTO, 'a.jpg');
        const add = (who) => as(ama).post('/api/stories/close-friends').send({ friendId: who.id });

        expect((await post({ audience: 'CLOSE_FRIENDS' })).body).toMatchObject({ code: 'NO_CLOSE_FRIENDS' });
        expect((await post({ audience: 'EVERYBODY' })).body).toMatchObject({ code: 'INVALID_AUDIENCE' });
        expect((await add(esi)).status).toBe(400);
        for (let i = 0; i < 2; i += 1) expect((await add(kojo)).status).toBe(201);
        expect((await as(ama).get('/api/stories/close-friends')).body).toMatchObject({ forStories: true, data: [{ id: kojo.id }] });

        emitted = [];
        const posted = await post({ audience: 'CLOSE_FRIENDS', caption: 'us' });
        expect(posted.status).toBe(201);
        const close = posted.body.story;
        expect(emitted.filter((e) => e.event === 'new_story').map((e) => e.room)).toEqual([`user_${kojo.id}`]);
        const open = (await post({ caption: 'all', audience: 'FRIENDS' })).body.story;

        const seen = async (who) => (await feedOf(who)).flatMap((g) => g.stories.map((s) => [s.caption, s.audience]));
        expect(await seen(ama)).toEqual([['all', null], ['us', 'CLOSE_FRIENDS']]);
        expect(await seen(kojo)).toEqual([['all', null], ['us', 'CLOSE_FRIENDS']]);
        expect(await seen(yaw)).toEqual([['all', null]]);

        await as(yaw).post(`/api/stories/${close.id}/view`);
        expect(await db.storyView.count({ where: { storyId: close.id } })).toBe(0);
        const reply = (who, key) => as(who).post(`/api/stories/${close.id}/reply`).send({ text: 'Lovely', localId: key });
        expect((await reply(yaw, 'y1')).body.code).toBe('STORY_GONE');
        expect((await reply(kojo, 'k1')).status).toBe(201);

        const made = (await as(ama).post('/api/stories/highlights').send({ title: 'Mixed', storyIds: [close.id, open.id], coverUrl: close.mediaUrl })).body.data;
        expect(made.coverUrl).toBeNull();
        const only = (await as(ama).post('/api/stories/highlights').send({ title: 'Ours', storyIds: [close.id] })).body.data;
        const kept = async (who) => (await as(who).get(`/api/stories/highlights?userId=${ama.id}`)).body.data
            .map((h) => [h.title, h.itemCount, h.items[0].caption]);
        expect((await kept(kojo)).map((h) => h.slice(0, 2))).toEqual([['Ours', 1], ['Mixed', 2]]);
        expect(await kept(yaw)).toEqual([['Mixed', 1, 'all']]);
        const inside = async (who, id) => {
            const res = await as(who).get(`/api/stories/highlights/${id}`);
            return res.status === 200 ? res.body.data.items.map((i) => i.caption).sort() : res.status;
        };
        expect([await inside(kojo, made.id), await inside(yaw, made.id)]).toEqual([['all', 'us'], ['all']]);
        expect([await inside(kojo, only.id), await inside(yaw, only.id)]).toEqual([['us'], 404]);

        // Taken off the list, the friend no longer sees it, nor its picture in the chat.
        expect((await as(ama).delete(`/api/stories/close-friends/${kojo.id}`)).status).toBe(200);
        expect(await seen(kojo)).toEqual([['all', null]]);
        const chat = await db.friendship.findFirst({ where: { requesterId: ama.id, addresseeId: kojo.id } });
        const [answer] = (await as(kojo).get(`/chat/${chat.id}`)).body.messages;
        expect([answer.content, answer.metadata.storyReply.picture]).toEqual(['Lovely', null]);
    });

    test('one friend\'s stories can be muted: they come last, and the friend is not told', async () => {
        const [ama, kojo, yaw] = [await person('ama'), await person('kojo'), await person('yaw')];
        await befriend(ama, kojo);
        await befriend(yaw, ama);
        await story(yaw.id);
        await story(kojo.id);
        const mute = (who, of, muted) => as(who).put(`/api/stories/from/${of}/mute`).send({ muted });
        const order = async (who) => (await feedOf(who)).map((g) => [g.authorId, g.muted]);

        expect(await order(ama)).toEqual([[kojo.id, false], [yaw.id, false]]);
        emitted = [];
        expect((await mute(ama, kojo.id, true)).body).toEqual({ success: true, muted: true });
        expect(await order(ama)).toEqual([[yaw.id, false], [kojo.id, true]]);
        expect(emitted).toEqual([]);
        // The chat with them is not muted.
        expect(await db.chatPreference.findFirst({ where: { userId: ama.id } })).toMatchObject({ mutedAt: null, archivedAt: null });
        expect((await mute(ama, kojo.id, false)).body.muted).toBe(false);
        expect(await order(ama)).toEqual([[kojo.id, false], [yaw.id, false]]);

        expect((await mute(yaw, kojo.id, true)).status).toBe(404);
        expect((await mute(ama, 'x', true)).status).toBe(404);
        expect((await mute(ama, kojo.id, 'yes')).body.code).toBe('INVALID_MUTE');
    });

    test.each(['FOOD_BEVERAGE', 'RETAIL', 'HOSPITALITY', 'LOGISTICS'])('the action of a %s story reads the real tables', async (category) => {
        const [owner, kojo] = [await person('owner'), await person('kojo')];
        seq += 1;
        const business = await db.businessProfile.create({
            data: { userId: owner.id, bizId: `BIZ-SA${Date.now()}${seq}`, businessName: 'Story shop', category },
        });
        const posted = await story(owner.id, { businessProfileId: business.id });
        const action = async () => (await as(kojo).get(`/api/stories/${posted.id}/action`)).body.action;
        expect(await action()).toMatchObject({ state: 'NOTHING', item: null, following: false, message: null, business: { bizId: business.bizId, vertical: category } });

        const link = {
            FOOD_BEVERAGE: 'product', RETAIL: 'product', HOSPITALITY: 'room', LOGISTICS: null,
        }[category];
        let id;
        if (link === 'product') {
            const made = await db.businessProduct.create({ data: { businessProfileId: business.id, name: 'Jollof', slug: `sa-${Date.now()}-${seq}` } });
            await db.businessPrice.create({ data: { businessProductId: made.id, currency: 'GHS', amountExact: '45.50', confirmedById: String(owner.id), confirmedAt: new Date() } });
            id = made.id;
        } else if (link === 'room') {
            id = (await db.hotelRoom.create({ data: { businessProfileId: business.id, roomNumber: '1', roomType: 'DELUXE', basePriceUsdc: 40, basePriceGhs: '45.50' } })).id;
        } else {
            const vehicle = await db.transitVehicle.create({ data: { businessProfileId: business.id, type: 'VAN', capacity: 40 } });
            id = (await db.transitTrip.create({
                data: {
                    businessProfileId: business.id, vehicleId: vehicle.id, routeName: 'Accra to Kumasi', origin: 'Accra', destination: 'Kumasi',
                    departureAt: new Date(Date.now() + 7_200_000), fareUsdc: 9, fareGhs: '45.50', availableSeats: 3,
                },
            })).id;
        }
        const address = link ? `https://azaman.tech/business/${business.bizId}?${link}=${id}` : `https://azaman.tech/ride/${id}`;
        await db.story.update({ where: { id: posted.id }, data: { caption: `Look\n${address}` } });
        expect(await action()).toMatchObject({ state: 'READY', item: { id, priceGhs: '45.50' } });
    });

    test('a shop posts its own product and it is read as it is now, until it is deleted', async () => {
        const [owner, kojo] = [await person('owner'), await person('kojo')];
        seq += 1;
        const business = await db.businessProfile.create({
            data: { userId: owner.id, bizId: `BIZ-SO${Date.now()}${seq}`, businessName: 'Story shop', category: 'RETAIL' },
        });
        await db.businessFollower.create({ data: { businessProfileId: business.id, customerId: kojo.id } });
        const products = [];
        for (const name of ['Mug', 'Cap']) {
            const made = await db.businessProduct.create({
                data: { businessProfileId: business.id, name, slug: `so-${name}-${Date.now()}-${seq}`, stockQty: 2, imageUrls: [`https://cdn.example/${name}.jpg`] },
            });
            await db.businessPrice.create({ data: { businessProductId: made.id, currency: 'GHS', amountExact: '45.50', confirmedById: String(owner.id), confirmedAt: new Date() } });
            products.push(made.id);
        }
        const posted = await as(owner).post('/api/stories').send({ linkedBizId: business.id, offers: products.map((id) => ({ kind: 'PRODUCT', id })) });
        expect([posted.status, posted.body.story?.mediaUrl]).toEqual([201, 'https://cdn.example/Mug.jpg']);
        const seen = async () => (await as(kojo).get('/api/stories/feed')).body.groups[0].stories[0].offers.map((o) => [o.name, o.priceGhs, o.state]);
        expect(await seen()).toEqual([['Mug', '45.50', 'READY'], ['Cap', '45.50', 'READY']]);

        await db.businessProduct.update({ where: { id: products[0] }, data: { stockQty: 0 } });
        await db.businessPrice.updateMany({ where: { businessProductId: products[1] }, data: { amountExact: '50' } });
        expect(await seen()).toEqual([['Mug', '45.50', 'SOLD_OUT'], ['Cap', '50.00', 'READY']]);
        await db.businessProduct.delete({ where: { id: products[0] } });
        expect(await seen()).toEqual([['Cap', '50.00', 'READY']]);
        // Saved, twice at once, and listed; it goes with the product.
        expect((await Promise.all([1, 2].map(() => as(kojo).post('/api/bookmarks/products').send({ productId: products[1] })))).map((r) => r.status)).toEqual([200, 200]);
        expect((await as(kojo).get('/api/bookmarks/products')).body.products.map((p) => [p.item.name, p.item.priceGhs])).toEqual([['Cap', '50.00']]);
        await as(owner).delete(`/api/stories/${posted.body.story.id}`);
        expect(await db.storyOffer.count({ where: { productId: products[1] } })).toBe(0);
    });
});
