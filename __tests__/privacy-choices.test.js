// =============================================================================
// Privacy choices: who sees that a person is online or has read a message, who
// may ask to be their friend, add them to a group or see their stories.
//
// The real controllers, services and socket handlers run over an in-memory store
// that knows the columns of schema.prisma. The migration runs, exactly as
// written, on an in-memory PostgreSQL engine at the end.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-privacy-choices';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../middleware/authMiddleware.js', () => {
    const protect = (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); };
    return { protect, protectActive: protect, adminOnly: (_req, _res, next) => next() };
});

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createStore, SCHEMA } = require('../test-support/storeRewardsPrismaStub');
const privacy = require('../services/privacyChoices');
const users = require('../controllers/userController');
const dms = require('../controllers/directMessageController');
const friends = require('../controllers/friendController');
const groupCtrl = require('../controllers/groupChatController');
const FriendSocketService = require('../services/friendSocketService');
const ChatSocketService = require('../services/chatSocketService');
const { GroupChatService } = require('../services/groupChatService');
const { GroupJoinRequestService } = require('../services/groups/groupJoinRequest.service');
const { markGroupRead, listGroupReads } = require('../services/groupReadCursorService');
const StoryService = require('../services/storyService');
const { getHighlight } = require('../services/storyHighlightService');
const { STATEMENTS } = require('../services/accountDeletion/erasurePlan');

const AMA = 1;
const KOJO = 2; // Ama's friend
const ESI = 3; // Ama's friend, and Yaw's
const YAW = 4; // not Ama's friend; Esi is a friend of both
const KOFI = 5; // knows nobody
const PAST = new Date('2026-12-24T10:00:00Z');
const LATER = new Date(Date.now() + 3_600_000);

function world(choices = {}, { blocks = [] } = {}) {
    const person = (id) => ({ id, username: `user${id}`, displayName: null, profilePictureUrl: null, isDeleted: false, isOnline: true, lastSeenAt: PAST, fcmToken: null, createdAt: PAST });
    const friendship = (id, requesterId, addresseeId) => ({ id, requesterId, addresseeId, status: 'ACCEPTED', localNicknames: null, createdAt: PAST, updatedAt: PAST });
    const message = (id, senderId, receiverId) => ({
        id, friendshipId: 'f-kojo', senderId, receiverId, content: id, messageType: 'TEXT', status: 'read', isRead: true,
        deletedAt: null, expiresAt: null, createdAt: PAST, isStarred: false, isPinned: false,
    });
    const story = (id, userId, businessProfileId = null) => ({ id, userId, businessProfileId, mediaUrl: `https://media.example/${id}`, caption: null, createdAt: PAST, expiresAt: LATER, boostAzmSpent: 0 });
    const db = createStore({
        user: [AMA, KOJO, ESI, YAW, KOFI].map(person),
        privacyChoice: Object.entries(choices).map(([userId, c]) => ({ ...privacy.DEFAULTS, ...c, userId: Number(userId) })),
        userBlock: blocks.map(([blockerId, blockedId], i) => ({ id: `b${i}`, blockerId, blockedId, createdAt: PAST })),
        friendship: [friendship('f-kojo', KOJO, AMA), friendship('f-esi', AMA, ESI), friendship('f-yaw', YAW, ESI)],
        directMessage: [message('mine', AMA, KOJO), { ...message('theirs', KOJO, AMA), isRead: false, status: 'sent' }],
        groupChat: [{ id: 'g', name: 'Class of 08', createdById: AMA, susuGroupId: null }],
        groupMember: [
            { id: 'm1', groupId: 'g', userId: AMA, role: 'ADMIN', removedAt: null }, { id: 'm2', groupId: 'g', userId: KOJO, role: 'MEMBER', removedAt: null },
            { id: 'm3', groupId: 'g', userId: ESI, role: 'MEMBER', removedAt: null },
        ],
        groupMessage: [{ id: 'gm', groupId: 'g', senderId: ESI, type: 'TEXT', content: 'hi', createdAt: PAST }],
        story: [story(10, KOJO), story(11, KOJO, 'shop'), story(12, ESI)],
        storyHighlight: [{ id: 'h', userId: KOJO, title: 'Accra', createdAt: PAST }],
    });
    const emitted = [];
    const channel = (rooms, except = []) => ({
        to: (r) => channel(rooms.concat(r), except), except: (r) => channel(rooms, except.concat(r)),
        emit: (event, payload) => emitted.push({ rooms, except, event, payload }),
    });
    const io = { ...channel([]), in: () => ({ allSockets: async () => new Set() }) };
    return { db, io, emitted, channel };
}

async function call(handler, w, { body = {}, params = {}, query = {}, user = AMA, services = {} } = {}) {
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    const settings = { prisma: w.db, socketio: w.io, ...services };
    await handler({ app: { get: (k) => settings[k] }, prisma: w.db, user: { id: user, username: `user${user}` }, body, params, query, headers: {} }, res);
    return out;
}
const thrown = (promise) => promise.then(() => ({ status: 200 }), (e) => ({ status: e.status, code: e.code, ...e.extra }));

describe('the saved answer', () => {
    function http(w) {
        const app = express();
        app.use(express.json());
        app.set('prisma', w.db);
        app.use('/api/users', require('../routes/userRoutes'));
        return (method, body) => request(app)[method]('/api/users/me/privacy-choices').set('x-user', String(AMA)).send(body);
    }

    test('someone who never chose has the defaults, and reading stores nothing', async () => {
        const w = world();
        const { body } = await http(w)('get').expect(200);
        expect(body.data).toEqual({ lastSeen: 'FRIENDS', readMarks: true, friendRequests: 'EVERYONE', groupAdds: 'EVERYONE', stories: 'FRIENDS', personalFeed: true });
        expect(body.options).toEqual(privacy.OPTIONS);
        expect(w.db.tables.privacyChoice).toHaveLength(0);
    });

    test('a database one release behind, without the newest column, still gives the choices people made', async () => {
        const w = world({ [AMA]: { lastSeen: 'NOBODY', readMarks: false } });
        const { findMany } = w.db.privacyChoice;
        w.db.privacyChoice.findMany = async (args) => {
            if (args.select.personalFeed) throw Object.assign(new Error('no column'), { code: 'P2022' });
            return findMany(args);
        };
        expect(await privacy.choicesOf(w.db, AMA)).toEqual({ ...privacy.DEFAULTS, lastSeen: 'NOBODY', readMarks: false });
    });

    test('a save changes only what is sent', async () => {
        const w = world();
        await http(w)('put', { readMarks: false }).expect(200);
        const { body } = await http(w)('put', { stories: 'CLOSE_FRIENDS' }).expect(200);
        expect(body.data).toEqual({ ...privacy.DEFAULTS, readMarks: false, stories: 'CLOSE_FRIENDS' });
        expect((await http(w)('get')).body.data).toEqual(body.data);
        expect(w.db.tables.privacyChoice).toHaveLength(1);
    });

    test.each([
        [{}, 'NOTHING_TO_UPDATE'], [{ userId: KOJO }, 'NOTHING_TO_UPDATE'], [{ lastSeen: 'CLOSE_FRIENDS' }, 'INVALID_VALUE'],
        [{ readMarks: 'no' }, 'INVALID_VALUE'], [{ stories: 'EVERYONE' }, 'INVALID_VALUE'], [{ groupAdds: null }, 'INVALID_VALUE'],
        [{ lastSeen: 'NOBODY', stories: ['NOBODY'] }, 'INVALID_VALUE'],
    ])('%j is refused as %s and changes nothing', async (body, code) => {
        const w = world();
        const res = await http(w)('put', body).expect(400);
        expect(res.body.code).toBe(code);
        expect(w.db.tables.privacyChoice).toHaveLength(0);
    });

    test('a database without the table yet reads the defaults and says a save did not happen', async () => {
        const w = world();
        const missing = async () => { throw Object.assign(new Error('no table'), { code: 'P2021' }); };
        w.db.privacyChoice.findMany = missing;
        w.db.privacyChoice.upsert = missing;
        expect((await http(w)('get').expect(200)).body.data).toEqual(privacy.DEFAULTS);
        expect((await http(w)('put', { readMarks: false }).expect(503)).body.code).toBe('PRIVACY_UNAVAILABLE');
    });

    test('every value a field takes is one the database knows', () => {
        for (const [field, values] of Object.entries(privacy.OPTIONS)) {
            expect(SCHEMA.PrivacyChoice.fields).toHaveProperty(field);
            expect(values).toContain(privacy.DEFAULTS[field]);
        }
    });
});

describe('last seen and online', () => {
    const status = async (w, viewer) => (await call(users.getUserStatus, w, { user: viewer, params: { id: String(AMA) } })).body;
    const shown = { success: true, isOnline: true, lastSeenAt: PAST };
    const hidden = { success: true, isOnline: false, lastSeenAt: null };

    test.each([
        ['no choice', {}, { [KOJO]: shown, [YAW]: hidden, [AMA]: shown }],
        ['EVERYONE', { [AMA]: { lastSeen: 'EVERYONE' } }, { [KOJO]: shown, [YAW]: shown }],
        ['NOBODY', { [AMA]: { lastSeen: 'NOBODY' } }, { [KOJO]: hidden, [YAW]: hidden, [AMA]: shown }],
    ])('%s: the status route', async (_name, choices, expected) => {
        for (const [viewer, answer] of Object.entries(expected)) {
            expect(await status(world(choices), Number(viewer))).toMatchObject(answer);
        }
    });

    test('a block hides it whatever the choice', async () => {
        const w = world({ [AMA]: { lastSeen: 'EVERYONE' } }, { blocks: [[AMA, KOJO]] });
        expect(await status(w, KOJO)).toMatchObject(hidden);
    });

    test.each([
        ['no choice', {}, [], [{ rooms: [`user_${KOJO}`, `user_${ESI}`], except: [] }]],
        ['no choice and a block', {}, [[KOJO, AMA]], [{ rooms: [`user_${ESI}`], except: [] }]],
        ['EVERYONE and a block', { [AMA]: { lastSeen: 'EVERYONE' } }, [[KOJO, AMA]], [{ rooms: [], except: [`user_${KOJO}`] }]],
        ['NOBODY', { [AMA]: { lastSeen: 'NOBODY' } }, [], []],
    ])('%s: the live event', async (_name, choices, blocks, heard) => {
        const w = world(choices, { blocks });
        await privacy.announcePresence(w.db, w.channel([]), AMA, 'user_online', {});
        expect(w.emitted.map(({ rooms, except }) => ({ rooms: rooms.sort(), except }))).toEqual(heard);
    });

    test('someone with no friends is announced to nobody, not to everybody', async () => {
        const w = world();
        await privacy.announcePresence(w.db, w.channel([]), KOFI, 'user_online', {});
        expect(w.emitted).toEqual([]);
    });

    test('a failed lookup announces nothing', async () => {
        const w = world();
        w.db.privacyChoice.findMany = async () => { throw new Error('connection lost'); };
        await privacy.announcePresence(w.db, w.channel([]), AMA, 'user_online', {});
        expect(w.emitted).toEqual([]);
    });
});

describe('read marks', () => {
    const chat = { params: { friendshipId: 'f-kojo' } };
    const own = async (w) => (await call(dms.getMessages, w, chat)).body.messages.find((m) => m.id === 'mine');

    test('only the approving person sees a pending private chat after reopening', async () => {
        const w = world();
        await w.db.friendEncryptionConsent.create({ data: {
            friendshipId: 'f-kojo', requesterEnrollment: 'dev1', addresseeEnrollment: 'dev2',
            requesterApproved: true, addresseeApproved: false,
        } });
        const read = async (user) => (await call(dms.getMessages, w, { ...chat, user })).body;
        expect(await read(KOJO)).toMatchObject({ encryptionPending: true, encryptionRequired: false });
        expect(await read(AMA)).toMatchObject({ encryptionPending: false, encryptionRequired: false });
    });

    function socketOf(Service, w) {
        const handlers = {};
        new Service(w.io, w.db).registerHandlers({
            id: 's', user: { id: AMA }, rooms: new Set(), on: (e, fn) => { handlers[e] = fn; }, join() {}, leave() {}, emit() {}, to: () => w.channel([]), broadcast: w.channel([]),
        });
        return handlers;
    }
    const READS = [
        ['route', (w) => call(dms.markAsRead, w, chat)],
        ['mark_friend_messages_read', (w) => socketOf(FriendSocketService, w).mark_friend_messages_read({ friendshipId: 'f-kojo' })],
        ['mark_messages_read', (w) => socketOf(ChatSocketService, w).mark_messages_read({ context: 'friend', contextId: 'f-kojo' })],
    ];

    test.each(READS)('%s: told when both share, and to nobody when either hides', async (_name, read) => {
        for (const [choices, told] of [[{}, 1], [{ [AMA]: { readMarks: false } }, 0], [{ [KOJO]: { readMarks: false } }, 0]]) {
            const w = world(choices);
            await read(w);
            expect(w.emitted).toHaveLength(told);
            // The reader's own unread count is cleared either way.
            expect(w.db.tables.directMessage.find((m) => m.id === 'theirs').isRead).toBe(true);
        }
    });

    test('a stored message does not say it was read while either hides', async () => {
        expect(await own(world())).toMatchObject({ isRead: true, status: 'read' });
        expect(await own(world({ [AMA]: { readMarks: false } }))).toMatchObject({ isRead: false, status: 'delivered' });
        expect(await own(world({ [KOJO]: { readMarks: false } }))).toMatchObject({ isRead: false, status: 'delivered' });
    });

    test('messages from the other person keep the reader\'s own mark', async () => {
        const rows = [{ senderId: KOJO, isRead: true, status: 'read' }];
        expect(await privacy.withReadMarks(world({ [AMA]: { readMarks: false } }).db, AMA, KOJO, rows)).toEqual(rows);
    });

    test('a failed lookup shows no mark, and the thread still opens', async () => {
        const w = world();
        w.db.privacyChoice.findMany = async () => { throw new Error('connection lost'); };
        expect(await own(w)).toMatchObject({ isRead: false });
    });

    describe('in a group', () => {
        const read = (w, userId) => markGroupRead({ prisma: w.db, io: w.io, groupId: 'g', userId, messageId: 'gm' });
        const listed = async (w, userId) => (await listGroupReads({ prisma: w.db, groupId: 'g', userId })).map((r) => r.userId).sort();

        // The store does not know a key made of two columns.
        const groupWorld = (choices) => {
            const w = world(choices);
            const { findFirst } = w.db.groupReadCursor;
            w.db.groupReadCursor.findUnique = ({ where }) => findFirst({ where: where.groupId_userId });
            return w;
        };

        test('someone who hides is kept for their own devices, and hears nothing of the others', async () => {
            const w = groupWorld({ [KOJO]: { readMarks: false } });
            expect(await read(w, KOJO)).toBe(true);
            expect(w.emitted.map((e) => e.rooms)).toEqual([[`user_${KOJO}`], [`user_${KOJO}`]]);
            w.emitted.length = 0;
            await read(w, AMA);
            expect(w.emitted.map((e) => [e.rooms, e.except])).toEqual([[['group_g'], [`user_${KOJO}`]], [['group_g'], [`user_${KOJO}`]]]);
            await read(w, ESI);
            expect(await listed(w, AMA)).toEqual([AMA, ESI]);
            expect(await listed(w, KOJO)).toEqual([KOJO]);
        });
    });
});

describe('friend requests', () => {
    const ask = (w, user) => call(friends.sendFriendRequest, w, { user, body: { addresseeId: AMA } });

    test.each([
        ['EVERYONE', KOFI, 201], ['FRIENDS_OF_FRIENDS', YAW, 201], ['FRIENDS_OF_FRIENDS', KOFI, 403], ['NOBODY', YAW, 403],
    ])('%s, asked by user %i: %i', async (friendRequests, user, status) => {
        const w = world({ [AMA]: { friendRequests } });
        const before = w.db.tables.friendship.length;
        const out = await ask(w, user);
        expect(out.status).toBe(status);
        expect(out.body.code).toBe(status === 403 ? 'FRIEND_REQUESTS_CLOSED' : undefined);
        expect(w.db.tables.friendship).toHaveLength(before + (status === 201 ? 1 : 0));
        if (status === 403) expect(w.emitted).toEqual([]);
    });

    test('a request that was turned down before is not a way round it', async () => {
        const w = world({ [AMA]: { friendRequests: 'NOBODY' } });
        w.db.tables.friendship.push({ id: 'old', requesterId: KOFI, addresseeId: AMA, status: 'REJECTED', createdAt: PAST, updatedAt: PAST });
        expect((await ask(w, KOFI)).status).toBe(403);
        expect(w.db.tables.friendship.find((f) => f.id === 'old').status).toBe('REJECTED');
    });
});

describe('group adds', () => {
    const service = (w) => new GroupChatService(w.db, w.io, { sendNotification: async () => {} });
    const joins = (w) => new GroupJoinRequestService(w.db, { io: w.io, notificationService: { sendNotification: async () => {} } });
    const refused = (...userIds) => ({ status: 403, code: 'GROUP_ADDS_CLOSED', userIds });
    const members = (w) => w.db.tables.groupMember.map((m) => m.userId).sort();

    test.each([
        ['EVERYONE', YAW, true], ['FRIENDS', YAW, false], ['NOBODY', YAW, false],
    ])('%s, for someone who is not a friend', async (groupAdds, person, allowed) => {
        const make = () => {
            const w = world({ [person]: { groupAdds } });
            w.db.groupChat.findUnique = async () => ({ id: 'g', name: 'Class of 08', susuGroupId: null, members: w.db.tables.groupMember });
            // The store has no row locks, and does not know a key made of two columns.
            w.db.$queryRaw = async () => [];
            const { upsert } = w.db.groupMember;
            w.db.groupMember.upsert = (q) => upsert({ ...q, where: q.where.groupId_userId });
            return w;
        };
        let w = make();
        expect(await thrown(service(w).addMember(AMA, 'g', { userId: person }))).toEqual(allowed ? { status: 200 } : refused(person));
        expect(members(w).includes(person)).toBe(allowed);
        w = make();
        const proposal = await thrown(joins(w).propose({ groupId: 'g', proposerId: AMA, targetUserIds: [person] }));
        expect(proposal).toEqual(allowed ? { status: 200 } : refused(person));
        w = make();
        const direct = await thrown(joins(w).adminDirectAdd({ groupId: 'g', adminId: AMA, targetUserId: person }));
        expect(direct.code === 'GROUP_ADDS_CLOSED').toBe(!allowed);
    });

    test('a new group names everyone who said no, and is not made', async () => {
        const w = world({ [KOJO]: { groupAdds: 'NOBODY' }, [ESI]: { groupAdds: 'FRIENDS' }, [YAW]: { groupAdds: 'FRIENDS' } });
        const out = await call(groupCtrl.create, w, { body: { name: 'New', initialMemberIds: [KOJO, ESI, YAW] }, services: { groupChatService: service(w) } });
        expect(out.status).toBe(403);
        expect(out.body).toMatchObject({ code: 'GROUP_ADDS_CLOSED', userIds: [KOJO, YAW] });
        expect(w.db.tables.groupChat).toHaveLength(1);
    });

    test('a choice made while a proposal waits still holds when it is approved', async () => {
        const w = world({ [YAW]: { groupAdds: 'NOBODY' } });
        w.db.tables.groupJoinRequest.push({ id: 'r', groupId: 'g', proposerId: KOJO, targetUserId: YAW, status: 'PENDING', createdAt: PAST });
        expect(await thrown(joins(w).approve('r', AMA))).toEqual(refused(YAW));
        expect(members(w)).not.toContain(YAW);
        expect(w.db.tables.groupJoinRequest[0].status).toBe('PENDING');
    });
});

describe('stories', () => {
    function withStories(stories, close = []) {
        const w = world({ [KOJO]: { stories } });
        w.db.tables.storyCloseFriend.push(...close.map((friendId, i) => ({ id: i + 1, userId: KOJO, friendId, addedAt: PAST })));
        const { findMany } = w.db.story;
        w.db.story.findMany = async ({ include: _include, ...args }) => (await findMany(args)).map((s) => ({
            ...s, user: { id: s.userId }, businessProfile: s.businessProfileId && { id: s.businessProfileId }, views: [],
        }));
        // The database numbers these rows itself.
        const views = [];
        w.db.storyView.upsert = async ({ create }) => { views.push(create); };
        w.db.story.create = async ({ data }) => ({ id: 99, ...data });
        return { ...w, views, svc: new StoryService(w.io, w.db) };
    }

    test.each([
        ['FRIENDS', [], true], ['CLOSE_FRIENDS', [AMA], true], ['CLOSE_FRIENDS', [ESI], false], ['NOBODY', [AMA], false],
    ])('%s with close friends %j', async (stories, close, seen) => {
        const w = withStories(stories, close);
        const feed = (await w.svc.getFeed(AMA)).flatMap((g) => g.stories.map((s) => s.id)).sort();
        // A story posted for a business stays public.
        expect(feed).toEqual(seen ? [10, 11, 12] : [11, 12]);

        await w.svc.markViewed(10, AMA);
        expect(w.views).toHaveLength(seen ? 1 : 0);
        w.db.storyHighlight.findUnique = async () => ({ id: 'h', userId: KOJO, items: [] });
        const highlight = await getHighlight(w.db, { highlightId: 'h', requesterId: AMA }).then(() => true, () => false);
        expect(highlight).toBe(seen);

        w.emitted.length = 0;
        await w.svc.create({ authorId: KOJO, mediaUrl: 'https://media.example/n' });
        expect(w.emitted.filter((e) => e.event === 'new_story').map((e) => e.rooms[0])).toEqual(seen ? [`user_${AMA}`] : []);
    });

    test('the author always sees their own', async () => {
        const w = withStories('NOBODY');
        expect((await w.svc.getFeed(KOJO)).flatMap((g) => g.stories.map((s) => s.id))).toEqual(expect.arrayContaining([10, 11]));
    });
});

test('erasing an account deletes its choices', () => {
    const statements = STATEMENTS.filter((s) => s.model === 'privacyChoice');
    expect(statements.map((s) => [s.kind, s.where(AMA)])).toEqual([['DELETE', { userId: AMA }]]);
});

describe('the migration on a PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    beforeAll(() => {
        const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/privacy-choices-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    }, 90000);

    test('makes the columns of the Prisma model, with the defaults the service uses', () => {
        const model = Object.entries(SCHEMA.PrivacyChoice.fields).filter(([, f]) => !f.relation);
        expect(seen.columns).toEqual(model.map(([name, f]) => ({ name, nullable: f.optional ? 'YES' : 'NO' })));
        expect(seen.defaults).toEqual(privacy.DEFAULTS);
        expect(seen.audience).toEqual(expect.arrayContaining(Object.values(privacy.OPTIONS).flat().filter((v) => typeof v === 'string')));
    });

    test('holds one row per person, and lets it go with them', () => {
        expect(seen).toMatchObject({ second: '23505', nobody: '23503', leftAfterUser: 0 });
    });
});
