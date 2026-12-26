'use strict';

/**
 * A shop's news on real PostgreSQL through the real routes: who gets it, what
 * it says, who can stop it, and that "sent to" is what was really stored.
 */
const { rideWorld } = require('./helpers/ride');
const NotificationService = require('../services/notificationService');
const { kindOf } = require('../services/notificationChoices');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('news of a shop (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let ama; let kofi; let told;
    beforeAll(async () => {
        await w.start();
        w.app.use('/api/follows', (req, _res, next) => { req.prisma = w.db; next(); }, require('../routes/followRoutes'));
    }, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        told = [];
        const real = new NotificationService(w.db, { to: (room) => ({ emit: (event, payload) => told.push({ room, event, payload }) }) });
        w.app.set('notificationService', real);
        ({ owner, biz } = await w.company('Volta Foods'));
        [ama, kofi] = [await w.person(), await w.person()];
        for (const person of [ama, kofi]) expect((await w.post(person, '/api/follows', { businessProfileId: biz.id })).status).toBe(201);
    });
    const send = (body, by = owner) => w.post(by, '/marketing/broadcast', body);
    const noticesOf = (person) => w.db.notification.findMany({ where: { userId: person.id } });
    const until = async (test) => { for (let i = 0; i < 100 && !test(); i += 1) await new Promise((r) => { setTimeout(r, 20); }); };

    test('it is in every follower\'s notices, under the shop\'s own name, and opens the shop', async () => {
        const stranger = await w.person();
        const res = await send({ title: 'Azaman security', message: ' Jollof on Friday ' });
        expect([res.status, res.body.sentTo]).toEqual([200, 2]);
        const [notice] = await noticesOf(ama);
        expect(notice).toMatchObject({
            title: 'Volta Foods: Azaman security', body: 'Jollof on Friday', category: 'STOREFRONT',
            actionPayload: { type: 'STORE_NEWS', action: 'OPEN_MARKETPLACE', businessProfileId: biz.id, route: `/storefront/${biz.id}` },
        });
        expect(await noticesOf(kofi)).toHaveLength(1);
        expect(await noticesOf(stranger)).toEqual([]);
        await until(() => told.length === 2);
        expect(told.map((t) => t.room).sort()).toEqual([`user_${ama.id}`, `user_${kofi.id}`].sort());
        // A push of it is held back by the switch for news and offers.
        expect(kindOf(notice.category, notice.actionPayload)).toBe('news');
    });

    test('one shop can be stopped and still followed, and heard again', async () => {
        const news = (person, wanted) => w.put(person, `/api/follows/${biz.id}/news`, { wanted });
        const check = async (person) => (await w.get(person, `/api/follows/check/${biz.id}`)).body;
        expect(await check(ama)).toMatchObject({ isFollowing: true, news: true });
        expect((await news(ama, false)).body).toEqual({ success: true, news: false });
        expect(await check(ama)).toMatchObject({ isFollowing: true, news: false, followerCount: 2 });
        expect((await send({ message: 'one' })).body.sentTo).toBe(1);
        expect(await noticesOf(ama)).toEqual([]);
        await news(ama, true);
        expect((await send({ message: 'two' })).body.sentTo).toBe(2);
        expect(await noticesOf(ama)).toHaveLength(1);

        const stranger = await w.person();
        expect((await news(stranger, false)).status).toBe(404);
        expect(await check(stranger)).toMatchObject({ isFollowing: false, news: null });
        expect((await news(ama, 'no')).status).toBe(400);
    });

    test('nobody who blocked the owner or closed their account is written to', async () => {
        await w.db.userBlock.create({ data: { blockerId: ama.id, blockedId: owner.id } });
        await w.db.user.update({ where: { id: kofi.id }, data: { isDeleted: true } });
        expect((await send({ message: 'hello' })).body.sentTo).toBe(0);
        expect(await w.db.notification.count({ where: { userId: { in: [ama.id, kofi.id] } } })).toBe(0);
    });

    test('three a week, and the fourth writes nothing', async () => {
        for (const n of [1, 2, 3]) expect((await send({ message: `news ${n}` })).status).toBe(200);
        expect((await send({ message: 'news 4' })).status).toBe(429);
        expect(await noticesOf(ama)).toHaveLength(3);
        const history = (await w.get(owner, '/marketing/broadcast/history')).body;
        expect(history.total).toBe(3);
        expect(history.broadcasts[0]).toMatchObject({ title: null, message: 'news 3', recipientCount: 2 });
        expect(history).toMatchObject({ perWeek: 3, leftThisWeek: 0 });
        const first = history.broadcasts[2].sentAt;
        expect(Date.parse(history.nextAt) - Date.parse(first)).toBe(7 * 86400000);
        // The next week it may again.
        await w.db.auditLog.updateMany({ where: { action: 'FOLLOWERS_BROADCAST', targetId: biz.id }, data: { createdAt: new Date(Date.now() - 8 * 86400000) } });
        expect((await send({ message: 'news 5' })).status).toBe(200);
    });

    test('the same words twice in a row go out once', async () => {
        const both = await Promise.all([send({ message: 'Open till ten' }), send({ message: 'Open till ten' })]);
        expect(both.map((r) => [r.status, r.body.sentTo])).toEqual([[200, 2], [200, 2]]);
        expect(await noticesOf(ama)).toHaveLength(1);
        expect((await w.get(owner, '/marketing/broadcast/history')).body).toMatchObject({ total: 1, leftThisWeek: 2, nextAt: null });
        expect((await send({ title: 'Tonight', message: 'Open till ten' })).body.sentTo).toBe(2);
        expect(await noticesOf(ama)).toHaveLength(2);
        // A day later the same words are new again.
        await w.db.auditLog.updateMany({ where: { action: 'FOLLOWERS_BROADCAST', targetId: biz.id }, data: { createdAt: new Date(Date.now() - 86400000) } });
        expect((await send({ message: 'Open till ten' })).status).toBe(200);
        expect(await noticesOf(ama)).toHaveLength(3);
    });

    test('the shop knows how many want its news', async () => {
        await w.put(ama, `/api/follows/${biz.id}/news`, { wanted: false });
        expect((await w.get(owner, '/marketing/followers')).body.data).toEqual({ total: 2, wantNews: 1, newThisMonth: 2 });
    });

    test('a suspended or paused store does not send, nor somebody without the right', async () => {
        const clerk = await w.staff(biz, ['orders.view']);
        expect((await send({ message: 'hi' }, clerk)).status).toBe(403);
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: true } });
        expect((await send({ message: 'hi' })).status).toBe(409);
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: false, isSuspended: true } });
        expect((await send({ message: 'hi' })).status).toBeGreaterThanOrEqual(400);
        expect(await noticesOf(ama)).toEqual([]);
        expect(await w.db.auditLog.count({ where: { action: 'FOLLOWERS_BROADCAST', targetId: biz.id } })).toBe(0);
    });
});
