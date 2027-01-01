// =============================================================================
// Private message stars.
//
// A star was one flag on the message: starring showed it to everyone in the
// chat, and anyone could clear another person's. Each person now has their own
// (services/messageStarService.js). The real controllers and services run here
// over an in-memory store that knows only the columns of schema.prisma. Every
// message in it carries the old shared flag, which must never reach anyone.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const actions = require('../controllers/messageActionController');
const direct = require('../controllers/directMessageController');
const groups = require('../controllers/groupChatController');
const { GroupChatService } = require('../services/groupChatService');
const chat = require('../controllers/chatController');
const trades = require('../controllers/tradeController');
const admin = require('../controllers/adminController');
const { STATEMENTS } = require('../services/accountDeletion/erasurePlan');
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');

const AMA = 1;
const KOJO = 2;
const STRANGER = 3;
const COLUMN = { direct: 'directMessageId', group: 'groupMessageId', trade: 'tradeMessageId' };
const CONTEXTS = Object.keys(COLUMN);

function store() {
    const old = { isStarred: true, isPinned: false, deletedAt: null, expiresAt: null, content: 'hello', createdAt: new Date() };
    const t = {
        DirectMessage: ['d1', 'd2'].map((id) => ({ ...old, id, friendshipId: 'f', senderId: AMA, receiverId: KOJO, messageType: 'TEXT' })),
        GroupMessage: ['g1', 'g2'].map((id) => ({ ...old, id, groupId: 'g', senderId: AMA, type: 'TEXT' })),
        Message: [
            { ...old, id: 't1', conversationId: 'c', tradeId: 7, senderId: AMA, messageType: 'TEXT' },
            { ...old, id: 't2', conversationId: 'c', tradeId: null, senderId: AMA, messageType: 'TEXT' },
        ],
        GroupMember: [AMA, KOJO].map((userId) => ({ groupId: 'g', userId, removedAt: null })),
        MessageStar: [],
    };
    const trade = { id: 7, userId: AMA, vendorId: KOJO, vendor: { id: KOJO, username: 'kojo' }, user: { id: AMA, username: 'ama' }, vendorPaymentDetails: { a: 1 } };
    const participants = [{ id: AMA }, { id: KOJO }];
    const context = { DirectMessage: 'direct', GroupMessage: 'group', Message: 'trade' };

    const matches = (model, row, where = {}) => Object.entries(where).every(([key, want]) => {
        if (key === 'AND') return want.every((w) => matches(model, row, w));
        if (key === 'OR') return want.some((w) => matches(model, row, w));
        if (key.includes('_')) return matches(model, row, want);
        if (!SCHEMA[model].fields[key]) throw new Error(`Unknown field ${model}.${key}`);
        if (key === 'stars') return t.MessageStar.some((s) => s[COLUMN[context[model]]] === row.id && matches('MessageStar', s, want.some));
        if (key === 'trade') return row.tradeId === trade.id && want.OR.some((o) => Object.entries(o).every(([k, v]) => trade[k] === v));
        if (key === 'conversation') return participants.some((p) => p.id === want.participants.some.id);
        if (want && typeof want === 'object') {
            if (want.in) return want.in.includes(row[key]);
            if (want.gt instanceof Date) return row[key] > want.gt;
            if (want.contains) return row[key].includes(want.contains);
            throw new Error(`Unknown filter on ${key}`);
        }
        return row[key] === want;
    });
    const delegate = (model) => ({
        findMany: jest.fn(async ({ where } = {}) => t[model].filter((r) => matches(model, r, where)).map((r) => ({ ...r }))),
        findUnique: jest.fn(async ({ where }) => {
            const row = t[model].find((r) => matches(model, r, where));
            return row ? { ...row } : null;
        }),
        findFirst: jest.fn(async ({ where }) => t[model].find((r) => matches(model, r, where)) || null),
        count: jest.fn(async ({ where }) => t[model].filter((r) => matches(model, r, where)).length),
        update: jest.fn(async ({ where, data }) => ({ ...Object.assign(t[model].find((r) => matches(model, r, where)), data) })),
    });
    const prisma = {
        directMessage: delegate('DirectMessage'),
        groupMessage: delegate('GroupMessage'),
        message: delegate('Message'),
        groupMember: delegate('GroupMember'),
        friendship: { findUnique: async () => ({ requesterId: AMA, addresseeId: KOJO, status: 'ACCEPTED' }) },
        groupChat: { findUnique: async () => ({ disappearAfterSeconds: null }) },
        trade: { findUnique: async () => trade },
        conversation: { findUnique: async () => ({ id: 'c', participants, messages: t.Message.map((m) => ({ ...m })) }) },
        messageStar: {
            findMany: delegate('MessageStar').findMany,
            deleteMany: jest.fn(async ({ where }) => {
                const gone = t.MessageStar.filter((s) => matches('MessageStar', s, where));
                gone.forEach((s) => t.MessageStar.splice(t.MessageStar.indexOf(s), 1));
                return { count: gone.length };
            }),
            create: jest.fn(async ({ data }) => {
                Object.keys(data).forEach((k) => { if (!SCHEMA.MessageStar.fields[k]) throw new Error(`Unknown field ${k}`); });
                if (t.MessageStar.some((s) => matches('MessageStar', s, data))) throw Object.assign(new Error('unique'), { code: 'P2002' });
                t.MessageStar.push({ ...data });
                return data;
            }),
        },
    };
    return { prisma, t };
}

async function call(db, handler, userId, { params = {}, body = {}, query = {} } = {}) {
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    const io = { to: () => io, emit: jest.fn() };
    await handler({ app: { get: (k) => ({ prisma: db.prisma, socketio: io }[k]) }, params, body, query, user: { id: userId, role: 'USER' } }, res);
    // A star is announced to nobody; an edit is announced without one.
    if (handler === actions.toggleStar) expect(io.emit).not.toHaveBeenCalled();
    expect(JSON.stringify(io.emit.mock.calls)).not.toContain('tarred');
    return out;
}
const first = { direct: 'd1', group: 'g1', trade: 't1' };
const toggle = (db, userId, context, id = first[context]) => call(db, actions.toggleStar, userId, { params: { context, id } });
const listed = async (db, userId) => (await call(db, actions.getStarredMessages, userId)).body.data.map((m) => m.id).sort();
const mine = (messages) => messages.filter((m) => { expect(typeof m.isStarred).toBe('boolean'); return m.isStarred; }).map((m) => m.id);

// Every route that returns stored messages with a star on them.
const READS = [
    ['direct chat', 'direct', async (db, u) => (await call(db, direct.getMessages, u, { params: { friendshipId: 'f' } })).body.messages],
    ['group chat', 'group', async (db, u) => (await call(db, groups.getGroupMessagesPaginated, u, { params: { groupId: 'g' } })).body.messages],
    ['group chat, older route', 'group', async (db, u) => (await new GroupChatService(db.prisma, null, null).listMessages({ groupId: 'g', userId: u })).messages],
    ['trade chat', 'trade', async (db, u) => (await call(db, chat.getChatHistory, u, { params: { tradeId: '7' } })).body.messages],
    ['trade chat, paged', 'trade', async (db, u) => (await call(db, chat.getChatHistory, u, { params: { tradeId: '7' }, query: { limit: '20' } })).body.messages],
    ['trade details', 'trade', async (db, u) => (await call(db, trades.getTradeDetails, u, { params: { id: '7' } })).body.messages],
    ['direct search', 'direct', async (db, u) => (await call(db, actions.searchMessages, u, { body: { query: 'hello', context: 'direct' } })).body.data],
    ['group search', 'group', async (db, u) => (await call(db, actions.searchMessages, u, { body: { query: 'hello', context: 'group' } })).body.data],
];

describe('deadlines on search results and starred messages', () => {
    const search = (db) => call(db, actions.searchMessages, AMA, { body: { query: 'hello' } });
    const stars = (db) => call(db, actions.getStarredMessages, AMA);

    test.each([['search', search], ['stars', stars]])('%s drops hits expiring while badges are read', async (_, read) => {
        const db = store();
        await toggle(db, AMA, 'direct');
        await toggle(db, AMA, 'group');
        const expiry = new Date(Date.now() + 60000);
        for (const row of [db.t.DirectMessage[0], db.t.GroupMessage[0]]) {
            row.expiresAt = expiry;
            row.mediaUrl = 'https://example.org/private';
        }
        const live = await read(db);
        expect(live.status).toBe(200);
        const hits = live.body.data.filter((m) => m.expiresAt != null);
        expect(hits.map((m) => m.id).sort()).toEqual(['d1', 'g1']);
        expect(hits.every((m) => m.expiresAt === expiry)).toBe(true);
        const clock = jest.spyOn(Date, 'now');
        try {
            db.prisma.user = { findMany: async () => {
                clock.mockReturnValue(expiry.getTime());
                return [];
            } };
            const due = await read(db);
            expect(due.status).toBe(200);
            expect(due.body.data.some((m) => m.id === 'd1' || m.id === 'g1')).toBe(false);
            expect(JSON.stringify(due.body)).not.toContain('example.org/private');
        } finally {
            clock.mockRestore();
        }
    });

    test('retained records ignore old timers in stars but stay out of ordinary search', async () => {
        const db = store();
        await toggle(db, AMA, 'direct');
        await toggle(db, AMA, 'group');
        const expiresAt = new Date(0);
        Object.assign(db.t.DirectMessage[0], { messageType: 'TICKET_LINK', expiresAt });
        Object.assign(db.t.GroupMessage[0], { type: 'FINANCE_MOMENT', expiresAt });
        const saved = await stars(db);
        expect(saved.status).toBe(200);
        expect(saved.body.data.map((m) => m.id).sort()).toEqual(['d1', 'g1']);
        for (const row of saved.body.data) expect(row.expiresAt).toBeNull();
        const matches = await search(db);
        expect(matches.body.data.map((m) => m.id).sort()).toEqual(['d2', 'g2']);
        for (const row of matches.body.data) expect(row.expiresAt).toBeNull();
        db.t.DirectMessage[0].deletedAt = new Date();
        expect(await listed(db, AMA)).toEqual(['g1']);
    });
});

describe.each(READS)('%s', (_name, context, read) => {
    test('shows each person their own stars only, and never the old shared flag', async () => {
        const db = store();
        expect(mine(await read(db, AMA))).toEqual([]);
        await toggle(db, AMA, context);
        expect(mine(await read(db, AMA))).toEqual([first[context]]);
        expect(mine(await read(db, KOJO))).toEqual([]);
        expect(await read(db, KOJO)).toHaveLength(2);
    });

    test('still opens, with no stars, before the migration is applied', async () => {
        const noTable = store();
        noTable.prisma.messageStar.findMany.mockRejectedValue(Object.assign(new Error('no table'), { code: 'P2021' }));
        expect(mine(await read(noTable, AMA))).toEqual([]);
        const noModel = store();
        delete noModel.prisma.messageStar;
        expect(await read(noModel, AMA)).toHaveLength(2);
    });
});

describe.each(CONTEXTS)('starring a %s message', (context) => {
    test('stores a star for the caller alone and leaves the message untouched', async () => {
        const db = store();
        const before = JSON.stringify([db.t.DirectMessage, db.t.GroupMessage, db.t.Message]);
        expect(await toggle(db, AMA, context)).toEqual({ status: 200, body: { success: true, data: { id: first[context], isStarred: true } } });
        expect(db.t.MessageStar).toEqual([{ userId: AMA, [COLUMN[context]]: first[context] }]);
        expect(JSON.stringify([db.t.DirectMessage, db.t.GroupMessage, db.t.Message])).toBe(before);
    });

    test('one person removing theirs keeps the other\'s', async () => {
        const db = store();
        await toggle(db, AMA, context);
        await toggle(db, KOJO, context);
        expect((await toggle(db, AMA, context)).body.data.isStarred).toBe(false);
        expect(await listed(db, AMA)).toEqual([]);
        expect(await listed(db, KOJO)).toEqual([first[context]]);
    });

    test('a stranger gets 404 and nothing is stored', async () => {
        const db = store();
        expect((await toggle(db, STRANGER, context)).status).toBe(404);
        expect(db.t.MessageStar).toEqual([]);
    });

    test('two requests at once end starred, once', async () => {
        const db = store();
        const real = db.prisma.messageStar.create.getMockImplementation();
        db.prisma.messageStar.create.mockImplementationOnce(async (args) => { await real(args); return real(args); });
        const out = await toggle(db, AMA, context);
        expect(out.body.data.isStarred).toBe(true);
        expect(db.t.MessageStar).toHaveLength(1);
    });

    test('a message swept away meanwhile is 404; missing storage is 503; another fault is 500', async () => {
        for (const [code, status] of [['P2003', 404], ['P2021', 503], [undefined, 500]]) {
            const db = store();
            db.prisma.messageStar.create.mockRejectedValueOnce(Object.assign(new Error('x'), { code }));
            const out = await toggle(db, AMA, context);
            expect(out.status).toBe(status);
            expect(out.body.success).toBe(false);
        }
    });
});

describe('the starred list', () => {
    test('is empty for everyone at first, whatever the old flag says', async () => {
        const db = store();
        expect(await listed(db, AMA)).toEqual([]);
        expect(await listed(db, KOJO)).toEqual([]);
    });

    test('holds the caller\'s stars from all three kinds of chat', async () => {
        const db = store();
        for (const context of CONTEXTS) await toggle(db, AMA, context);
        await toggle(db, KOJO, 'trade', 't2');
        expect(await listed(db, AMA)).toEqual(['d1', 'g1', 't1']);
        expect(await listed(db, KOJO)).toEqual(['t2']);
    });

    test('drops a group the caller has left and a message that was deleted', async () => {
        const db = store();
        await toggle(db, KOJO, 'group');
        await toggle(db, KOJO, 'direct');
        db.t.GroupMember.find((m) => m.userId === KOJO).removedAt = new Date();
        db.t.DirectMessage[0].deletedAt = new Date();
        expect(await listed(db, KOJO)).toEqual([]);
        expect((await toggle(db, KOJO, 'group')).status).toBe(404);
    });

    test('answers 503 while the storage is missing, never an empty list', async () => {
        const db = store();
        delete db.prisma.messageStar;
        expect((await call(db, actions.getStarredMessages, AMA)).status).toBe(503);
    });
});

describe('other places the old flag went out', () => {
    test.each([['edit', direct.editMessage, { newContent: 'new' }], ['delete', direct.deleteMessage, {}]])('the answer to a direct %s carries the author\'s own star', async (_what, handler, body) => {
        const db = store();
        await toggle(db, KOJO, 'direct');
        expect((await call(db, handler, AMA, { params: { id: 'd1' }, body })).body.message.isStarred).toBe(false);
        await toggle(db, AMA, 'direct', 'd2');
        expect((await call(db, handler, AMA, { params: { id: 'd2' }, body })).body.message.isStarred).toBe(true);
    });

    test.each([['disputes', admin.getAllDisputes], ['live trades', admin.getLiveTrades]])('the admin list of %s does not read it', async (_what, handler) => {
        const db = store();
        db.prisma.trade = { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) };
        await call(db, handler, STRANGER);
        expect(db.prisma.trade.findMany.mock.calls[0][0].include.messages.omit).toEqual({ isStarred: true });
    });
});

test('a failed star lookup is an error, not "no stars"', async () => {
    const db = store();
    db.prisma.messageStar.findMany.mockRejectedValue(new Error('down'));
    expect((await call(db, direct.getMessages, AMA, { params: { friendshipId: 'f' } })).status).toBe(500);
    const edit = await call(db, direct.editMessage, AMA, { params: { id: 'd1' }, body: { newContent: 'new' } });
    expect(edit.status).toBe(500);
    expect(db.t.DirectMessage[0].content).toBe('hello'); // refused before anything changed
});

test('erasing an account deletes that person\'s stars and nobody else\'s', () => {
    const statements = STATEMENTS.filter((s) => s.model === 'messageStar');
    expect(statements.map((s) => [s.kind, s.where(AMA)])).toEqual([['DELETE', { userId: AMA }]]);
});

describe('the migration on a PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    beforeAll(() => {
        const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/message-stars-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    }, 90000);

    test('makes the columns and keys of the Prisma model', () => {
        const model = Object.entries(SCHEMA.MessageStar.fields).filter(([, f]) => !f.relation);
        expect(seen.columns).toEqual(model.map(([name, f]) => ({ name, nullable: f.optional ? 'YES' : 'NO' })));
        expect(seen.indexes).toEqual([
            'MessageStar_directMessageId_userId_key', 'MessageStar_groupMessageId_userId_key', 'MessageStar_pkey',
            'MessageStar_tradeMessageId_userId_key', 'MessageStar_userId_idx',
        ]);
    });

    test('gives nobody a star from the old flag, and leaves that column alone', () => {
        expect(seen.starsAtStart).toBe(0);
        expect(seen.oldFlagKept).toBe(true);
    });

    test('holds one star per person per message, on exactly one real message', () => {
        expect(seen.inserts).toEqual({
            direct: 'accepted', group: 'accepted', trade: 'accepted', otherPerson: 'accepted', otherMessage: 'accepted',
            directAgain: '23505', groupAgain: '23505', tradeAgain: '23505',
            noMessage: '23514', twoMessages: '23514', missingMessage: '23503', missingUser: '23503',
        });
    });

    test('stars go with the person or the message', () => {
        expect(seen.afterUserDeleted).toEqual(['1 direct:m', '1 group:m', '1 trade:m', '1 direct:n']);
        expect(seen.afterMessageDeleted).toEqual({
            DirectMessage: ['1 group:m', '1 trade:m', '1 direct:n'],
            GroupMessage: ['1 trade:m', '1 direct:n'],
            Message: ['1 direct:n'],
        });
    });
});
