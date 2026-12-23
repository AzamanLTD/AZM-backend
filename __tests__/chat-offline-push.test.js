// =============================================================================
// Offline alerts for forwarded messages and group messages sent over REST.
//
// Both stored the message and announced it live, but someone with the app
// closed was never told. They now get an alert under the same online and mute
// rules as the socket senders, with copy that gives nothing away.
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
const actions = require('../controllers/messageActionController');
const { GroupChatService } = require('../services/groupChatService');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const ME = 1;
const FRIEND = 2;
const MEMBER = 3;
const SECRET = 'the rent is under the mat';

const flush = () => new Promise((resolve) => { setImmediate(resolve); });
const person = (id, extra = {}) => ({ id, fcmToken: `tok-${id}`, notificationPrefs: null, ...extra });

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
                    && r.user.fcmToken !== where.user.fcmToken.not);
            },
        },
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
        in: (room) => ({ allSockets: presence || (async () => new Set(online.map((id) => `user_${id}`).filter((r) => r === room))) }),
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
    alert: ['New group message', 'You have a new group message.', { type: 'GROUP_CHAT', groupId: 'g1', route: '/group/g1' }],
};
const PATHS = [
    ['forward to a friend chat', forward('direct'), {
        recipients: [FRIEND],
        conversation: { friendshipId: 'f1' },
        alert: ['New message', 'You have a new message.', { type: 'FRIEND_CHAT', friendshipId: 'f1', route: '/friends/chat/f1' }],
    }],
    ['forward to a group', forward('group'), GROUP],
    ['group REST send', groupRest, GROUP],
];
const pushed = () => sendPushNotification.mock.calls.map((c) => c[0]).sort();
const tokens = (ids) => ids.map((id) => `tok-${id}`);

describe.each(PATHS)('%s', (_name, send, { recipients, conversation, alert }) => {
    const others = recipients.filter((id) => id !== FRIEND);

    test('alerts everyone offline except the sender, and says nothing about the message', async () => {
        const { ok, lookups } = await send();
        expect(ok).toBe(true);
        expect(pushed()).toEqual(tokens(recipients));
        for (const [, ...rest] of sendPushNotification.mock.calls) {
            expect(rest).toEqual(alert);
            expect(JSON.stringify(rest)).not.toMatch(/rent|ama/);
        }
        expect(lookups).toEqual([{ ...conversation, userId: { in: recipients }, mutedAt: { not: null } }]);
    });

    test('someone online is not alerted', async () => {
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

test.each([['forward', forward('group')], ['REST send', groupRest]])('group %s: a removed member is not alerted', async (_name, send) => {
    await send({ removed: [MEMBER] });
    expect(pushed()).toEqual(tokens([FRIEND]));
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
