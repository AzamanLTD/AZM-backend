/**
 * What people are called where others see them, on real PostgreSQL through the
 * real friend and group routes: the chosen name travels beside the handle, a
 * handle nobody chose is not a list to browse, and the names two friends give
 * each other stay with whoever gave them.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__PN_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__PN_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { PrismaClient } = require('@prisma/client');
const { seedUser } = require('./helpers/factories');
const { checkHandle, holdHandle } = require('../services/onboarding/handleService');
const { findCodeOwner } = require('../services/onboarding/referralService');
const { findPeople } = require('../services/people/find');

const DAY = 24 * 60 * 60 * 1000;

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('the names of people (PostgreSQL)', () => {
    const { GroupChatService } = require('../services/groupChatService');
    let db; let app; let me; let ama;

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('groupChatService', new GroupChatService(db, null, null));
        app.use('/api/friends', require('../routes/friendRoutes'));
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
        app.use('/api/users', require('../routes/userRoutes'));
    });
    const clear = () => db.$executeRawUnsafe('TRUNCATE TABLE "User", "PastUsername" RESTART IDENTITY CASCADE');
    beforeEach(async () => {
        await clear();
        me = await seedUser(db, { username: 'kojo', displayName: 'Kojo Mensah' });
        ama = await seedUser(db, { username: 'member_3f9a01b2c4d5', displayName: 'Ama Owusu', azamanId: 'AZM-000012345' });
    });
    afterAll(async () => { await clear(); await db.$disconnect(); });

    const as = (user, method, path, body) => {
        global.__PN_USER__ = { id: user.id, username: user.username, role: 'USER' };
        const call = request(app)[method](path);
        return body ? call.send(body) : call;
    };
    const told = async (user) => (await db.notification.findMany({ where: { userId: user.id } })).map((n) => n.body);
    const friends = (over = {}) => db.friendship.create({ data: { requesterId: me.id, addresseeId: ama.id, status: 'ACCEPTED', ...over } });

    test('a username nobody chose is chosen, and changed once in 30 days', async () => {
        const choose = (user, handle) => as(user, 'put', '/api/users/handle', { handle });
        const refused = async (handle) => { const r = await choose(ama, handle); return [r.status, r.body.code]; };
        expect(await refused('am')).toEqual([400, 'HANDLE_INVALID']);
        expect(await refused('ama owusu')).toEqual([400, 'HANDLE_INVALID']);
        expect(await refused('support')).toEqual([400, 'NAME_RESERVED']);
        expect(await refused('member_000000000000')).toEqual([400, 'HANDLE_INVALID']);
        const taken = await choose(ama, 'KOJO');
        expect(taken.body).toMatchObject({ success: false, code: 'HANDLE_TAKEN', suggestions: expect.arrayContaining(['KOJO_gh']) });

        expect((await choose(ama, ' ama_owusu ')).body).toEqual({ success: true, username: 'ama_owusu' });
        expect((await choose(ama, 'ama_owusu')).body.success).toBe(true); // the answer was lost
        expect((await db.user.findUnique({ where: { id: ama.id } })).username).toBe('ama_owusu');
        expect(await db.pastUsername.count()).toBe(0); // the stand-in was nobody's name

        // The first change is open, the next one waits.
        expect((await as(ama, 'get', '/api/users/handle')).body).toEqual({ success: true, username: 'ama_owusu', chosen: true, mayChangeFrom: null });
        expect((await choose(ama, 'ama_o')).body).toEqual({ success: true, username: 'ama_o' });
        const early = await choose(ama, 'ama_again');
        expect([early.status, early.body.code]).toEqual([409, 'HANDLE_CHANGED_LATELY']);
        expect(early.body.message).toMatch(/You can change it again on \d+ \w+\./);
        const mine = (await as(ama, 'get', '/api/users/handle')).body;
        expect(new Date(mine.mayChangeFrom).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
        expect((await db.user.findUnique({ where: { id: ama.id } })).username).toBe('ama_o');
    });

    test('a name somebody left stays theirs for a while', async () => {
        const choose = (user, handle) => as(user, 'put', '/api/users/handle', { handle });
        const aged = (days) => db.pastUsername.updateMany({ data: { leftAt: new Date(Date.now() - days * DAY) } });
        expect((await choose(me, 'kojo_m')).body.success).toBe(true);

        // Nobody else gets it: not by choosing it, nor at sign-up.
        expect((await choose(ama, 'KOJO')).body.code).toBe('HANDLE_TAKEN');
        expect((await checkHandle(db, 'kojo')).status).toBe('TAKEN');
        expect((await holdHandle(db, 'kojo', 'device-0123456789')).code).toBe('HANDLE_TAKEN');
        // It still leads to them, whole; and so does an invitation with it.
        const find = async (q) => (await as(ama, 'get', `/api/friends/search?q=${q}`)).body.users.map((u) => u.username);
        expect(await find('Kojo')).toEqual(['kojo_m']);
        expect((await findCodeOwner(db, 'KOJO')).id).toBe(me.id);
        const [first] = (await findPeople(db, '@kojo')).people;
        expect(first).toMatchObject({ id: me.id, by: { what: 'OLD_USERNAME', reference: '@kojo' } });

        // They can take it back, and then the other one is kept for them.
        await aged(31);
        expect((await choose(me, 'kojo')).body).toEqual({ success: true, username: 'kojo' });
        expect((await db.pastUsername.findMany()).map((n) => n.name)).toEqual(['kojo_m']);
        expect((await choose(ama, 'kojo_m')).body.code).toBe('HANDLE_TAKEN');

        // After half a year it is free, and whoever takes it has it.
        await aged(181);
        expect((await choose(ama, 'kojo_m')).body.success).toBe(true);
        expect((await findPeople(db, 'kojo_m')).people[0].id).toBe(ama.id);
    });

    test('only the size of the letters changed: nothing is given up', async () => {
        const choose = (handle) => as(me, 'put', '/api/users/handle', { handle });
        expect((await choose('Kojo')).body).toEqual({ success: true, username: 'Kojo' });
        expect((await checkHandle(db, 'kojo')).status).toBe('TAKEN');
        expect((await choose('KoJo')).body.code).toBe('HANDLE_CHANGED_LATELY');
    });

    test('a friend is listed with the chosen name, and a nickname only for whoever gave it', async () => {
        const f = await friends({ localNicknames: { [me.id]: 'Sis' } });
        const [mine] = (await as(me, 'get', '/api/friends')).body.friends;
        expect(mine).toMatchObject({ friendshipId: f.id, nickname: 'Sis', friend: { username: ama.username, displayName: 'Ama Owusu' } });
        const theirs = await as(ama, 'get', '/api/friends');
        expect(theirs.body.friends[0]).toMatchObject({ nickname: null, friend: { displayName: 'Kojo Mensah' } });
        expect(JSON.stringify(theirs.body)).not.toContain('Sis');
        expect((await as(ama, 'get', `/api/friends/${f.id}/profile`)).body.profile.friend.displayName).toBe('Kojo Mensah');
    });

    test('a request, its notice and its answer say the name, and never a nickname', async () => {
        await friends({ requesterId: ama.id, addresseeId: me.id, status: 'REJECTED', localNicknames: { [me.id]: 'Old flame' } });
        const sent = await as(ama, 'post', '/api/friends/request', { addresseeId: me.id });
        expect(sent.status).toBeLessThan(300);
        expect(await told(me)).toEqual(['Ama Owusu wants to be your friend.']);
        const waiting = await as(me, 'get', '/api/friends/requests');
        expect(waiting.body.requests[0].requester.displayName).toBe('Ama Owusu');
        const out = await as(ama, 'get', '/api/friends/requests/sent');
        const yes = await as(me, 'put', `/api/friends/request/${waiting.body.requests[0].id}/accept`);
        expect(yes.status).toBe(200);
        expect(await told(ama)).toEqual(['Kojo Mensah accepted your friend request! You can now chat.']);
        for (const res of [sent, out, yes]) expect(JSON.stringify(res.body)).not.toContain('Old flame');
    });

    test('people search: a handle nobody chose is no list to browse, but a whole one finds its owner', async () => {
        const find = async (q) => (await as(me, 'get', `/api/friends/search?q=${q}`)).body.users.map((u) => u.displayName);
        expect(await find('member')).toEqual([]);
        expect(await find('me')).toEqual([]);
        expect(await find(ama.username)).toEqual(['Ama Owusu']);
        expect(await find(ama.azamanId)).toEqual(['Ama Owusu']);
        await seedUser(db, { username: 'memuna', displayName: 'Memuna' });
        expect(await find('me')).toEqual(['Memuna']);
    });

    test('a group lists its people by name', async () => {
        const g = await db.groupChat.create({ data: { name: 'Family', createdById: me.id } });
        for (const u of [me, ama]) await db.groupMember.create({ data: { groupId: g.id, userId: u.id } });
        const [group] = (await as(me, 'get', '/api/group-chats')).body.groups;
        expect(group.members.map((m) => m.user.displayName).sort()).toEqual(['Ama Owusu', 'Kojo Mensah']);
    });
});
