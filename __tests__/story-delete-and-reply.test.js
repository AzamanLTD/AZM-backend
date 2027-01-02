// =============================================================================
// Deleting a story, seeing who watched it, and replying to a person's story.
//
// The real routes, controllers and services run over an in-memory store that
// knows the columns and unique keys of schema.prisma. Sign-in, storage and the
// push sender are stand-ins.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn(async () => {}) }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
}));

const express = require('express');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { sendPushNotification } = require('../utils/firebaseService');
const { deleteFromCloudinary } = require('../services/cloudinaryService');
const StoryService = require('../services/storyService');
const { uploadedStoryFile, storyMediaType } = require('../services/storyMedia');
const { MAX_REPLY_LENGTH, REACTIONS } = require('../services/storyReplyService');
const dms = require('../controllers/directMessageController');

const AMA = 1; // posts the stories
const KOJO = 2; // a friend of Ama
const ESI = 3; // not a friend
const OWNER = 4; // owns the shop
const YAW = 5; // another friend of Ama; follows the shop
const PAST = new Date(Date.now() - 60_000);
const LATER = new Date(Date.now() + 3_600_000);
const FILE = 'https://res.cloudinary.com/azm-test/image/upload/v17/azaman/stories/abc123.jpg';
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

let db;
let emitted;
let app;
const previousCloud = process.env.CLOUDINARY_CLOUD_NAME;

beforeAll(() => { process.env.CLOUDINARY_CLOUD_NAME = 'azm-test'; });
afterAll(() => {
    if (previousCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
    else process.env.CLOUDINARY_CLOUD_NAME = previousCloud;
});

const story = (id, over = {}) => ({
    id, userId: AMA, businessProfileId: null, mediaUrl: FILE, caption: null, expiresAt: LATER, boostAzmSpent: 0, createdAt: PAST, ...over,
});

beforeEach(() => {
    sendPushNotification.mockClear();
    deleteFromCloudinary.mockClear();
    const person = (id, username) => ({
        id, username, displayName: null, profilePictureUrl: null, azamanId: `AZM-00000000${id}`, role: 'USER',
        isDeleted: false, banStatus: 'ACTIVE', fcmToken: `tok-${id}`,
    });
    const friends = (id, a, b, status = 'ACCEPTED') => ({ id, requesterId: a, addresseeId: b, status, createdAt: PAST, updatedAt: PAST });
    db = createStore({
        user: [person(AMA, 'ama'), person(KOJO, 'kojo'), person(ESI, 'esi'), person(OWNER, 'owner'), person(YAW, 'yaw')],
        friendship: [friends('f-kojo', KOJO, AMA), friends('f-yaw', AMA, YAW), friends('f-esi', ESI, AMA, 'PENDING')],
        businessProfile: [{ id: 'shop', userId: OWNER, bizId: 'BIZ-1', businessName: 'Shop', logoUrl: null }],
        businessFollower: [{ id: 'fo', customerId: YAW, businessProfileId: 'shop' }],
        story: [story(10), story(11, { businessProfileId: 'shop', mediaUrl: 'https://cdn.example/logo.png' }), story(12, { expiresAt: PAST, mediaUrl: 'https://cdn.example/old.jpg' })],
    });
    // The store returns a created row without its relations.
    const { create } = db.directMessage;
    db.directMessage.create = async ({ data, include }) => {
        const row = await create({ data });
        return include ? db.directMessage.findUnique({ where: { id: row.id }, include }) : row;
    };
    emitted = [];
    const channel = (rooms) => ({ emit: (event, payload) => emitted.push({ rooms: [].concat(rooms), event, payload }) });
    const io = { to: channel, in: () => ({ allSockets: async () => new Set() }) };
    app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.set('socketio', io);
    app.set('storyService', new StoryService(io, db, null, null));
    app.use('/api/stories', require('../routes/storyRoutes'));
    app.use('/api/stories', require('../routes/storyHighlightRoutes'));
    app.get('/chat/:friendshipId', require('../middleware/authMiddleware').protect, dms.getMessages);
});

const as = (user, method, path, body) => {
    const req = request(app)[method](path).set('x-user', String(user));
    return body === undefined ? req : req.send(body);
};
const remove = (user, id) => as(user, 'delete', `/api/stories/${id}`);
const reply = (user, id, body) => as(user, 'post', `/api/stories/${id}/reply`, { localId: 'once-1', ...body });
const ids = (table) => db.tables[table].map((r) => r.id);

describe('checking a reply without opening a chat', () => {
    const context = (user, id = 10) => as(user, 'get', '/api/stories/' + id + '/reply-context');

    test('an accepted friend needs neither a chat history nor a profile picture', async () => {
        const res = await context(KOJO);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.body).toEqual({ success: true, context: {
            storyId: 10, senderId: KOJO, authorId: AMA, friendshipId: 'f-kojo', mode: 'ORDINARY',
        } });
        expect([db.tables.directMessage.length, emitted.length, sendPushNotification.mock.calls.length]).toEqual([0, 0, 0]);
        db.tables.friendship[0].encryptionRequired = true;
        expect((await reply(KOJO, 10, { text: 'hold' })).body.code).toBe('E2EE_REQUIRED');
        expect(db.tables.directMessage).toHaveLength(0);
    });

    test.each([[ESI, 10, 'NOT_FRIENDS'], [KOJO, 11, 'BUSINESS_STORY'], [AMA, 10, 'OWN_STORY'], [KOJO, 90, 'STORY_GONE']])(
        'rejects an ineligible viewer %i or story %i', async (user, id, code) => {
            const res = await context(user, id);
            expect(res.body.code).toBe(code);
            expect(res.body).not.toHaveProperty('context');
        },
    );

    test('a deleted author is not a reply destination even with an active friendship', async () => {
        db.tables.user.find(u => u.id === AMA).isDeleted = true;
        expect((await context(KOJO)).body.code).toBe('STORY_GONE');
        expect((await reply(KOJO, 10, { text: 'Hi' })).body.code).toBe('STORY_GONE');
        expect(db.tables.directMessage).toHaveLength(0);
    });

    test('never exposes the last message or permits an encrypted envelope to be answered in plain text', async () => {
        db.tables.directMessage.push({ id: 'locked', friendshipId: 'f-kojo', metadata: { e2ee: { ct: 'hidden' } } });
        const res = await context(KOJO);
        expect(res.body.context.mode).toBe('PRIVATE');
        expect(res.text).not.toContain('hidden');
    });
});

describe('deleting a story', () => {
    test.each([AMA, OWNER])('scheduled events cannot be deleted like ordinary stories by member %i', async (member) => {
        db.tables.story.push(story(13, { businessProfileId: 'shop', eventStartsAt: LATER, eventEndsAt: new Date(+LATER + 60000) }));
        db.tables.storyHighlightItem.push({ id: 3, storyId: 13, mediaUrl: FILE });
        const res = await remove(member, 13);
        expect([res.status, res.body.code]).toEqual([409, 'EVENT_SCHEDULE_REQUIRED']);
        expect(ids('story')).toContain(13);
        expect(ids('storyHighlightItem')).toContain(3);
        expect(emitted).toHaveLength(0);
        expect(deleteFromCloudinary).not.toHaveBeenCalled();
    });

    test('an unrelated viewer does not learn whether a protected listing has a schedule', async () => {
        db.tables.story.push(story(13, { businessProfileId: 'shop', eventStartsAt: PAST, eventEndsAt: LATER }));
        const res = await remove(KOJO, 13);
        expect([res.status, res.body.code]).toEqual([403, 'NOT_YOUR_STORY']);
        expect(ids('story')).toContain(13);
    });

    test('the author removes it for everyone, with the copies kept in highlights', async () => {
        db.tables.storyHighlightItem.push({ id: 1, storyId: 10, mediaUrl: FILE }, { id: 2, storyId: 99, mediaUrl: 'x' });
        const res = await remove(AMA, 10);
        expect([res.status, res.body]).toEqual([200, { success: true, alreadyGone: false }]);
        expect(ids('story')).toEqual([11, 12]);
        expect(ids('storyHighlightItem')).toEqual([2]);
        expect(emitted.map((e) => [e.event, e.rooms[0]]).sort()).toEqual(
            [['story_deleted', 'user_1'], ['story_deleted', 'user_2'], ['story_deleted', 'user_5']],
        );
        expect(emitted[0].payload).toEqual({ storyId: 10, authorId: AMA });
    });

    test('deleting it a second time is not an error', async () => {
        await remove(AMA, 10);
        const again = await remove(AMA, 10);
        expect([again.status, again.body]).toEqual([200, { success: true, alreadyGone: true }]);
    });

    test.each([['a friend', KOJO, 10], ['the shop\'s owner, for a personal story', OWNER, 10], ['a follower of the shop', YAW, 11]])(
        '%s cannot delete it', async (_who, user, id) => {
            const res = await remove(user, id);
            expect([res.status, res.body.code]).toEqual([403, 'NOT_YOUR_STORY']);
            expect(ids('story')).toEqual([10, 11, 12]);
            expect(emitted).toEqual([]);
        },
    );

    test('the shop\'s owner may delete a story posted for the shop; its followers are told', async () => {
        expect((await remove(OWNER, 11)).status).toBe(200);
        expect(ids('story')).toEqual([10, 12]);
        expect(emitted.map((e) => e.rooms[0])).toContain('user_5');
    });

    test.each(['0', 'abc', '10abc', '99999999999'])('an id that is not one is refused: %s', async (id) => {
        expect((await remove(AMA, id)).status).toBe(400);
        expect(ids('story')).toHaveLength(3);
    });

    test('a failed delete says so and keeps the story', async () => {
        db.$transaction = async () => { throw new Error('connection lost: secret host'); };
        const res = await remove(AMA, 10);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, message: 'The story was not deleted. Try again.' });
        expect(ids('story')).toContain(10);
        expect(emitted).toEqual([]);
    });

    test('its uploaded file is deleted', async () => {
        await remove(AMA, 10);
        await settle();
        expect(deleteFromCloudinary).toHaveBeenCalledWith('azaman/stories/abc123', 'image');
    });

    test.each([
        ['a report keeps it as evidence', () => db.tables.contentReport.push({ id: 'r', targetType: 'STORY', targetId: '10' })],
        ['another story shows the same file', () => db.tables.story.push(story(13))],
        ['it is not a story upload', () => { db.tables.story[0].mediaUrl = 'https://res.cloudinary.com/azm-test/image/upload/v1/azaman/business/products/p.jpg'; }],
    ])('its file stays when %s', async (_why, arrange) => {
        arrange();
        expect((await remove(AMA, 10)).status).toBe(200);
        await settle();
        expect(deleteFromCloudinary).not.toHaveBeenCalled();
    });
});

describe('the file behind a story', () => {
    test('only our own story uploads are ever named for deletion', () => {
        expect(uploadedStoryFile('https://res.cloudinary.com/azm-test/video/upload/v1/azaman/stories/v_1.mp4')).toEqual({ publicId: 'azaman/stories/v_1', resourceType: 'video' });
        for (const url of [
            'https://res.cloudinary.com/other/image/upload/v1/azaman/stories/a.jpg',
            'https://evil.example/azm-test/image/upload/v1/azaman/stories/a.jpg',
            'https://res.cloudinary.com/azm-test/image/upload/v1/azaman/stories/../kyc/a.jpg',
            'not a url', '', null,
        ]) expect(uploadedStoryFile(url)).toBeNull();
    });

    test('a video is told from a picture by its address', () => {
        expect(storyMediaType('https://x.example/a.mp4')).toBe('VIDEO');
        expect(storyMediaType('https://res.cloudinary.com/azm-test/video/upload/v1/a')).toBe('VIDEO');
        expect([storyMediaType(FILE), storyMediaType(null)]).toEqual(['IMAGE', 'IMAGE']);
    });
});

describe('who has seen a story', () => {
    beforeEach(() => {
        db.tables.storyView.push(
            { id: 1, storyId: 10, viewerId: KOJO, viewedAt: new Date(PAST.getTime() + 1) },
            { id: 2, storyId: 10, viewerId: YAW, viewedAt: new Date(PAST.getTime() + 2) },
            { id: 3, storyId: 10, viewerId: AMA, viewedAt: PAST },
            { id: 4, storyId: 11, viewerId: KOJO, viewedAt: PAST },
        );
        db.tables.storyReaction.push({ id: 1, storyId: 10, userId: KOJO, emoji: '🔥' });
    });

    test('its author sees names, newest first, without themselves', async () => {
        const res = await as(AMA, 'get', '/api/stories/10/viewers');
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(2);
        expect(res.body.viewers.map((v) => [v.username, v.reaction])).toEqual([['yaw', null], ['kojo', '🔥']]);
    });

    test('someone in a block with the author is left out', async () => {
        db.tables.userBlock.push({ id: 'b', blockerId: KOJO, blockedId: AMA });
        const res = await as(AMA, 'get', '/api/stories/10/viewers');
        expect([res.body.total, res.body.viewers.map((v) => v.username)]).toEqual([1, ['yaw']]);
    });

    test('nobody else may ask, by either route', async () => {
        expect((await as(KOJO, 'get', '/api/stories/10/viewers')).status).toBe(403);
        expect((await as(KOJO, 'get', '/api/stories/11/viewers')).status).toBe(403);
        expect((await as(KOJO, 'get', '/api/stories/analytics/11')).status).toBe(400);
    });

    test('a story that is gone is answered as gone, never as unseen', async () => {
        const res = await as(AMA, 'get', '/api/stories/77/viewers');
        expect([res.status, res.body.code]).toEqual([404, 'STORY_GONE']);
    });

    test('the figures are counted again on every read, with replies', async () => {
        const read = async () => (await as(AMA, 'get', '/api/stories/analytics/10')).body.data;
        expect(await read()).toMatchObject({ viewCount: 3, reactionCount: 1, replyCount: 0 });
        await reply(YAW, 10, { text: 'Lovely' });
        db.tables.storyView.push({ id: 9, storyId: 10, viewerId: ESI, viewedAt: PAST });
        expect(await read()).toMatchObject({ viewCount: 4, reactionCount: 1, replyCount: 1 });
    });
});

describe('replying to a person\'s story', () => {
    test.each([
        ['a private chat', true],
        ['a chat waiting for the other person', false],
    ])('%s cannot receive a cleartext story reply or reaction', async (_name, required) => {
        db.tables.friendship.find(f => f.id === 'f-kojo').encryptionRequired = required;
        await db.friendEncryptionConsent.create({ data: {
            friendshipId: 'f-kojo', requesterEnrollment: 'device-1', addresseeEnrollment: 'device-2',
            requesterApproved: true, addresseeApproved: required,
        } });
        const mode = await as(KOJO, 'get', '/api/stories/10/reply-context');
        expect(mode.body.context.mode).toBe('PRIVATE');
        for (const body of [{ text: 'Private' }, { reaction: REACTIONS[0] }]) {
            const res = await reply(KOJO, 10, body);
            expect([res.status, res.body.code]).toEqual([409, 'E2EE_REQUIRED']);
        }
        expect([db.tables.directMessage.length, emitted.length, sendPushNotification.mock.calls.length]).toEqual([0, 0, 0]);
    });

    test('a reply is a message in their chat, delivered once, with the picture', async () => {
        const res = await reply(KOJO, 10, { text: '  Beautiful  ' });
        expect(res.status).toBe(201);
        expect(res.body.message).toMatchObject({
            friendshipId: 'f-kojo', senderId: KOJO, receiverId: AMA, content: 'Beautiful', messageType: 'TEXT', localId: 'once-1',
            metadata: { storyReply: { storyId: 10, ownerId: AMA, reaction: false, picture: { mediaUrl: FILE, mediaType: 'IMAGE' } } },
        });
        // The picture is never stored with the message.
        expect(db.tables.directMessage[0].metadata).toEqual({ storyReply: { storyId: 10, ownerId: AMA, reaction: false } });
        expect(emitted).toEqual([{ rooms: ['user_1', 'friend_chat_f-kojo'], event: 'friend_message', payload: expect.objectContaining({ content: 'Beautiful' }) }]);
        expect(sendPushNotification).toHaveBeenCalledWith('tok-1', 'kojo', 'Replied to your story: Beautiful', expect.objectContaining({ type: 'FRIEND_CHAT', friendshipId: 'f-kojo' }));
    });

    test('a quick reaction is a message too, and is counted on the story', async () => {
        const res = await reply(KOJO, 10, { reaction: REACTIONS[0] });
        expect(res.body.message).toMatchObject({ content: REACTIONS[0], metadata: { storyReply: { reaction: true } } });
        expect(db.tables.storyReaction).toEqual([expect.objectContaining({ storyId: 10, userId: KOJO, emoji: REACTIONS[0] })]);
        expect(sendPushNotification.mock.calls[0][2]).toBe(`Reacted ${REACTIONS[0]} to your story`);
    });

    test('the same localId is one message, also after the story has expired', async () => {
        const first = await reply(KOJO, 10, { text: 'Hi' });
        db.tables.story[0].expiresAt = PAST;
        const again = await reply(KOJO, 10, { text: 'Hi' });
        expect([again.status, again.body.message.id]).toEqual([201, first.body.message.id]);
        expect(again.body.message.metadata.storyReply.picture).toBeNull();
        expect([db.tables.directMessage.length, emitted.length, sendPushNotification.mock.calls.length]).toEqual([1, 1, 1]);
    });

    test('two sends at the same moment are one message', async () => {
        const both = await Promise.all([reply(KOJO, 10, { text: 'Hi' }), reply(KOJO, 10, { text: 'Hi' })]);
        expect(both.map((r) => r.status)).toEqual([201, 201]);
        expect([db.tables.directMessage.length, emitted.length]).toEqual([1, 1]);
    });

    test('a reply its author deleted is not brought back by a repeat', async () => {
        await reply(KOJO, 10, { text: 'Oops' });
        db.tables.directMessage[0].deletedAt = new Date();
        const again = await reply(KOJO, 10, { text: 'Oops' });
        expect([again.status, again.body.message.content, again.body.message.metadata]).toEqual([201, '', null]);
        expect(db.tables.directMessage).toHaveLength(1);
    });

    test('a localId already used for another message in the chat is refused, not reported as sent', async () => {
        await db.directMessage.create({ data: { friendshipId: 'f-kojo', senderId: KOJO, receiverId: AMA, content: 'x', localId: 'once-1', sendOnceId: 'once-1' } });
        const res = await reply(KOJO, 10, { text: 'Hi' });
        expect([res.status, res.body.code]).toEqual([409, 'LOCAL_ID_USED']);
    });

    const refusals = [
        ['the story has expired', KOJO, 12, { text: 'Hi' }, 410, 'STORY_GONE'],
        ['the story is not there', KOJO, 77, { text: 'Hi' }, 410, 'STORY_GONE'],
        ['the story belongs to a business', KOJO, 11, { text: 'Hi' }, 409, 'BUSINESS_STORY'],
        ['it is their own story', AMA, 10, { text: 'Hi' }, 400, 'OWN_STORY'],
        ['the two are not accepted friends', ESI, 10, { text: 'Hi' }, 403, 'NOT_FRIENDS'],
        ['there is nothing in it', KOJO, 10, { text: '   ' }, 400, 'INVALID_REPLY'],
        ['words and a reaction come together', KOJO, 10, { text: 'Hi', reaction: '🔥' }, 400, 'INVALID_REPLY'],
        ['the words are not text', KOJO, 10, { text: { a: 1 } }, 400, 'INVALID_REPLY'],
        ['it is too long', KOJO, 10, { text: 'x'.repeat(MAX_REPLY_LENGTH + 1) }, 400, 'REPLY_TOO_LONG'],
        ['the reaction is not one of ours', KOJO, 10, { reaction: '<b>' }, 400, 'INVALID_REACTION'],
        ['it has no localId', KOJO, 10, { text: 'Hi', localId: undefined }, 400, 'INVALID_LOCAL_ID'],
        ['its localId cannot be used', KOJO, 10, { text: 'Hi', localId: 'x'.repeat(101) }, 400, 'INVALID_LOCAL_ID'],
        ['the id is not one', KOJO, 'abc', { text: 'Hi' }, 400, 'INVALID_STORY'],
    ];
    test.each(refusals)('refused when %s', async (_why, user, id, body, status, code) => {
        const res = await reply(user, id, body);
        expect([res.status, res.body.code, res.body.success]).toEqual([status, code, false]);
        expect([db.tables.directMessage.length, emitted.length, sendPushNotification.mock.calls.length]).toEqual([0, 0, 0]);
    });

    test.each([['they blocked the author', KOJO, AMA], ['the author blocked them', AMA, KOJO]])(
        'refused in the same neutral words when %s', async (_who, blockerId, blockedId) => {
            db.tables.userBlock.push({ id: 'b', blockerId, blockedId });
            const check = await as(KOJO, 'get', '/api/stories/10/reply-context');
            expect(check.status).toBe(403);
            expect(check.body).not.toHaveProperty('context');
            const res = await reply(KOJO, 10, { text: 'Hi' });
            expect([res.status, res.body]).toEqual([403, { success: false, code: 'CANNOT_CONTACT', message: 'You cannot send this to them.' }]);
            expect(db.tables.directMessage).toHaveLength(0);
        },
    );

    test.each([
        ['NOBODY', [], false], ['CLOSE_FRIENDS', [], false], ['CLOSE_FRIENDS', [KOJO], true], ['FRIENDS', [], true],
    ])('an author who shows stories to %s (listed: %j) decides whether a friend may reply', async (stories, listed, may) => {
        db.tables.privacyChoice.push({ userId: AMA, stories });
        for (const friendId of listed) db.tables.storyCloseFriend.push({ id: friendId, userId: AMA, friendId });
        const check = await as(KOJO, 'get', '/api/stories/10/reply-context');
        expect(check.status).toBe(may ? 200 : 410);
        expect(Boolean(check.body.context)).toBe(may);
        const res = await reply(KOJO, 10, { text: 'Hi' });
        expect([res.status, res.body.code]).toEqual(may ? [201, undefined] : [410, 'STORY_GONE']);
        expect(db.tables.directMessage).toHaveLength(may ? 1 : 0);
    });

    test('the longest reply allowed is stored whole, counting an emoji as one', async () => {
        const text = '😀'.repeat(MAX_REPLY_LENGTH);
        expect((await reply(KOJO, 10, { text })).body.message.content).toBe(text);
    });

    test('a failure after it is stored still answers that it was sent', async () => {
        db.friendship.update = async () => { throw new Error('lost'); };
        expect((await reply(KOJO, 10, { text: 'Hi' })).status).toBe(201);
        expect(db.tables.directMessage).toHaveLength(1);
    });

    test('a failure to store it answers that it was not sent', async () => {
        db.directMessage.create = async () => { throw new Error('secret host lost'); };
        const res = await reply(KOJO, 10, { text: 'Hi' });
        expect([res.status, res.body.message]).toEqual([500, 'Your reply was not sent. Try again.']);
    });
});

describe('a story reply in the chat', () => {
    const picture = async (user) => {
        const res = await as(user, 'get', '/chat/f-kojo');
        expect(res.status).toBe(200);
        expect(res.body.messages.map((m) => m.content)).toEqual(['Beautiful']);
        return res.body.messages[0].metadata.storyReply.picture;
    };
    beforeEach(async () => { await reply(KOJO, 10, { text: 'Beautiful' }); });

    test('both people see the picture while the story is up', async () => {
        expect((await picture(KOJO)).mediaUrl).toBe(FILE);
        expect((await picture(AMA)).mediaUrl).toBe(FILE);
    });

    test('the words stay and the picture goes when the story expires', async () => {
        db.tables.story[0].expiresAt = PAST;
        expect(await picture(AMA)).toBeNull();
    });

    test('the words stay and the picture goes when the story is deleted', async () => {
        await remove(AMA, 10);
        expect(await picture(KOJO)).toBeNull();
    });

    test('a block hides the author\'s picture from the other person, not from the author', async () => {
        db.tables.userBlock.push({ id: 'b', blockerId: AMA, blockedId: KOJO });
        expect(await picture(KOJO)).toBeNull();
        expect((await picture(AMA)).mediaUrl).toBe(FILE);
    });

    test('an author who hides their stories later takes the picture back from the other person only', async () => {
        db.tables.privacyChoice.push({ userId: AMA, stories: 'NOBODY' });
        expect(await picture(KOJO)).toBeNull();
        expect((await picture(AMA)).mediaUrl).toBe(FILE);
    });

    test('the chat still opens when the story cannot be looked up', async () => {
        db.story.findMany = async () => { throw new Error('lost'); };
        expect(await picture(AMA)).toBeNull();
    });
});

describe('the feed', () => {
    test('says which stories take a reply, and which are videos', async () => {
        db.tables.story.push(story(20, { userId: KOJO, mediaUrl: 'https://x.example/a.mp4' }));
        const { findMany } = db.story;
        db.story.findMany = async ({ include, ...args }) => (await findMany(args)).map((s) => ({ ...s, user: { id: s.userId }, businessProfile: null, views: [] }));
        const groups = async (user) => (await as(user, 'get', '/api/stories/feed')).body.groups.flatMap((g) => g.stories);
        const flags = (stories) => Object.fromEntries(stories.map((s) => [s.id, [s.canReply, s.mediaType]]));
        expect(flags(await groups(KOJO))).toEqual({ 10: [true, 'IMAGE'], 11: [false, 'IMAGE'], 20: [false, 'VIDEO'] });
        expect(flags(await groups(AMA))).toEqual({ 10: [false, 'IMAGE'], 11: [false, 'IMAGE'], 20: [true, 'VIDEO'] });
    });
});
