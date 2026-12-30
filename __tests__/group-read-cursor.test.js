// =============================================================================
// Group read marks: who may move one, to what, and what the group is told.
//
// The marks were written to a table the schema did not have, so nothing was
// saved or announced and the read list answered 503. The rules now live in
// services/groupReadCursorService.js; the real socket handlers and the real
// controller run here over an in-memory store.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const logger = require('../src/config/logger');
const ChatSocketService = require('../services/chatSocketService');
const GroupChatSocketService = require('../services/groupChatSocketService');
const { getGroupReadStatus } = require('../controllers/groupChatController');
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');

const AMA = 1;
const KOJO = 2;
const GONE = 3;
const STRANGER = 4;
const at = (second) => new Date(Date.UTC(2026, 11, 22, 10, 0, second));

// Evaluates the filters the service uses, and refuses a cursor field the schema
// does not have.
const comparable = (v) => (v instanceof Date ? v.getTime() : v);
function matches(row, where) {
    return Object.entries(where).every(([key, want]) => {
        if (key === 'OR') return want.some((w) => matches(row, w));
        if (!(key in row)) throw new Error(`Unknown field ${key}`);
        const have = comparable(row[key]);
        if (want && typeof want === 'object' && !(want instanceof Date)) {
            return Object.entries(want).every(([op, v]) => {
                if (op === 'lt') return have < comparable(v);
                if (op === 'in') return v.includes(have);
                throw new Error(`Unknown filter ${op}`);
            });
        }
        return have === comparable(want);
    });
}

function store() {
    const members = [
        { groupId: 'g', userId: AMA, removedAt: null },
        { groupId: 'g', userId: KOJO, removedAt: null },
        { groupId: 'g', userId: GONE, removedAt: at(0) },
        { groupId: 'h', userId: STRANGER, removedAt: null },
    ];
    const messages = [
        { id: 'm1', groupId: 'g', createdAt: at(1) },
        { id: 'm2', groupId: 'g', createdAt: at(2) },
        { id: 'm3-a', groupId: 'g', createdAt: at(3) },
        { id: 'm3-b', groupId: 'g', createdAt: at(3) },
        { id: 'other', groupId: 'h', createdAt: at(9) },
    ];
    const cursors = [];
    const known = (data) => Object.keys(data).forEach((k) => {
        const field = SCHEMA.GroupReadCursor.fields[k];
        if (!field || field.relation) throw new Error(`Unknown cursor field ${k}`);
    });
    const prisma = {
        groupMember: {
            findFirst: jest.fn(async ({ where }) => members.find((m) => matches(m, where)) || null),
            findMany: jest.fn(async ({ where }) => members.filter((m) => matches(m, where))),
        },
        groupMessage: { findFirst: jest.fn(async ({ where }) => messages.find((m) => matches(m, where)) || null) },
        groupReadCursor: {
            updateMany: jest.fn(async ({ where, data }) => {
                known(data);
                const hit = cursors.filter((c) => matches(c, where));
                hit.forEach((c) => Object.assign(c, data));
                return { count: hit.length };
            }),
            createMany: jest.fn(async ({ data, skipDuplicates }) => {
                if (data.length !== 1) throw new Error('Expected one read mark');
                const [mark] = data;
                known(mark);
                if (cursors.some((c) => c.groupId === mark.groupId && c.userId === mark.userId)) {
                    if (skipDuplicates) return { count: 0 };
                    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
                }
                cursors.push({ ...mark });
                return { count: 1 };
            }),
            findMany: jest.fn(async ({ where, select }) => {
                known(Object.fromEntries(Object.entries(select).filter(([k]) => k !== 'user')));
                return cursors.filter((c) => matches(c, where)).map((c) => ({ ...c, user: { id: c.userId, username: `u${c.userId}` } }));
            }),
        },
    };
    return { prisma, members, messages, cursors };
}

function connect(userId, db = store()) {
    const emitted = [];
    const io = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };
    const handlers = {};
    const socket = { user: { id: userId }, rooms: new Set(), on: (event, fn) => { handlers[event] = fn; }, emit: () => {} };
    new ChatSocketService(io, db.prisma).registerHandlers(socket);
    new GroupChatSocketService(io, db.prisma).registerHandlers(socket);
    return { ...db, emitted, fire: (event, data) => handlers[event](data) };
}

const WAYS = [
    ['mark_messages_read', (groupId, id) => ({ context: 'group', contextId: groupId, upToMessageId: id })],
    ['group_mark_read', (groupId, id) => ({ groupId, lastMessageId: id })],
];

beforeEach(() => jest.clearAllMocks());

describe.each(WAYS)('%s', (event, body) => {
    test('stores the member\'s mark and tells the group under both event names', async () => {
        const w = connect(AMA);
        await w.fire(event, { ...body('g', 'm2'), userId: KOJO });
        expect(w.cursors).toEqual([{ groupId: 'g', userId: AMA, lastReadMsgId: 'm2', lastReadMsgAt: at(2), lastReadAt: expect.any(Date) }]);
        const readAt = w.cursors[0].lastReadAt;
        expect(w.emitted).toEqual([
            { room: 'group_g', event: 'group_messages_read', payload: { groupId: 'g', readerUserId: AMA, upToMessageId: 'm2', readAt } },
            { room: 'group_g', event: 'group_read_cursor_updated', payload: { groupId: 'g', userId: AMA, lastMessageId: 'm2', readAt } },
        ]);
    });

    test('moves forward, and an older or repeated message changes and announces nothing', async () => {
        const w = connect(AMA);
        await w.fire(event, body('g', 'm1'));
        await w.fire(event, body('g', 'm2'));
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
        const before = { ...w.cursors[0] };
        const told = w.emitted.length;
        await w.fire(event, body('g', 'm1'));
        await w.fire(event, body('g', 'm2'));
        expect(w.cursors).toEqual([before]);
        expect(w.emitted).toHaveLength(told);
    });

    test.each([
        ['a stranger', STRANGER, 'g', 'm1'],
        ['a removed member', GONE, 'g', 'm1'],
        ['a member naming another group\'s message', AMA, 'g', 'other'],
        ['a member naming a message that does not exist', AMA, 'g', 'nope'],
        ['a member with an empty message id', AMA, 'g', ''],
        ['a member with no message id', AMA, 'g', undefined],
        ['a filter in place of the message id', AMA, 'g', { not: '' }],
        ['a filter in place of the group id', AMA, { not: '' }, 'm1'],
    ])('%s stores and announces nothing', async (_who, userId, groupId, messageId) => {
        const w = connect(userId);
        await w.fire(event, body(groupId, messageId));
        expect(w.cursors).toEqual([]);
        expect(w.emitted).toEqual([]);
        expect(logger.error).not.toHaveBeenCalled();
    });

    test('nothing is announced when the mark could not be stored', async () => {
        const w = connect(AMA);
        w.prisma.groupReadCursor.updateMany.mockRejectedValueOnce(new Error('down'));
        await w.fire(event, body('g', 'm1'));
        expect(w.emitted).toEqual([]);
        expect(logger.error).toHaveBeenCalled();
    });
});

describe('the position', () => {
    const mark = (w, id) => w.fire('group_mark_read', { groupId: 'g', lastMessageId: id });

    test('messages of the same millisecond keep one order', async () => {
        const w = connect(AMA);
        await mark(w, 'm3-a');
        await mark(w, 'm3-b');
        await mark(w, 'm3-a');
        expect(w.cursors[0].lastReadMsgId).toBe('m3-b');
    });

    test('is kept after the message it names has disappeared', async () => {
        const w = connect(AMA);
        await mark(w, 'm2');
        w.messages.splice(w.messages.findIndex((m) => m.id === 'm2'), 1);
        await mark(w, 'm1');
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
        await mark(w, 'm3-a');
        expect(w.cursors[0].lastReadMsgId).toBe('m3-a');
    });

    test.each([['m1', 'm2', 2], ['m2', 'm1', 4]])('a first mark (%s) that loses the race to %s still ends at the newer one', async (mine, theirs, told) => {
        const w = connect(AMA);
        const { createMany } = w.prisma.groupReadCursor;
        const real = createMany.getMockImplementation();
        createMany.mockImplementationOnce(async (args) => {
            await mark(w, theirs); // the other device commits first
            return real(args);
        });
        await mark(w, mine);
        expect(w.cursors).toHaveLength(1);
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
        // Only a mark that moved the position is announced (two events each).
        expect(w.emitted).toHaveLength(told);
    });

    test('an older device can insert just after the newer update misses', async () => {
        const w = connect(AMA);
        const { updateMany } = w.prisma.groupReadCursor;
        const real = updateMany.getMockImplementation();
        updateMany.mockImplementationOnce(async (args) => {
            const missed = await real(args);
            await mark(w, 'm1');
            return missed;
        });
        await mark(w, 'm2');
        expect(w.cursors).toHaveLength(1);
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
        expect(w.emitted.filter((e) => e.event === 'group_messages_read')
            .map((e) => e.payload.upToMessageId)).toEqual(['m1', 'm2']);
    });

    test('the two socket protocols can race to mark the same message once', async () => {
        const w = connect(AMA);
        await Promise.all(WAYS.map(([event, body]) => w.fire(event, body('g', 'm2'))));
        expect(w.cursors).toHaveLength(1);
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
        expect(w.emitted.map((e) => e.event)).toEqual(['group_messages_read', 'group_read_cursor_updated']);
        expect(logger.error).not.toHaveBeenCalled();
    });

    test('is not reset when a member leaves and is added again', async () => {
        const w = connect(AMA);
        await mark(w, 'm2');
        const me = w.members.find((m) => m.userId === AMA);
        me.removedAt = at(5);
        await mark(w, 'm3-a');
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
        me.removedAt = null;
        await mark(w, 'm1');
        expect(w.cursors[0].lastReadMsgId).toBe('m2');
    });
});

describe('GET /api/group-chats/:groupId/read-status', () => {
    const cursor = (userId) => ({ groupId: 'g', userId, lastReadMsgId: 'm1', lastReadMsgAt: at(1), lastReadAt: at(4) });
    async function read(db, userId) {
        const out = { status: 200, body: null };
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
        await getGroupReadStatus({ app: { get: () => db.prisma }, params: { groupId: 'g' }, user: { id: userId } }, res);
        return out;
    }

    test('a member sees the marks of the current members only', async () => {
        const db = store();
        db.cursors.push(cursor(KOJO), cursor(GONE));
        const out = await read(db, AMA);
        expect(out.status).toBe(200);
        expect(out.body).toEqual({ success: true, cursors: [{ ...cursor(KOJO), user: { id: KOJO, username: 'u2' } }] });
    });

    test.each([['a stranger', STRANGER], ['a removed member', GONE]])('%s gets 403 and no mark is read', async (_who, userId) => {
        const db = store();
        expect((await read(db, userId)).status).toBe(403);
        expect(db.prisma.groupReadCursor.findMany).not.toHaveBeenCalled();
    });

    test('answers 503 while the storage is missing, never an empty list', async () => {
        const noTable = store();
        noTable.prisma.groupReadCursor.findMany.mockRejectedValueOnce(Object.assign(new Error('no table'), { code: 'P2021' }));
        expect((await read(noTable, AMA)).status).toBe(503);
        const noModel = store();
        delete noModel.prisma.groupReadCursor;
        expect((await read(noModel, AMA)).status).toBe(503);
        expect((await read(noModel, STRANGER)).status).toBe(403);
    });

    test('any other fault is a 500', async () => {
        const db = store();
        db.prisma.groupReadCursor.findMany.mockRejectedValueOnce(new Error('down'));
        expect((await read(db, AMA)).status).toBe(500);
    });
});

describe('the migration on a PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    beforeAll(() => {
        const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/group-read-cursor-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    }, 90000);

    test('makes the columns of the Prisma model, all required', () => {
        const model = Object.entries(SCHEMA.GroupReadCursor.fields).filter(([, f]) => !f.relation).map(([name]) => name);
        expect(seen.columns).toEqual(model.map((name) => ({ name, nullable: 'NO' })));
    });

    test('holds one mark per member per group, for real groups and people only', () => {
        expect(seen.inserts).toEqual({
            first: 'accepted', otherMember: 'accepted', otherGroup: 'accepted',
            repeated: '23505', missingGroup: '23503', missingUser: '23503',
        });
    });

    test('marks go with the person or the group', () => {
        expect(seen.afterUserDeleted).toEqual(['g:1', 'h:1']);
        expect(seen.afterGroupDeleted).toEqual(['g:1']);
    });
});
