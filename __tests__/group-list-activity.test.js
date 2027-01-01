// =============================================================================
// What the chat list knows about a group.
//
// The list carried no last message and no unread count, and a new message was
// sent live only to phones with that very chat open. A member with the app
// open anywhere else counts as online, so they got no push either: nothing
// told them. The socket sender's push also ignored a member's own choice to
// turn push or chat alerts off, and did not say which group it was.
//
// The Prisma stub checks every query against the schema.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const { sendPushNotification } = require('../utils/firebaseService');
const groups = require('../controllers/groupChatController');
const actions = require('../controllers/messageActionController');
const { GroupChatService } = require('../services/groupChatService');
const GroupChatSocketService = require('../services/groupChatSocketService');
const { withGroupActivity } = require('../services/groupActivityService');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const ME = 1;
const AMA = 2;
const KOFI = 3;
const at = (minute) => new Date(Date.UTC(2026, 11, 24, 9, minute));
const flush = () => new Promise((resolve) => { setImmediate(resolve); });

const message = (over) => ({
    id: 'm', type: 'TEXT', content: 'hello', createdAt: at(5), senderId: AMA, sender: { username: 'ama' }, ...over,
});

describe('the group list', () => {
    const LIST = [
        { id: 'read', members: [{ userId: ME, joinedAt: at(0) }] },
        { id: 'new', members: [{ userId: AMA, joinedAt: at(1) }, { userId: ME, joinedAt: at(2) }] },
        { id: 'quiet', members: [{ userId: ME, joinedAt: at(3) }] },
    ];
    const world = (handlers = {}) => {
        const asked = {};
        const prisma = schemaCheckedPrisma({
            groupMessage: {
                findFirst: async (args) => {
                    asked.latest = args;
                    return { read: message({ id: 'mine', senderId: ME, sender: { username: 'me' } }), new: message() }[args.where.groupId] || null;
                },
                groupBy: async (args) => {
                    if (args._max) return [];
                    asked.unread = args;
                    return [{ groupId: 'new', _count: { _all: 4 } }];
                },
            },
            groupReadCursor: { findMany: async () => [{ groupId: 'read', lastReadMsgAt: at(4) }] },
            ...handlers,
        });
        return { prisma, asked };
    };

    test.each([true, false])('only permanent previews include mention IDs, never other metadata (timed %s)', async (timed) => {
        const mentionsV1 = [{ handle: 'kofi', userId: KOFI }];
        const { prisma } = world({
            groupMessage: {
                findFirst: async () => message({
                    content: 'Hello @kofi', metadata: { mentionsV1, private: true },
                    disappearAfterSeconds: timed ? 60 : null,
                }),
                groupBy: async () => [],
            },
        });
        const [row] = await withGroupActivity(prisma, ME, LIST);
        expect(row.latestMessage.metadata).toEqual(timed ? undefined : { mentionsV1 });
    });

    test('a timed photo never puts its caption in a lasting group preview', async () => {
        const { prisma } = world({
            groupMessage: {
                findFirst: async () => message({ type: 'IMAGE', expiresAt: new Date(Date.now() + 60000) }),
                groupBy: async () => [],
            },
        });
        const [group] = await withGroupActivity(prisma, ME, LIST);
        expect(group.latestMessage).toMatchObject({ messageType: 'DISAPPEARING', content: 'Disappearing message' });
    });

    test('carries the last message and the unread count of each group', async () => {
        const { prisma } = world();
        const [read, fresh, quiet] = await withGroupActivity(prisma, ME, LIST);
        expect(read).toMatchObject({ id: 'read', unreadCount: 0, latestMessage: { id: 'mine', isFromMe: true, senderUsername: 'me' } });
        expect(fresh).toMatchObject({
            id: 'new', unreadCount: 4,
            latestMessage: { id: 'm', messageType: 'TEXT', content: 'hello', createdAt: at(5), senderId: AMA, senderUsername: 'ama', isFromMe: false },
        });
        // Nobody has written: known to be empty.
        expect(quiet).toMatchObject({ id: 'quiet', unreadCount: 0, latestMessage: null });
    });

    test('unread counts from the read mark, or from joining, and never my own, deleted, expired or system rows', async () => {
        const { prisma, asked } = world();
        await withGroupActivity(prisma, ME, LIST);
        expect(asked.unread.where).toMatchObject({
            senderId: { not: ME }, deletedAt: null, type: { not: 'SYSTEM' },
            OR: [
                { groupId: 'read', createdAt: { gt: at(4) } },
                { groupId: 'new', createdAt: { gt: at(2) } },
                { groupId: 'quiet', createdAt: { gt: at(3) } },
            ],
        });
        expect(asked.unread.where.AND[0].OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }]);
        expect(asked.latest.where).toMatchObject({ deletedAt: null, type: { not: 'SYSTEM' } });
    });

    test('one aggregate selects the last three distinct active senders per group, including me', async () => {
        const row = (groupId, senderId, minute) => ({ groupId, senderId, _max: { createdAt: at(minute) } });
        const aggregate = jest.fn(async () => [
            row('new', KOFI, 4), row('new', 4, 1), row('new', ME, 2),
            row('new', AMA, 3), row('new', 5, 6), row('read', ME, 5),
            row('read', AMA, 4), row('other', KOFI, 8),
        ]);
        const { prisma } = world({
            groupMessage: { groupBy: (args) => args._max ? aggregate(args) : [] },
        });
        const groups = [LIST[0], {
            ...LIST[1], members: [
                ...LIST[1].members, { userId: KOFI }, { userId: 4 }, { userId: 5, removedAt: at(7) },
            ],
        }, LIST[2]];
        const result = await withGroupActivity(prisma, ME, groups);
        expect(result.map((g) => g.recentSenderIds)).toEqual([[ME], [KOFI, AMA, ME], []]);
        expect(aggregate).toHaveBeenCalledTimes(1);
        expect(aggregate).toHaveBeenCalledWith({
            by: ['groupId', 'senderId'],
            where: expect.objectContaining({
                groupId: { in: ['read', 'new', 'quiet'] }, senderId: { not: null },
                deletedAt: null, type: { notIn: ['SYSTEM', 'GROUP_EVENT', 'SUSU_EVENT'] }, expiresAt: null,
                OR: [{ disappearAfterSeconds: null }, { disappearAfterSeconds: 0 }],
            }),
            _max: { createdAt: true },
        });
    });

    test('missing portrait data does not interrupt the last message or unread count', async () => {
        const { prisma } = world({
            groupMessage: {
                findFirst: async () => message(),
                groupBy: async (args) => {
                    if (args._max) throw new Error('unavailable');
                    return [{ groupId: 'new', _count: { _all: 2 } }];
                },
            },
        });
        const [, fresh] = await withGroupActivity(prisma, ME, LIST);
        expect(fresh).not.toHaveProperty('recentSenderIds');
        expect(fresh).toMatchObject({ unreadCount: 2, latestMessage: { senderId: AMA } });
    });

    test('a count that cannot be read is unknown, not zero, and the list still comes', async () => {
        const down = async () => { throw Object.assign(new Error('no table'), { code: 'P2021' }); };
        const { prisma } = world({ groupReadCursor: { findMany: down } });
        const list = await withGroupActivity(prisma, ME, LIST);
        expect(list.map((g) => g.unreadCount)).toEqual([null, null, null]);
        expect(list[1].latestMessage.id).toBe('m');
    });

    test('a last message that cannot be read is left out, not called empty', async () => {
        const { prisma } = world({
            groupMessage: { findFirst: async () => { throw new Error('down'); }, groupBy: async () => [] },
        });
        const [first] = await withGroupActivity(prisma, ME, LIST);
        expect(first).not.toHaveProperty('latestMessage');
        expect(first.unreadCount).toBe(0);
    });

    test('GET /api/group-chats answers with them', async () => {
        const { prisma } = world();
        const res = { json: jest.fn() };
        const app = { get: (k) => ({ prisma, groupChatService: { listForUser: async () => LIST } }[k]) };
        await groups.list({ app, user: { id: ME } }, res);
        expect(res.json.mock.calls[0][0].groups[1]).toMatchObject({ unreadCount: 4, latestMessage: { content: 'hello' } });
    });
});

describe('a new message', () => {
    const person = (id, extra = {}) => ({ userId: id, user: { id, fcmToken: `tok-${id}`, notificationPrefs: null, ...extra } });
    function world({ members = [person(ME), person(AMA), person(KOFI)] } = {}) {
        const emitted = [];
        const memberReads = [];
        const target = (rooms) => ({
            to: (r) => target(rooms.concat(r)), except: () => target(rooms),
            emit: (event, payload) => emitted.push({ rooms, event, payload }),
        });
        const io = { to: (r) => target([].concat(r)), in: () => ({ allSockets: async () => new Set() }) };
        const stored = async ({ data }) => ({
            id: 'new', createdAt: at(9), ...data, sender: { id: ME, username: 'me', profilePictureUrl: null },
        });
        const prisma = schemaCheckedPrisma({
            groupMember: {
                findUnique: async () => ({ removedAt: null }),
                findFirst: async () => ({ id: 'gm' }),
                findMany: async ({ where }) => {
                    memberReads.push(where);
                    return members.filter((m) => m.userId !== where.userId?.not);
                },
            },
            groupMessage: { create: stored, findFirst: async () => null },
            directMessage: { findUnique: async () => ({ id: 'src', senderId: ME, receiverId: AMA, messageType: 'TEXT', content: 'hello' }) },
            groupChat: {
                update: async () => ({ id: 'g', name: 'Class of 08' }),
                findUnique: async () => ({ name: 'Class of 08' }),
            },
        });
        return { prisma, io, memberReads, activity: () => emitted.filter((e) => e.event === 'group_activity') };
    }
    const overSocket = async (w, body = { content: 'hello' }) => {
        const handlers = {};
        new GroupChatSocketService(w.io, w.prisma).registerHandlers({
            id: 's', user: { id: ME }, rooms: new Set(), on: (e, fn) => { handlers[e] = fn; }, emit: () => {},
        });
        await handlers.send_group_message({ groupId: 'g', localId: 'l1', ...body });
    };
    const overRest = (w) => new GroupChatService(w.prisma, w.io, null).sendMessage({ groupId: 'g', senderId: ME, content: 'hello' });
    const forwarded = (w) => actions.forwardMessage({
        app: { get: (k) => ({ prisma: w.prisma, socketio: w.io }[k]) }, user: { id: ME, username: 'me' },
        body: { messageId: 'src', fromContext: 'direct', toContext: 'group', toConversationId: 'g' },
    }, { status() { return this; }, json() { return this; } });

    beforeEach(() => sendPushNotification.mockClear());

    test.each([['socket', overSocket], ['REST', overRest], ['forward', forwarded]])(
        'by %s reaches every member wherever they are in the app, once', async (_name, send) => {
            const w = world();
            await send(w);
            await flush();
            expect(w.activity()).toEqual([{
                rooms: ['user_1', 'user_2', 'user_3'], event: 'group_activity',
                payload: { groupId: 'g', latestMessage: expect.objectContaining({ id: 'new', content: 'hello', senderId: ME, senderUsername: 'me' }) },
            }]);
        },
    );

    test('only active members are read for it', async () => {
        const w = world();
        await overRest(w);
        await flush();
        expect(w.memberReads).toHaveLength(2); // the lists, and the push
        for (const where of w.memberReads) expect(where).toMatchObject({ groupId: 'g', removedAt: null });
    });

    test('the socket push names the group and the sender', async () => {
        await overSocket(world());
        expect(sendPushNotification.mock.calls.map((c) => c.slice(0, 3))).toEqual([
            ['tok-2', 'Class of 08', 'me: hello'], ['tok-3', 'Class of 08', 'me: hello'],
        ]);
    });

    test('a sticker is named in the push', async () => {
        await overSocket(world(), { type: 'STICKER', stickerAssetPath: 'assets/stickers/static/wave.png' });
        expect(sendPushNotification.mock.calls[0][2]).toBe('me: Sticker');
    });

    test('someone who turned push or chat alerts off gets no push from the socket sender', async () => {
        await overSocket(world({
            members: [
                person(AMA, { notificationPrefs: { pushEnabled: false } }),
                person(KOFI, { notificationPrefs: { pushEnabled: true, categories: { chat: false } } }),
            ],
        }));
        expect(sendPushNotification).not.toHaveBeenCalled();
    });
});
