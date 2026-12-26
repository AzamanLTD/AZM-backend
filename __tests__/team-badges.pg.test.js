/**
 * The Admin and Dev badges on real PostgreSQL, through the real routes and
 * socket services (only sign-in is stood in for, and the push sender is
 * recorded instead of sent).
 *
 * WHAT THIS PROVES
 *   • every chat and people list carries the person's badge: an admin shows
 *     ADMIN, a given developer DEV, and everyone else, a suspended admin
 *     included, null;
 *   • the live copy of a message carries the same badge as the stored one;
 *   • Azaman ID lookup and contact matching send no role, email or user id;
 *   • staff give and remove the team role DEV by email or Azaman ID; repeats, also
 *     at the same moment, change nothing and are not recorded again; an
 *     unknown, closed or suspended account is refused and nothing is stored;
 *   • giving it changes no account role.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__TB_USER__; if (req.user) require('./helpers/adminProof').proved(req); next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__TB_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[team-badges] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('team badges (real PostgreSQL)', () => {
    const { protect } = require('../middleware/authMiddleware');
    const { GroupChatService } = require('../services/groupChatService');
    const FriendSocketService = require('../services/friendSocketService');
    const GroupChatSocketService = require('../services/groupChatSocketService');
    const identity = require('../controllers/identityController');
    const { hashPhone } = require('../services/identity/phoneHash');
    const USER = 'teambadge';
    // What each person shows to others.
    const SHOWN = { admin: 'ADMIN', dev: 'DEV', both: 'ADMIN', plain: null, banned: null };
    let db;
    let app;
    let io;
    let emitted;
    let seq = 0;

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        const target = () => ({ to: target, except: target, emit: (event, payload) => emitted.push({ event, payload }) });
        io = { to: target, in: () => ({ allSockets: async () => new Set(['s']) }) };
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('socketio', io);
        app.set('groupChatService', new GroupChatService(db, io, { sendNotification: async () => {} }));
        app.use('/api/friends', require('../routes/friendRoutes'));
        app.use('/api/contacts', require('../routes/contactRoutes'));
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
        app.use('/api/messages', require('../routes/messageActionRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
        app.get('/api/users/lookup/:azamanId', protect, identity.lookup);
        app.post('/api/users/discover', protect, identity.discover);
    });

    async function cleanup() {
        const ids = (await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } })).map((u) => u.id);
        if (ids.length) {
            const mine = { in: ids };
            await db.auditLog.deleteMany({ where: { actorId: mine } });
            await db.notification.deleteMany({ where: { userId: mine } });
            await db.groupChat.deleteMany({ where: { createdById: mine } });
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: mine }, { addresseeId: mine }] } });
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => { await cleanup(); emitted = []; });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function seedUser(tag, over = {}) {
        seq += 1;
        const phone = `+2332400${String(10000 + seq)}`;
        const user = await db.user.create({
            data: {
                username: `${USER}_${tag}${seq}`, email: `${USER}-${tag}${seq}@t.test`, password: 'x',
                azamanId: `AZM-${String(600000000 + (Date.now() % 1000000) * 100 + seq)}`,
                phoneNumber: phone, phoneVerified: true, discoverable: true, phoneHash: hashPhone(phone), ...over,
            },
        });
        return { ...user, phone };
    }

    /** Me, and one friend of each kind. */
    async function world() {
        const me = await seedUser('me');
        const people = {
            admin: await seedUser('admin', { role: 'ADMIN' }),
            dev: await seedUser('dev'),
            both: await seedUser('both', { role: 'ADMIN' }),
            plain: await seedUser('plain'),
            banned: await seedUser('banned', { role: 'ADMIN', banStatus: 'BANNED_INDEF' }),
        };
        for (const who of ['dev', 'both', 'banned']) await db.azamanTeamRole.create({ data: { userId: people[who].id, role: 'DEV' } });
        const friendships = {};
        for (const [who, user] of Object.entries(people)) {
            friendships[who] = await db.friendship.create({ data: { requesterId: user.id, addresseeId: me.id, status: 'ACCEPTED' } });
        }
        return { me, people, friendships };
    }
    const as = async (user, method, path, body) => {
        global.__TB_USER__ = { id: user.id, username: user.username, role: user.role };
        return request(app)[method](path).send(body);
    };
    const get = async (user, path) => {
        const res = await as(user, 'get', path);
        expect([path, res.status]).toEqual([path, 200]);
        return res.body;
    };
    /** { kind: badge }, from rows that each name one of the people. */
    const byKind = (people, rows, idOf, badgeOf) => Object.fromEntries(Object.entries(people)
        .map(([who, user]) => [who, badgeOf(rows.find((r) => String(idOf(r)) === String(user.id)))]));

    test('friends, chat lists, search, contacts, lookup and profiles', async () => {
        const { me, people, friendships } = await world();
        const all = Object.values(people);
        const shown = (rows, idOf, badgeOf = (r) => r.teamBadge) => expect(byKind(people, rows, idOf, badgeOf)).toEqual(SHOWN);

        shown((await get(me, '/api/friends')).friends, (r) => r.friend.id, (r) => r.friend.teamBadge);
        shown((await get(me, '/api/friends/chat/conversations')).chats, (r) => r.contactId);
        shown((await get(me, `/api/friends/search?q=${USER}`)).users, (r) => r.id);
        shown((await get(me, '/api/contacts/recent')).recent, (r) => r.userId);

        const { matches } = (await as(me, 'post', '/api/users/discover', { phones: all.map((p) => p.phone) })).body.data;
        shown(matches, (r) => all.find((p) => p.azamanId === r.azamanId).id);
        for (const match of matches) for (const field of ['id', 'role', 'email']) expect(match).not.toHaveProperty(field);
        shown((await as(me, 'post', '/api/contacts/sync', { hashedPhones: all.map((p) => hashPhone(p.phone)) })).body.matches, (r) => r.id);

        for (const [who, user] of Object.entries(people)) {
            const chat = `/api/friends/chat/${friendships[who].id}`;
            const seen = {
                lookup: (await get(me, `/api/users/lookup/${user.azamanId}`)).data.user,
                publicProfile: (await get(me, `/api/friends/profile/${user.id}`)).profile,
                chatProfile: (await get(me, `/api/friends/${friendships[who].id}/profile`)).profile.friend,
                header: (await get(me, `${chat}/messages`)).friend,
                info: (await get(me, `${chat}/info`)).conversation.friend,
                start: (await as(me, 'post', '/api/friends/chat/start', { azamanId: user.username })).body,
            };
            expect([who, Object.entries(seen).map(([k, p]) => [k, p.teamBadge])])
                .toEqual([who, Object.keys(seen).map((k) => [k, SHOWN[who]])]);
            expect(Object.keys(seen.lookup).sort()).toEqual(['avatar', 'azamanId', 'displayName', 'teamBadge']);
            for (const answer of [seen.publicProfile, seen.header, seen.info, seen.start]) expect(answer).not.toHaveProperty('role');
            expect(JSON.stringify(seen)).not.toContain('@t.test');
        }
    });

    test('friend requests, both ways, and their live copies', async () => {
        const me = await seedUser('me');
        const admin = await seedUser('admin', { role: 'ADMIN' });
        const live = (event) => emitted.find((e) => e.event === event).payload;

        const received = await as(admin, 'post', '/api/friends/request', { addresseeId: me.id });
        expect(received.status).toBe(201);
        expect(live('friend_request_received').requester.teamBadge).toBe('ADMIN');
        expect((await get(me, '/api/friends/requests')).requests[0].requester.teamBadge).toBe('ADMIN');
        await db.friendship.delete({ where: { id: received.body.friendship.id } });

        const sent = await as(me, 'post', '/api/friends/request', { addresseeId: admin.id });
        expect((await get(me, '/api/friends/requests/sent')).requests[0].addressee.teamBadge).toBe('ADMIN');
        await as(admin, 'put', `/api/friends/request/${sent.body.friendship.id}/accept`);
        expect(live('friend_request_accepted').friend.teamBadge).toBe('ADMIN');
    });

    const fire = async (Service, event, user, body) => {
        const handlers = {};
        const errors = [];
        new Service(io, db).registerHandlers({
            id: 's', user: { id: user.id }, rooms: new Set(), join: () => {},
            on: (e, fn) => { handlers[e] = fn; }, emit: (e, payload) => { if (/error/.test(e)) errors.push([e, payload]); },
        });
        await handlers[event](body);
        expect(errors).toEqual([]);
    };

    test('direct messages: stored, live, searched and forwarded', async () => {
        const { me, people, friendships } = await world();
        for (const [who, user] of Object.entries(people)) {
            const friendshipId = friendships[who].id;
            const chat = `/api/friends/chat/${friendshipId}/messages`;
            emitted = [];
            const first = await as(user, 'post', chat, { content: `badge ${who}`, localId: 'k' });
            const repeat = await as(user, 'post', chat, { content: `badge ${who}`, localId: 'k' });
            expect([first, repeat].map((r) => r.body.message.sender.teamBadge)).toEqual([SHOWN[who], SHOWN[who]]);
            await fire(FriendSocketService, 'send_friend_message', user, { friendshipId, content: 'one' });
            await fire(FriendSocketService, 'send_friend_message_v2', user, { friendshipId, content: 'two', localId: 'v2' });
            const forwarded = await as(user, 'post', '/api/messages/forward', {
                messageId: first.body.message.id, fromContext: 'friend', toContext: 'friend', toConversationId: friendshipId,
            });
            expect([forwarded.status, forwarded.body.data.sender.teamBadge]).toEqual([200, SHOWN[who]]);

            const live = emitted.filter((e) => /friend_message$/.test(e.event)).map((e) => e.payload);
            expect(new Set(live.map((m) => m.id)).size).toBe(4);
            for (const m of live) expect(m.sender ? m.sender.teamBadge : m.senderTeamBadge).toBe(SHOWN[who]);
            const { messages } = await get(me, chat);
            expect(messages.map((m) => m.sender.teamBadge)).toEqual(Array(4).fill(SHOWN[who]));
        }
        const found = (await as(me, 'post', '/api/messages/search', { query: 'badge ', context: 'direct' })).body.data;
        expect(byKind(people, found, (r) => r.senderId, (r) => r.senderTeamBadge)).toEqual(SHOWN);
    });

    test('groups: members, messages, live copies and search', async () => {
        const { me, people } = await world();
        const made = await as(me, 'post', '/api/group-chats', { name: 'Badges', initialMemberIds: Object.values(people).map((p) => p.id) });
        expect(made.status).toBe(201);
        const { id } = made.body.group;
        const members = (group) => byKind(people, group.members, (m) => m.userId, (m) => m.user.teamBadge);
        expect(members(made.body.group)).toEqual(SHOWN);
        expect(members((await get(me, '/api/group-chats')).groups[0])).toEqual(SHOWN);
        expect(members((await get(me, `/api/group-chats/${id}`)).group)).toEqual(SHOWN);

        emitted = [];
        for (const user of Object.values(people)) {
            await as(user, 'post', `/api/group-chats/${id}/messages`, { content: 'badge over HTTP' });
            await fire(GroupChatSocketService, 'send_group_message', user, { groupId: id, content: 'badge over the socket', localId: 'g' });
        }
        const live = emitted.filter((e) => e.event === 'new_group_message').map((e) => e.payload);
        expect(live).toHaveLength(10);
        expect(byKind(people, live.filter((m) => m.sender), (m) => m.senderId, (m) => m.sender.teamBadge)).toEqual(SHOWN);
        expect(byKind(people, live.filter((m) => !m.sender), (m) => m.senderId, (m) => m.senderTeamBadge)).toEqual(SHOWN);

        for (const list of ['messages', 'messages-v2']) {
            const { messages } = await get(me, `/api/group-chats/${id}/${list}`);
            expect(byKind(people, messages, (m) => m.senderId, (m) => m.sender.teamBadge)).toEqual(SHOWN);
        }
        const found = (await as(me, 'post', '/api/messages/search', { query: 'badge', context: 'group' })).body.data;
        expect(byKind(people, found, (r) => r.senderId, (r) => r.senderTeamBadge)).toEqual(SHOWN);
    });

    test('staff look a person up, give, list and remove; repeats are not recorded twice', async () => {
        const staff = await seedUser('staff', { role: 'ADMIN' });
        const dev = await seedUser('dev');
        const team = (method, path = '', body = undefined) => as(staff, method, `/api/admin/team${path}`, body);
        // Other suites hand out the same low user ids again; only rows since this person joined are theirs.
        const log = async () => (await db.auditLog.findMany({ where: { actorId: staff.id, createdAt: { gte: staff.createdAt } }, orderBy: { createdAt: 'asc' } }))
            .map((r) => [r.action, r.targetId]);

        const found = await team('post', '/find', { email: ` ${dev.email.toUpperCase()} ` });
        expect(found.body).toMatchObject({ success: true, roles: [], person: { id: dev.id, azamanId: dev.azamanId, username: dev.username } });
        expect(await db.azamanTeamRole.count({ where: { userId: dev.id } })).toBe(0);

        const atOnce = await Promise.all([1, 2, 3].map(() => team('post', '/roles', { email: dev.email, role: 'DEV' })));
        expect(atOnce.map((r) => r.status).sort()).toEqual([200, 200, 201]);
        const again = await team('post', '/roles', { azamanId: dev.azamanId.toLowerCase(), role: 'DEV' });
        expect([again.status, again.body]).toMatchObject([200, { given: false, member: { teamBadge: 'DEV', user: { id: dev.id }, roles: [{ role: 'DEV', givenBy: { id: staff.id } }] } }]);
        expect(await log()).toEqual([['GIVE_TEAM_ROLE', String(dev.id)]]);
        expect((await db.user.findUnique({ where: { id: dev.id } })).role).toBe('USER');

        const list = (await team('get')).body;
        expect(list.members.find((m) => m.user.id === dev.id)).toMatchObject({ teamBadge: 'DEV', roles: [{ role: 'DEV', givenAt: expect.any(String), givenBy: { username: staff.username } }] });
        expect((await team('post', '/find', { email: dev.email })).body.roles).toEqual(['DEV']);
        expect(list.admins.find((a) => a.user.id === staff.id)).toMatchObject({ teamBadge: 'ADMIN' });
        expect(JSON.stringify(list)).not.toContain('@t.test');

        const removals = [];
        for (let i = 0; i < 2; i += 1) removals.push((await team('delete', `/${dev.id}/roles/DEV`)).body);
        expect(removals).toEqual([{ success: true, removed: true }, { success: true, removed: false }]);
        expect(await log()).toEqual([['GIVE_TEAM_ROLE', String(dev.id)], ['REMOVE_TEAM_ROLE', String(dev.id)]]);
        expect(await db.azamanTeamRole.count({ where: { userId: dev.id } })).toBe(0);
        expect((await team('delete', '/abc/roles/DEV')).status).toBe(400);
    });

    test('someone who has not joined, has left or is suspended is refused and nothing is stored', async () => {
        const staff = await seedUser('staff', { role: 'ADMIN' });
        const left = await seedUser('left', { isDeleted: true });
        const banned = await seedUser('banned', { banStatus: 'BANNED_1W' });
        const before = await db.azamanTeamRole.count();
        for (const [by, status, code] of [
            [{ email: `${USER}-nobody@t.test` }, 404, 'ACCOUNT_NOT_FOUND'], [{ email: left.email }, 404, 'ACCOUNT_NOT_FOUND'],
            [{ azamanId: 'AZM-000000000' }, 404, 'ACCOUNT_NOT_FOUND'], [{ azamanId: banned.azamanId }, 409, 'ACCOUNT_NOT_ACTIVE'],
        ]) {
            const res = await as(staff, 'post', '/api/admin/team/roles', { ...by, role: 'DEV' });
            expect([res.status, res.body.code]).toEqual([status, code]);
        }
        expect(await db.azamanTeamRole.count()).toBe(before);
        expect(await db.auditLog.count({ where: { actorId: staff.id, createdAt: { gte: staff.createdAt } } })).toBe(0);
    });
});
