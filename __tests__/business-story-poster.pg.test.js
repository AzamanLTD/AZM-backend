/**
 * A business's story names the business (real PostgreSQL): the worker who
 * posted it is told to nobody else. And a story that is over takes its file
 * with it, unless something still shows it.
 */
process.env.CLOUDINARY_CLOUD_NAME = 'azm-test';
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn(async () => {}) }));

const { PrismaClient } = require('@prisma/client');
const { deleteFromCloudinary } = require('../services/cloudinaryService');
const StoryService = require('../services/storyService');
const { getBusinessStories } = require('../services/reviewStoryService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('business stories (real PostgreSQL)', () => {
    const TAG = 'poster-user';
    const LOGO = 'https://res.cloudinary.com/azm-test/image/upload/v1/azaman/business/logos/l.png';
    const FILE = (name) => `https://res.cloudinary.com/azm-test/image/upload/v1/azaman/stories/${name}.jpg`;
    let db;
    let svc;
    let told;
    let seq = 0;
    let worker;
    let friend;
    let shops;

    const cleanup = async () => {
        const mine = { userId: { in: (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id) } };
        await db.storyHighlight.deleteMany({ where: mine });
        await db.story.deleteMany({ where: mine });
        await db.businessFollower.deleteMany({ where: { customerId: mine.userId } });
        await db.businessProfile.deleteMany({ where: mine });
        await db.friendship.deleteMany({ where: { requesterId: mine.userId } });
        await db.user.deleteMany({ where: { id: mine.userId } });
    };
    const person = () => { seq += 1; return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x', profilePictureUrl: FILE('face') } }); };
    const story = (over = {}) => db.story.create({ data: { userId: worker.id, mediaUrl: FILE('x'), expiresAt: new Date(Date.now() + 3_600_000), ...over } });

    beforeAll(() => { db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL }); });
    beforeEach(async () => {
        await cleanup();
        deleteFromCloudinary.mockClear();
        told = [];
        svc = new StoryService({ to: (room) => ({ emit: (event, body) => told.push({ room, event, body }) }) }, db);
        worker = await person();
        friend = await person();
        await db.friendship.create({ data: { requesterId: worker.id, addresseeId: friend.id, status: 'ACCEPTED' } });
        shops = [];
        for (let i = 0; i < 2; i += 1) {
            const owner = await person();
            shops.push(await db.businessProfile.create({ data: { userId: owner.id, bizId: `BIZ-POSTER-${owner.id}`, businessName: `Shop ${i}`, category: 'RETAIL', logoUrl: LOGO } }));
            await db.businessFollower.create({ data: { customerId: friend.id, businessProfileId: shops[i].id } });
        }
    });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    it('reserves the last place once and releases it without exposing attendee identities', async () => {
        const { respond } = require('../services/stayEventRsvp');
        const { forPost } = require('../services/stayEventDates');
        const linkedBizId = shops[0].id;
        await db.businessProfile.update({ where: { id: linkedBizId }, data: { category: 'HOSPITALITY' } });
        const input = { linkedBizId, file: {} };
        const body = { caption: 'Jazz #event', eventStartsAt: new Date(Date.now() + 60000).toISOString(),
            eventEndsAt: new Date(Date.now() + 3600000).toISOString() };
        for (const eventCapacity of [0, '01', '1.5', [], false, 100001]) {
            await expect(forPost(db, { ...body, eventCapacity }, input)).rejects.toMatchObject({ code: 'EVENT_CAPACITY' });
        }
        const event = await forPost(db, { ...body, eventCapacity: '1' }, input);
        const { id } = await svc.create({ authorId: worker.id, mediaUrl: FILE('show'), caption: body.caption, linkedBizId, event });
        const ids = [friend.id, (await person()).id];
        const peer = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
        try {
            const results = await Promise.allSettled(ids.map((userId, i) => respond(i ? peer : db, id, userId, { going: true })));
            const winner = results.findIndex(r => r.status === 'fulfilled');
            expect(winner).toBeGreaterThanOrEqual(0);
            expect(results[1 - winner].reason).toMatchObject({ status: 409, code: 'EVENT_FULL' });
            expect(await respond(db, id, ids[winner], { going: true })).toEqual({
                storyId: String(id), capacity: 1, attending: 1, going: true,
            });
            expect(await respond(peer, id, ids[1 - winner])).toMatchObject({ attending: 1, going: false });
            for (let i = 0; i < 2; i++) {
                expect(await respond(db, id, ids[winner], { going: false })).toMatchObject({ attending: 0, going: false });
            }
            expect(await respond(peer, id, ids[1 - winner], { going: true })).toMatchObject({ attending: 1 });
            await db.story.update({ where: { id }, data: { eventStartsAt: new Date(Date.now() - 5000) } });
            await expect(respond(db, id, ids[winner], { going: true })).rejects.toMatchObject({ code: 'RSVP_CLOSED' });
            await db.story.update({ where: { id }, data: { hiddenAt: new Date() } });
            await expect(respond(db, id, ids[winner])).rejects.toMatchObject({ status: 404 });
            await db.story.delete({ where: { id } });
            expect(await db.stayEventRsvp.count({ where: { storyId: id } })).toBe(0);
        } finally { await peer.$disconnect(); }
    });

    it('rejects non-events and non-boolean responses', async () => {
        const { respond } = require('../services/stayEventRsvp');
        const { id } = await story();
        await expect(respond(db, id, friend.id, { going: 'false' })).rejects.toMatchObject({ status: 400 });
        await expect(respond(db, id, friend.id, { going: true })).rejects.toMatchObject({ status: 404 });
    });

    it('keeps a scheduled hotel event visible to followers through its end and respects moderation', async () => {
        const { forPost } = require('../services/stayEventDates');
        const linkedBizId = shops[0].id;
        const input = { linkedBizId, file: {} };
        const at = days => new Date(Date.now() + days * 86400000).toISOString();
        const body = { caption: 'Jazz #event', eventStartsAt: at(7), eventEndsAt: at(8) };
        expect(await forPost(db, {}, input)).toBeNull();
        await expect(forPost(db, body, input)).rejects.toMatchObject({ code: 'EVENT_HOTEL' });
        await db.businessProfile.update({ where: { id: linkedBizId }, data: { category: 'HOSPITALITY' } });
        for (const patch of [{ eventEndsAt: at(6) }, { eventStartsAt: at(-1) }, { eventEndsAt: at(366) },
            { eventStartsAt: '2027-02-30T12:00:00Z' }, { eventEndsAt: null }, { caption: '#events' }]) {
            await expect(forPost(db, { ...body, ...patch }, input)).rejects.toMatchObject({ status: 400 });
        }
        await expect(forPost(db, body, { ...input, offers: [{}] })).rejects.toMatchObject({ code: 'EVENT_FORMAT' });
        expect(await forPost(db, body, input)).not.toHaveProperty('eventLocation');
        await expect(forPost(db, { caption: '#event', eventLocation: 'Lobby' }, input)).rejects.toMatchObject({ code: 'EVENT_FORMAT' });
        for (const eventLocation of [null, 2, ['Lobby'], '   ', 'a'.repeat(121), 'Hall\nWest', 'Lobby\r', 'A\u2028B']) {
            await expect(forPost(db, { ...body, eventLocation }, input)).rejects.toMatchObject({ code: 'EVENT_LOCATION' });
        }
        const venue = 'Accra '.padEnd(120, 'A');
        const event = await forPost(db, { ...body, eventLocation: '  ' + venue + '  ' }, input);
        expect(event.eventLocation).toBe(venue);
        const row = await svc.create({ authorId: worker.id, mediaUrl: FILE('event'), caption: body.caption, linkedBizId, event });
        const load = () => getBusinessStories(db, { businessProfileId: linkedBizId, viewerId: friend.id });
        expect(await load()).toEqual([expect.objectContaining({ ...event, expiresAt: event.eventEndsAt })]);
        const byCode = code => getBusinessStories(db, { businessProfileId: code, viewerId: friend.id });
        expect(await byCode(shops[0].bizId)).toEqual(await load());
        expect(await byCode(shops[1].bizId)).toEqual([]);
        const feed = await svc.getFeed(friend.id);
        expect(feed.some(g => g.stories.some(s => s.id === row.id))).toBe(true);
        expect(feed.flatMap(g => g.stories).find(s => s.id === row.id)).toMatchObject(event);
        await db.story.update({ where: { id: row.id }, data: { hiddenAt: new Date() } });
        expect(await load()).toEqual([]);
    });

    it('the feed shows each shop by itself and the friend\'s own story apart, and names no worker', async () => {
        const [a, b, own] = [await story({ businessProfileId: shops[0].id }), await story({ businessProfileId: shops[1].id }), await story()];
        const groups = await svc.getFeed(friend.id);
        const of = (id) => groups.find((g) => g.stories.some((s) => s.id === id));
        for (const [posted, shop] of [[a, shops[0]], [b, shops[1]]]) {
            const group = of(posted.id);
            expect(group.stories).toHaveLength(1);
            expect(group.author).toEqual({ id: null, username: shop.businessName, profilePictureUrl: LOGO });
            expect([group.isBusiness, group.business.id]).toEqual([true, shop.id]);
            expect(JSON.stringify(group)).not.toContain(worker.username);
            // The installed app needs a whole number here, and offers nothing about a person below 1.
            expect(Number.isInteger(group.authorId) && group.authorId < 0).toBe(true);
        }
        expect(of(a.id).authorId).not.toBe(of(b.id).authorId);
        expect(of(own.id)).toMatchObject({ authorId: worker.id, author: { username: worker.username }, isBusiness: false });
    });

    it('the worker still finds what they posted among their own, where they can delete it', async () => {
        const posted = await story({ businessProfileId: shops[0].id });
        expect((await svc.getFeed(worker.id))[0]).toMatchObject({ authorId: worker.id, stories: [{ id: posted.id }] });
    });

    it('the shop\'s own page names the shop, and the worker only to that worker', async () => {
        await story({ businessProfileId: shops[0].id });
        const [seen] = await getBusinessStories(db, { businessProfileId: shops[0].id, viewerId: friend.id });
        expect([seen.userId, seen.user]).toEqual([null, { id: null, username: 'Shop 0', profilePictureUrl: LOGO }]);
        expect((await getBusinessStories(db, { businessProfileId: shops[0].id, viewerId: worker.id }))[0].userId).toBe(worker.id);
    });

    it('neither a new nor a deleted shop story tells who posted it', async () => {
        const posted = await svc.create({ authorId: worker.id, mediaUrl: FILE('n'), linkedBizId: shops[0].id });
        await svc.remove(posted.id, worker.id);
        const others = told.filter((t) => t.room !== `user_${worker.id}`);
        expect(others.map((t) => t.event)).toEqual(expect.arrayContaining(['new_story', 'story_deleted']));
        expect(others.filter((t) => t.body.authorId !== null)).toEqual([]);
        const own = await svc.create({ authorId: worker.id, mediaUrl: FILE('n') });
        expect(told.at(-1).body).toMatchObject({ storyId: own.id, authorId: worker.id });
    });

    it('stories that are over go with their files; what a highlight or a live story still shows stays', async () => {
        const over = { expiresAt: new Date(Date.now() - 1000) };
        await story({ ...over, mediaUrl: FILE('gone') });
        await story({ ...over, mediaUrl: FILE('again') });
        await story({ mediaUrl: FILE('again') });
        const kept = await story({ ...over, mediaUrl: FILE('kept') });
        await db.storyHighlight.create({ data: { userId: worker.id, title: 'Kept', items: { create: [{ storyId: kept.id, mediaUrl: kept.mediaUrl }] } } });
        await story({ ...over, mediaUrl: LOGO }); // a logo belongs to the shop, not to the story
        const live = await story();
        expect((await svc.expireOldStories()).count).toBeGreaterThanOrEqual(4);
        expect(deleteFromCloudinary.mock.calls.map(([id]) => id)).toEqual(['azaman/stories/gone']);
        expect((await db.story.findMany({ where: { userId: worker.id }, orderBy: { id: 'asc' } })).map((s) => s.mediaUrl)).toEqual([FILE('again'), live.mediaUrl]);
    });
});
