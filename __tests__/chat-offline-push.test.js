// =============================================================================
// Offline alerts for forwarded messages and group messages sent over REST.
//
// Both stored the message and announced it live, but someone with the app
// closed was never told. They now get an alert under the same on-screen and mute
// rules as the socket senders, and in the same words: who wrote, and what. A
// person who keeps messages off the locked screen is told only who wrote.
//
// Also: search and starred lists showed an edited message as it read before
// the edit.
//
// The Prisma stub checks every query against the schema; no database, socket
// server or push service is used.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const { sendPushNotification } = require('../utils/firebaseService');
const { lineOf, names, pushDirectMessage, pushGroupMessage } = require('../services/chatOfflinePush');
const { followScreen } = require('../services/onScreen');
const actions = require('../controllers/messageActionController');
const { GroupChatService } = require('../services/groupChatService');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const ME = 1;
const FRIEND = 2;
const MEMBER = 3;
const SECRET = 'the rent is under the mat';

const flush = () => new Promise((resolve) => { setImmediate(resolve); });
const NAMES = { 1: 'ama', 2: 'kofi', 3: 'esi' };
const person = (id, extra = {}) => ({ id, username: NAMES[id], fcmToken: `tok-${id}`, notificationPrefs: null, ...extra });

beforeEach(() => {
    sendPushNotification.mockReset();
    sendPushNotification.mockImplementation(async () => {});
});

function world({ online = [], muted = [], people = {}, removed = [], handlers = {}, presence } = {}) {
    const users = Object.fromEntries([ME, FRIEND, MEMBER].map((id) => [id, person(id, people[id])]));
    const lookups = [];
    const stored = async ({ data }) => ({ id: 'new', ...data, sender: { id: ME, username: 'ama', profilePictureUrl: null } });
    const prisma = schemaCheckedPrisma({
        directMessage: {
            findUnique: async () => ({ id: 'src', senderId: ME, receiverId: MEMBER, messageType: 'TEXT', content: SECRET }),
            create: stored,
        },
        groupMessage: { create: stored },
        friendship: { findFirst: async () => ({ id: 'f1', requesterId: ME, addresseeId: FRIEND }) },
        groupMember: {
            findFirst: async () => ({ id: 'gm' }),
            findUnique: async () => ({ id: 'gm', removedAt: null }),
            findMany: async ({ where }) => {
                const rows = [ME, FRIEND, MEMBER].map((userId) => ({ userId, user: users[userId] }));
                return rows.filter((r) => r.userId !== where.userId.not
                    && !(where.removedAt === null && removed.includes(r.userId))
                    && (!where.user?.fcmToken || r.user.fcmToken !== where.user.fcmToken.not));
            },
        },
        groupChat: { findUnique: async () => ({ name: 'Osu Runners' }), update: async () => ({}) },
        user: { findUnique: async ({ where }) => users[where.id] },
        chatPreference: {
            findMany: async ({ where }) => {
                lookups.push(where);
                return muted.filter((id) => where.userId.in.includes(id)).map((userId) => ({ userId }));
            },
        },
        ...handlers,
    });
    const channel = { to: () => channel, except: () => channel, emit: jest.fn() };
    const io = {
        ...channel,
        in: (rooms) => ({ fetchSockets: presence || (async () => online.filter(id => [rooms].flat().includes(`user_${id}`))
            .map(id => ({ rooms: new Set([`user_${id}`]), handshake: { headers: {} }, data: {} }))) }),
    };
    return { prisma, io, lookups };
}

function call(handler, { prisma, io }, body) {
    const out = { status: 200 };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    return handler({
        app: { get: (k) => ({ prisma, socketio: io }[k]) }, user: { id: ME, username: 'ama' }, body,
    }, res).then(() => out);
}

const forward = (toContext) => async (options) => {
    const w = world(options);
    const out = await call(actions.forwardMessage, w, {
        messageId: 'src', fromContext: 'direct', toContext, toConversationId: toContext === 'group' ? 'g1' : 'f1',
    });
    await flush();
    return { ...w, ok: out.status === 200 && out.body.success };
};
const groupRest = async (options) => {
    const w = world(options);
    const msg = await new GroupChatService(w.prisma, w.io, null).sendMessage({ groupId: 'g1', senderId: ME, content: SECRET });
    await flush();
    return { ...w, ok: msg.id === 'new' };
};

const GROUP = {
    recipients: [FRIEND, MEMBER],
    conversation: { groupId: 'g1' },
    alert: ['Osu Runners', `ama: ${SECRET}`, { type: 'GROUP_CHAT', groupId: 'g1', route: '/group/g1', messageId: 'new' }],
    withoutWords: 'ama sent a message',
};
const PATHS = [
    ['forward to a friend chat', forward('direct'), {
        recipients: [FRIEND],
        conversation: { friendshipId: 'f1' },
        alert: ['ama', SECRET, { type: 'FRIEND_CHAT', friendshipId: 'f1', senderId: '1', route: '/friends/chat/f1', messageId: 'new' }],
        withoutWords: 'Sent you a message',
    }],
    ['forward to a group', forward('group'), GROUP],
    ['group REST send', groupRest, GROUP],
];
const pushed = () => sendPushNotification.mock.calls.map((c) => c[0]).sort();
const tokens = (ids) => ids.map((id) => `tok-${id}`);

describe('temporary previews in a foreground app', () => {
    function phone(userId, id, active = true, headers = {}) {
        const socket = {
            id, user: { id: userId }, rooms: new Set([id, `user_${userId}`]),
            handshake: { headers }, data: { sid: 'same-session' },
            volatile: { emit: jest.fn() },
            on: (event, fn) => { socket[event] = fn; },
        };
        followScreen(socket);
        if (active != null) socket.app_on_screen(active);
        return socket;
    }
    const direct = {
        id: 'stored', friendshipId: 'f1', senderId: ME, receiverId: FRIEND,
        sender: { id: ME, username: 'ama' }, content: SECRET, localId: 'local-only',
    };
    const group = { id: 'in-group', groupId: 'g1', senderId: ME, sender: direct.sender, content: '@kofi hello' };

    test('a missed pause cannot suppress friend and group alerts once the foreground lease expires', async () => {
        const device = phone(FRIEND, 'app');
        const w = world({ presence: async () => [device] });
        jest.useFakeTimers({ now: 100_000 });
        try {
            device.app_screen_lease(true);
            await pushDirectMessage({ ...w, message: direct });
            expect(device.volatile.emit).toHaveBeenCalledTimes(1);
            expect(pushed()).toEqual([]);
            jest.setSystemTime(175_000);
            await pushDirectMessage({ ...w, message: direct });
            expect(pushed()).toEqual(tokens([FRIEND]));
            sendPushNotification.mockClear();
            await pushGroupMessage({ ...w, message: group });
            expect(pushed()).toContain(`tok-${FRIEND}`);
            expect(device.volatile.emit).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    test.each([true, false])('private previews suppress identity and text with messageText=%s', async (messageText) => {
        const message = { ...direct, metadata: { e2ee: { ct: 'opaque' } } };
        const people = { [FRIEND]: { notificationPrefs: { messageText } } };
        const data = {
            type: 'FRIEND_CHAT', friendshipId: 'f1', messageId: 'stored',
            privateDelivery: '1', route: '/friends/chat/f1',
        };
        await pushDirectMessage({ ...world({ people }), message, line: SECRET });
        expect(sendPushNotification).toHaveBeenCalledWith(
            'tok-2', 'Azaman', 'New message', { ...data, recipientId: '2' },
        );
        const live = phone(FRIEND, 'a');
        const w = world({ people, presence: async () => [live] });
        await pushDirectMessage({ ...w, message, line: SECRET });
        expect(live.volatile.emit).toHaveBeenCalledWith('chat_preview', {
            userId: '2', title: 'Azaman', body: 'New message', data,
        });
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
    });

    test('sends once to each active phone, with no token required, no user-room fanout and no push', async () => {
        const first = phone(FRIEND, 'a');
        const second = phone(FRIEND, 'b');
        const other = phone(MEMBER, 'other');
        const wrong = phone(MEMBER, 'wrong');
        wrong.rooms.add(`user_${FRIEND}`);
        const sender = phone(ME, 'sender');
        const portal = phone(FRIEND, 'browser', true, { origin: 'https://portal.example' });
        const hidden = phone(FRIEND, 'sleep', false);
        const old = phone(FRIEND, 'old', null);
        const excluded = [other, wrong, sender, portal, hidden, old];
        const w = world({ presence: async () => [first, first, second, ...excluded], people: { [FRIEND]: { fcmToken: null } } });
        await pushDirectMessage({ ...w, message: direct });
        for (const device of [first, second]) {
            expect(device.volatile.emit).toHaveBeenCalledTimes(1);
            expect(device.volatile.emit).toHaveBeenCalledWith('chat_preview', {
                userId: '2', title: 'ama', body: SECRET,
                data: { messageId: 'stored', type: 'FRIEND_CHAT', friendshipId: 'f1', senderId: '1', route: '/friends/chat/f1' },
            });
            expect(device.data.sid).toBe('same-session');
        }
        for (const device of excluded) expect(device.volatile.emit).not.toHaveBeenCalled();
        expect(w.io.emit).not.toHaveBeenCalled();
        expect(pushed()).toEqual([]);
    });

    test('batches active group lookups, hides words per account and pushes only to the absent member', async () => {
        const member = phone(FRIEND, 'app');
        const presence = jest.fn(async () => [member]);
        const w = world({ presence, people: { [FRIEND]: { fcmToken: null, notificationPrefs: { messageText: false } } } });
        await pushGroupMessage({ ...w, message: group });
        expect(presence).toHaveBeenCalledTimes(1);
        expect(member.volatile.emit).toHaveBeenCalledWith('chat_preview', {
            userId: '2', title: 'Osu Runners', body: 'ama named you',
            data: { messageId: 'in-group', type: 'GROUP_CHAT', groupId: 'g1', route: '/group/g1', senderId: '1', senderName: 'ama' },
        });
        expect(pushed()).toEqual(tokens([MEMBER]));
    });

    test('a group shows its actual writer only on the live banner, without adding fields to the other member’s push', async () => {
        const original = process.env.CLOUDINARY_CLOUD_NAME;
        process.env.CLOUDINARY_CLOUD_NAME = 'azaman-test';
        try {
            const phoneA = phone(FRIEND, 'app');
            const profilePictureUrl = 'https://res.cloudinary.com/azaman-test/image/upload/v1/azaman/users/avatars/a.jpg';
            const sender = { ...direct.sender, displayName: 'Ama Mensah', profilePictureUrl };
            const handlers = { user: { findUnique: jest.fn() } };
            const w = world({
                presence: async () => [phoneA], handlers,
                people: { [FRIEND]: { notificationPrefs: { messageText: false } } },
            });
            await pushGroupMessage({ ...w, message: {
                ...group, sender, senderPhotoUrl: 'https://outside.example', senderName: 'not Ama',
            } });
            expect(handlers.user.findUnique).not.toHaveBeenCalled();
            expect(phoneA.volatile.emit).toHaveBeenCalledWith('chat_preview', {
                userId: '2', title: 'Osu Runners', body: 'Ama Mensah named you',
                data: {
                    messageId: 'in-group', type: 'GROUP_CHAT', groupId: 'g1', route: '/group/g1',
                    senderId: '1', senderName: 'Ama Mensah', senderPhotoUrl: profilePictureUrl,
                },
            });
            expect(sendPushNotification.mock.calls[0][3]).toEqual({
                messageId: 'in-group', type: 'GROUP_CHAT', groupId: 'g1', route: '/group/g1', recipientId: '3',
            });
        } finally {
            if (original === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
            else process.env.CLOUDINARY_CLOUD_NAME = original;
        }
    });

    test.each(['/uploads/avatars/a.png', 'https://lh3.googleusercontent.com/a-/account_x=s96-c'])(
        'a personal preview uses the stored avatar at %s', async profilePictureUrl => {
            const device = phone(FRIEND, 'phone');
            const w = world({ presence: async () => [device] });
            await pushDirectMessage({ ...w, message: { ...direct, sender: { ...direct.sender, profilePictureUrl } } });
            expect(device.volatile.emit.mock.calls[0][1].data).toEqual({
                messageId: 'stored', type: 'FRIEND_CHAT', friendshipId: 'f1', senderId: '1',
                route: '/friends/chat/f1', senderPhotoUrl: profilePictureUrl,
            });
            expect(pushed()).toEqual([]);
        });

    test.each([
        [ME, 'https://external.example/avatars/a.png'],
        [ME, '/uploads/proofs/id.png'],
        [ME, 'https://lh3.googleusercontent.com/a/x?token=secret'],
        [ME, 'https://lh3.googleusercontent.com.external.example/a/x'],
        [MEMBER, '/uploads/avatars/a.png'],
        [ME, null],
    ])('rejects an untrusted photo on sender %s (%s) while keeping the message', async (id, profilePictureUrl) => {
        const device = phone(FRIEND, 'phone');
        const w = world({ presence: async () => [device] });
        await pushDirectMessage({ ...w, message: {
            ...direct, sender: { ...direct.sender, id, profilePictureUrl },
            senderAvatar: '/uploads/avatars/forged.png', metadata: { senderPhotoUrl: '/uploads/avatars/forged.png' },
        } });
        expect(device.volatile.emit.mock.calls[0][1].data).toEqual({
            messageId: 'stored', type: 'FRIEND_CHAT', friendshipId: 'f1', senderId: '1', route: '/friends/chat/f1',
        });
    });

    test('two active group members use one preference read and one block read', async () => {
        const first = phone(FRIEND, 'a');
        const second = phone(MEMBER, 'b');
        const blocks = jest.fn(async () => [{ blockerId: MEMBER, blockedId: ME }]);
        const w = world({ presence: async () => [first, second], handlers: { userBlock: { findMany: blocks } } });
        await pushGroupMessage({ ...w, message: group });
        expect(first.volatile.emit).toHaveBeenCalledTimes(1);
        expect(second.volatile.emit).not.toHaveBeenCalled();
        expect(pushed()).toEqual([]);
        expect(blocks).toHaveBeenCalledTimes(1);
        expect(w.lookups).toEqual([{
            groupId: 'g1', userId: { in: [FRIEND, MEMBER] }, OR: [{ mutedAt: { not: null } }, { archivedAt: { not: null } }],
        }]);
    });

    test.each([
        ['silent app', { pushEnabled: false }],
        ['messages disabled', { kinds: { messages: false } }],
        ['quiet hours', { quietHoursEnabled: true, quietStart: '00:00', quietEnd: '23:59', timeZone: 'UTC' }],
    ])('suppresses foreground text and push for %s', async (_why, notificationPrefs) => {
        const device = phone(FRIEND, 'app');
        jest.useFakeTimers({ now: new Date('2026-12-29T15:00:00Z') });
        try {
            const w = world({ people: { [FRIEND]: { notificationPrefs } }, presence: async () => [device] });
            await pushDirectMessage({ ...w, message: direct });
            expect(device.volatile.emit).not.toHaveBeenCalled();
            expect(pushed()).toEqual([]);
        } finally {
            jest.useRealTimers();
        }
    });

    test.each(['mutedAt', 'archivedAt'])('a group mention never bypasses %s on a visible phone', async field => {
        const device = phone(FRIEND, 'app');
        const w = world({
            presence: async () => [device], removed: [MEMBER],
            handlers: { chatPreference: { findMany: async ({ where }) =>
                where.OR?.some(rule => rule[field]) ? [{ userId: FRIEND }] : [] } },
        });
        await pushGroupMessage({ ...w, message: group });
        expect(device.volatile.emit).not.toHaveBeenCalled();
        expect(pushed()).toEqual([]);
    });

    test.each(['blocked', 'check failed', 'backgrounded', 'no stored id', 'changed account'])('withholds stale or private previews: %s', async why => {
        const device = phone(FRIEND, 'app');
        const blocks = async () => {
            if (why === 'blocked') return [{ blockerId: ME, blockedId: FRIEND }];
            if (why === 'check failed') throw new Error('unavailable');
            if (why === 'backgrounded') device.app_on_screen(false);
            if (why === 'changed account') device.user.id = MEMBER;
            return [];
        };
        const w = world({ presence: async () => [device], handlers: { userBlock: { findMany: blocks } } });
        await pushDirectMessage({ ...w, message: why === 'no stored id' ? { ...direct, id: null } : direct });
        expect(device.volatile.emit).not.toHaveBeenCalled();
        expect(pushed()).toEqual([]);
    });
});

describe.each(PATHS)('%s', (_name, send, { recipients, conversation, alert, withoutWords }) => {
    const others = recipients.filter((id) => id !== FRIEND);

    test('alerts everyone offline except the sender, with who wrote and what', async () => {
        const { ok, lookups } = await send();
        expect(ok).toBe(true);
        expect(pushed()).toEqual(tokens(recipients));
        for (const [token, ...rest] of sendPushNotification.mock.calls) {
            expect(rest).toEqual([alert[0], alert[1], { ...alert[2], recipientId: token.slice(4) }]);
        }
        expect(lookups).toEqual([{ ...conversation, userId: { in: recipients }, mutedAt: { not: null } }]);
    });

    test('someone who keeps messages off the locked screen is told only who wrote', async () => {
        await send({ people: { [FRIEND]: { notificationPrefs: { messageText: false } } } });
        const theirs = sendPushNotification.mock.calls.find((c) => c[0] === `tok-${FRIEND}`);
        expect(theirs.slice(1, 3)).toEqual([alert[0], withoutWords]);
        expect(theirs[3]).toEqual({ ...alert[2], recipientId: String(FRIEND) });
        expect(JSON.stringify(theirs)).not.toContain('rent');
    });

    test('someone who has the app in front of them is not alerted', async () => {
        await send({ online: [FRIEND] });
        expect(pushed()).toEqual(tokens(others));
    });

    test('someone who muted the chat is not alerted', async () => {
        await send({ muted: [FRIEND] });
        expect(pushed()).toEqual(tokens(others));
    });

    test.each([
        ['push off', { notificationPrefs: { pushEnabled: false } }],
        ['chat alerts off', { notificationPrefs: { pushEnabled: true, categories: { chat: false } } }],
        ['no device', { fcmToken: null }],
    ])('someone with %s is not alerted', async (_what, settings) => {
        await send({ people: { [FRIEND]: settings } });
        expect(pushed()).toEqual(tokens(others));
    });

    test('other preferences do not stop a chat alert', async () => {
        await send({ people: { [FRIEND]: { notificationPrefs: { pushEnabled: true, categories: { money: false, chat: true } } } } });
        expect(pushed()).toEqual(tokens(recipients));
    });

    test('a failed mute or presence lookup still alerts', async () => {
        const down = async () => { throw new Error('down'); };
        await send({ presence: down, handlers: { chatPreference: { findMany: down } } });
        expect(pushed()).toEqual(tokens(recipients));
    });

    test('one failed push stops neither the others nor the send', async () => {
        sendPushNotification.mockRejectedValueOnce(new Error('fcm down'));
        const { ok } = await send();
        expect(ok).toBe(true);
        expect(pushed()).toEqual(tokens(recipients));
    });

    test('the sender does not wait for the push service', async () => {
        sendPushNotification.mockImplementation(() => new Promise(() => {}));
        const { ok } = await send();
        expect(ok).toBe(true);
        expect(sendPushNotification).toHaveBeenCalled();
    });
});

test('an explicit delivery line cannot disclose disappearing text', async () => {
    await pushDirectMessage({
        ...world(), line: SECRET,
        message: { id: 'timed', friendshipId: 'f1', senderId: ME, receiverId: FRIEND, content: SECRET, disappearAfterSeconds: 60 },
    });
    expect(sendPushNotification.mock.calls[0][2]).toBe('Disappearing message');
    expect(JSON.stringify(sendPushNotification.mock.calls)).not.toContain(SECRET);
});

test.each([undefined, '', 'bad id', { id: 'private' }])('invalid stored id %p is omitted without substituting a draft', async (id) => {
    await pushDirectMessage({
        ...world(),
        message: { id, localId: 'device-draft', friendshipId: 'f1', senderId: ME, receiverId: FRIEND, content: SECRET },
    });
    expect(sendPushNotification.mock.calls[0][3]).toEqual({
        type: 'FRIEND_CHAT', friendshipId: 'f1', senderId: '1', route: '/friends/chat/f1', recipientId: String(FRIEND),
    });
});

test.each([['forward', forward('group')], ['REST send', groupRest]])('group %s: a removed member is not alerted', async (_name, send) => {
    await send({ removed: [MEMBER] });
    expect(pushed()).toEqual(tokens([FRIEND]));
});

describe('somebody named with @ in a group', () => {
    const say = (content, options) => {
        const w = world(options);
        const sender = { id: ME, username: 'ama', displayName: 'Ama Mensah' };
        return pushGroupMessage({ ...w, message: { groupId: 'g1', senderId: ME, content, sender } });
    };
    const told = () => Object.fromEntries(sendPushNotification.mock.calls.map((c) => [c[0], c[2]]));

    test.each([
        [{ mentionsV1: [{ userId: MEMBER, handle: 'kofi' }] }, ['tok-3']],
        [{ mentionsV1: [] }, []],
        [{ forwarded: true }, []],
    ])('muted groups use saved IDs, never the new handle owner or a forward: %j', async (metadata, expected) => {
        const w = world({ muted: [FRIEND, MEMBER] });
        await pushGroupMessage({ ...w, message: { groupId: 'g1', senderId: ME, content: '@kofi', metadata } });
        expect(Object.keys(told())).toEqual(expected);
    });

    test('is told so, and the others are told what was said', async () => {
        await say('@kofi bring the ball');
        expect(told()).toEqual({
            'tok-2': 'Ama Mensah named you: @kofi bring the ball',
            'tok-3': 'Ama Mensah: @kofi bring the ball',
        });
    });

    test('is told even when the group is muted for them', async () => {
        await say('@kofi bring the ball', { muted: [FRIEND, MEMBER] });
        expect(Object.keys(told())).toEqual(['tok-2']);
    });

    test('is not told what was said when messages stay off the locked screen', async () => {
        await say('@kofi bring the ball', { people: { [FRIEND]: { notificationPrefs: { messageText: false } } } });
        expect(told()['tok-2']).toBe('Ama Mensah named you');
    });

    test('is not told with chat alerts off, or while online', async () => {
        await say('@kofi @esi hello', {
            online: [MEMBER],
            people: { [FRIEND]: { notificationPrefs: { pushEnabled: true, categories: { chat: false } } } },
        });
        expect(told()).toEqual({});
    });

    test.each([
        ['@kofi', true], ['hello @Kofi!', true], ['(@kofi)', true], ['ask @kofi.', true],
        ['@kofi2', false], ['@kofi.b', false], ['kofi', false], ['mail@kofi', false], ['', false], [null, false],
    ])('%s names kofi: %s', (text, is) => expect(names(text, 'kofi')).toBe(is));
    test('a person without a username is never named', () => expect(names('@ hello', null)).toBe(false));
});

describe('what a message says in one line', () => {
    test.each([
        [{ messageType: 'TEXT', content: ' two\n lines ' }, 'two lines'],
        [{ messageType: 'IMAGE', mediaUrl: 'u' }, '📷 Photo'],
        [{ messageType: 'IMAGE', mediaUrl: 'u', content: 'the shop' }, '📷 the shop'],
        [{ messageType: 'VIDEO', mediaUrl: 'u' }, '🎥 Video'],
        [{ messageType: 'AUDIO', mediaUrl: 'u' }, '🎙️ Voice note'],
        [{ messageType: 'DOCUMENT', mediaUrl: 'u', content: 'lease.pdf' }, '📄 lease.pdf'],
        [{ messageType: 'STICKER', stickerAssetPath: 'a/b.webp' }, 'Sticker'],
        [{ mediaUrl: 'u' }, '📎 Attachment'],
        [{ type: 'IMAGE', expiresAt: new Date(), content: SECRET }, 'Disappearing message'],
        [{}, 'New message'],
    ])('%j → %s', (message, line) => expect(lineOf(message)).toBe(line));

    test.each(['❤️', '🇬🇭', '👍🏿', '👨‍👩‍👧‍👦', '1️⃣', 'e\u0301'])('keeps %s intact at a preview boundary', (emoji) => {
        const prefix = 'a'.repeat(98);
        const content = prefix + emoji + 'more';
        expect(lineOf({ content })).toBe(prefix + '…');
        const { chatPreview } = require('../utils/chatPreview');
        expect(chatPreview(content, 99)).toBe(prefix);
        expect(chatPreview(content, prefix.length + emoji.length)).toBe(prefix + emoji);
        expect(lineOf({ content: prefix + '❤️' })).toBe(prefix + '❤️');
    });

    test('a long one is cut after whole characters', () => {
        const line = lineOf({ messageType: 'TEXT', content: '😀'.repeat(300) });
        expect(line).toBe(`${'😀'.repeat(99)}…`);
        expect(lineOf({ messageType: 'TEXT', content: 'a'.repeat(100) })).toBe('a'.repeat(100));
    });
});

test('a reply to a story says so in place of the message', async () => {
    const w = world();
    await pushDirectMessage({
        ...w, line: 'Replied to your story: nice',
        message: { friendshipId: 'f1', senderId: ME, receiverId: FRIEND, content: 'nice', sender: { username: 'ama' } },
    });
    expect(sendPushNotification.mock.calls[0].slice(1, 3)).toEqual(['ama', 'Replied to your story: nice']);
});

test('a refused forward alerts nobody', async () => {
    const { ok } = await forward('direct')({ handlers: { friendship: { findFirst: async () => null } } });
    expect(ok).toBeFalsy();
    expect(sendPushNotification).not.toHaveBeenCalled();
});

test('a forward still alerts when its live update fails', async () => {
    const { ok } = await forward('group')({ handlers: { groupChat: { update: async () => { throw new Error('down'); } } } });
    expect(ok).toBe(true);
    expect(pushed()).toEqual(tokens([FRIEND, MEMBER]));
});

describe('an edited message reads as it does now', () => {
    const edited = { id: 'm1', senderId: ME, content: 'new words', editedContent: 'old words', editedAt: new Date(), createdAt: new Date(), isPinned: true, isStarred: true };
    const rows = { findMany: async () => [edited] };
    const handlers = {
        directMessage: rows, groupMessage: rows, message: rows,
        groupMember: { findMany: async () => [{ groupId: 'g1' }] },
    };

    test.each([
        ['search', actions.searchMessages, { query: 'new' }, ['direct', 'group']],
        ['starred', actions.getStarredMessages, {}, ['direct', 'group', 'trade']],
    ])('%s', async (_name, handler, body, contexts) => {
        const out = await call(handler, world({ handlers }), body);
        expect(out.body.data.map((m) => m.context).sort()).toEqual(contexts);
        // Pinned messages reach the app through search, with isPinned set.
        for (const m of out.body.data) expect(m.content).toBe('new words');
        expect(JSON.stringify(out.body)).not.toContain('old words');
    });

    test('pinning answers without any message text', async () => {
        const w = world({
            handlers: { directMessage: { findUnique: async () => edited, update: async ({ data }) => ({ ...edited, ...data }) } },
        });
        const out = {};
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
        await actions.togglePin({ app: { get: () => w.prisma }, params: { context: 'direct', id: 'm1' }, user: { id: ME } }, res);
        expect(out.body.data).toEqual({ id: 'm1', isPinned: false, pinnedAt: null });
    });
});
