// =============================================================================
// Private team chat: /api/business-os/employees/team
//
// The real router, service, business selection and ban guard run over an
// in-memory stand-in for the five tables they read. What is pinned here is who
// may see and write what; that decision is made again on every request, so most
// tests change a record between two calls and look at the second answer.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        const id = Number(req.headers['x-test-user']);
        if (!id) return res.status(401).json({ success: false });
        req.user = { id, role: req.headers['x-test-role'] || 'USER' };
        return next();
    },
    adminOnly: (_req, _res, next) => next(),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const logger = require('../src/config/logger');
const router = require('../routes/businessOSTeamChatRoutes');

const TEAM = '/api/business-os/employees/team';
const OWNER = 1; const AMA = 2; const KOFI = 3; const ESI = 4; const YAW = 5; const STRANGER = 9;

const hit = (value, cond) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        return Object.entries(cond).every(([op, x]) => {
            if (op === 'in') return x.includes(value);
            if (op === 'notIn') return !x.includes(value);
            throw new Error(`stub: unsupported operator ${op}`);
        });
    }
    return cond === null ? value === null || value === undefined : value === cond;
};
const match = (row, where = {}) => Object.entries(where).every(([k, c]) => (k === 'OR' ? c.some((w) => match(row, w)) : hit(row[k], c)));

function world() {
    const user = (id, username, extra = {}) => ({ id, username, displayName: null, isDeleted: false, banStatus: 'ACTIVE', ...extra });
    const db = {
        users: [user(OWNER, 'nana', { displayName: 'Nana Owusu' }), user(AMA, 'ama'), user(KOFI, 'kofi'), user(ESI, 'esi'), user(YAW, 'yaw'), user(STRANGER, 'stranger')],
        businesses: [{ id: 'biz-a', userId: OWNER }, { id: 'biz-b', userId: YAW }],
        employees: [],
        shifts: [],
        messages: [],
    };
    const hire = (id, businessProfileId, userId, extra = {}) => db.employees.push({
        id, businessProfileId, userId, role: 'STAFF', status: 'ACTIVE', title: null, permissions: [], roleAssignments: [],
        hireDate: new Date('2026-01-01'), ...extra,
    });
    hire('emp-ama', 'biz-a', AMA, { title: 'Head waiter' });
    hire('emp-kofi', 'biz-a', KOFI);
    hire('emp-esi', 'biz-a', ESI);

    const withUser = (r) => r && { ...r, user: db.users.find((u) => u.id === r.userId) };
    const employees = (where) => db.employees.filter((e) => match(e, where)).map((e) => ({ ...withUser(e), businessProfile: { id: e.businessProfileId } }));
    let clock = Date.parse('2026-12-21T09:00:00Z');
    const prisma = {
        db,
        hire,
        user: { findUnique: jest.fn(async ({ where }) => db.users.find((u) => u.id === where.id) || null) },
        businessProfile: {
            findUnique: jest.fn(async ({ where }) => withUser(db.businesses.find((b) => b.id === where.id)) || null),
            findFirst: jest.fn(async ({ where }) => db.businesses.find((b) => match(b, where)) || null),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => employees(where)[0] || null),
            findMany: jest.fn(async ({ where }) => employees(where)),
        },
        shift: { findMany: jest.fn(async ({ where }) => db.shifts.filter((s) => match(s, where))) },
        businessTeamMessage: {
            findUnique: jest.fn(async ({ where }) => db.messages.find((m) => match(m, where.senderId_requestId)) || null),
            findMany: jest.fn(async ({ where, take }) => db.messages.filter((m) => match(m, where)).sort((a, b) => b.createdAt - a.createdAt).slice(0, take)),
            groupBy: jest.fn(async ({ by: [key], where }) => {
                const max = new Map();
                for (const m of db.messages.filter((x) => match(x, where))) if (!max.has(m[key]) || m.createdAt > max.get(m[key])) max.set(m[key], m.createdAt);
                return [...max].map(([id, createdAt]) => ({ [key]: id, _max: { createdAt } }));
            }),
            create: jest.fn(async ({ data }) => {
                if (db.messages.some((m) => m.senderId === data.senderId && m.requestId === data.requestId)) throw Object.assign(new Error('unique'), { code: 'P2002' });
                clock += 1000;
                const row = { id: `msg-${db.messages.length + 1}`, createdAt: new Date(clock), ...data };
                db.messages.push(row);
                return row;
            }),
        },
    };
    return prisma;
}

let prisma; let app; let adminScope;
beforeEach(() => {
    jest.clearAllMocks();
    adminScope = null;
    prisma = world();
    app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use((req, _res, next) => { if (adminScope) req.adminBusinessScope = adminScope; next(); });
    app.use('/api/business-os', router);
});

const as = (req, userId, biz = 'biz-a') => {
    req.set('x-test-user', String(userId));
    if (biz) req.set('x-azaman-business', biz);
    return req;
};
const team = (userId, biz) => as(request(app).get(TEAM), userId, biz);
const read = (userId, member, biz) => as(request(app).get(`${TEAM}/${member}/messages`), userId, biz);
const send = (userId, member, body, biz) => as(request(app).post(`${TEAM}/${member}/messages`), userId, biz).send(body);
const ids = (res) => res.body.members.map((m) => m.id).sort();
const employee = (id) => prisma.db.employees.find((e) => e.id === id);
const atOutlets = (...outlets) => outlets.map((locationId) => ({
    businessProfileId: 'biz-a', locationId, grants: [], revokes: [], limits: {},
    role: { key: 'WAITER', label: 'Waiter', permissions: [], limits: {}, archivedAt: null },
}));

describe('the list of people', () => {
    test('has exactly the agreed fields, leaves out the caller, and names the owner "owner"', async () => {
        prisma.db.shifts.push({ businessProfileId: 'biz-a', userId: KOFI, status: 'LATE', clockOutTime: null });
        const sent = await send(KOFI, 'emp-ama', { text: 'Table 4 is ready', requestId: 'k1' });
        const res = await team(AMA);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.body).toEqual({
            success: true,
            members: [
                { id: 'emp-kofi', name: 'kofi', role: 'Staff', onDuty: true, lastMessageAt: sent.body.message.createdAt },
                { id: 'emp-esi', name: 'esi', role: 'Staff', onDuty: false, lastMessageAt: null },
                { id: 'owner', name: 'Nana Owusu', role: 'Owner', onDuty: false, lastMessageAt: null },
            ],
        });
    });

    test('the owner sees the staff and not themselves, even with an employee row of their own', async () => {
        prisma.hire('emp-owner', 'biz-a', OWNER);
        expect(ids(await team(OWNER))).toEqual(['emp-ama', 'emp-esi', 'emp-kofi']);
        expect(ids(await team(AMA))).toEqual(['emp-esi', 'emp-kofi', 'owner']);
        expect((await read(AMA, 'emp-owner')).status).toBe(404);
    });

    test('the last message time covers both directions but never a conversation between two others', async () => {
        await send(KOFI, 'emp-esi', { text: 'private', requestId: 'k1' });
        expect((await team(AMA)).body.members.every((m) => m.lastMessageAt === null)).toBe(true);
        const mine = await send(AMA, 'emp-esi', { text: 'hi', requestId: 'a1' });
        const esi = (await team(AMA)).body.members.find((m) => m.id === 'emp-esi');
        expect(esi.lastMessageAt).toBe(mine.body.message.createdAt);
    });

    test.each(['SUSPENDED', 'TERMINATED', 'ON_LEAVE'])('%s staff and closed accounts are not listed', async (status) => {
        employee('emp-kofi').status = status;
        prisma.db.users.find((u) => u.id === ESI).isDeleted = true;
        expect(ids(await team(AMA))).toEqual(['owner']);
    });
});

describe('a conversation', () => {
    test('both people see it, each with their own "mine", oldest first, in the agreed shape', async () => {
        await send(AMA, 'emp-kofi', { text: '  Cover for me?  ', requestId: 'a1' });
        await send(KOFI, 'emp-ama', { text: 'Yes', requestId: 'k1' });
        const ama = (await read(AMA, 'emp-kofi')).body;
        expect(ama).toEqual({ success: true, messages: [
            { id: 'msg-1', text: 'Cover for me?', mine: true, createdAt: '2026-12-21T09:00:01.000Z' },
            { id: 'msg-2', text: 'Yes', mine: false, createdAt: '2026-12-21T09:00:02.000Z' },
        ] });
        expect((await read(KOFI, 'emp-ama')).body.messages.map((m) => m.mine)).toEqual([false, true]);
    });

    test('nobody else can read it: not a colleague, not a manager with every right, not the owner', async () => {
        employee('emp-esi').role = 'MANAGER';
        employee('emp-esi').permissions = ['*'];
        await send(AMA, 'emp-kofi', { text: 'secret', requestId: 'a1' });
        for (const reader of [ESI, OWNER]) {
            for (const member of ['emp-ama', 'emp-kofi']) {
                expect((await read(reader, member)).body).toEqual({ success: true, messages: [] });
            }
        }
    });

    test('an admin looking in on the business is refused, for reads and writes', async () => {
        adminScope = { businessProfileId: 'biz-a' };
        for (const res of [await team(OWNER), await read(OWNER, 'emp-ama'), await send(OWNER, 'emp-ama', { text: 'x', requestId: 'r' })]) {
            expect(res.status).toBe(403);
            expect(res.body.code).toBe('TEAM_CHAT_PRIVATE');
        }
        expect(prisma.db.messages).toEqual([]);
    });

    test('staff and the owner can write to each other', async () => {
        expect((await send(AMA, 'owner', { text: 'Morning', requestId: 'a1' })).status).toBe(200);
        expect((await read(OWNER, 'emp-ama')).body.messages).toMatchObject([{ text: 'Morning', mine: false }]);
        // A new owner does not inherit the previous owner's conversation.
        prisma.db.businesses[0].userId = STRANGER;
        expect((await read(STRANGER, 'emp-ama')).body.messages).toEqual([]);
    });

    test('the newest 50 come back in order', async () => {
        for (let i = 1; i <= 53; i += 1) {
            prisma.db.messages.push({ id: `m${i}`, businessProfileId: 'biz-a', senderId: AMA, recipientId: KOFI, requestId: `r${i}`, text: `${i}`, createdAt: new Date(i * 1000) });
        }
        const { messages } = (await read(KOFI, 'emp-ama')).body;
        expect(messages).toHaveLength(50);
        expect([messages[0].text, messages[49].text]).toEqual(['4', '53']);
    });
});

describe('both people are checked again on every request', () => {
    test.each(['SUSPENDED', 'TERMINATED', 'ON_LEAVE'])('once one of them is %s neither side can read or write', async (status) => {
        await send(AMA, 'emp-kofi', { text: 'hello', requestId: 'a1' });
        employee('emp-kofi').status = status;
        expect((await read(AMA, 'emp-kofi')).status).toBe(404);
        // A replay of the earlier request is refused too.
        expect((await send(AMA, 'emp-kofi', { text: 'hello', requestId: 'a1' })).status).toBe(404);
        expect((await team(KOFI)).status).toBe(403);
        expect((await read(KOFI, 'emp-ama')).status).toBe(403);
        expect((await send(KOFI, 'emp-ama', { text: 'still here', requestId: 'k1' })).status).toBe(403);
        expect(prisma.db.messages).toHaveLength(1);
    });

    test('a stranger, an unknown member and oneself are refused', async () => {
        expect((await team(STRANGER)).status).toBe(403);
        expect((await team(STRANGER, null)).status).toBe(403);
        expect((await request(app).get(TEAM)).status).toBe(401);
        for (const member of ['nobody', 'emp-ama', String(KOFI)]) expect((await read(AMA, member)).status).toBe(404);
        expect((await send(OWNER, 'owner', { text: 'me', requestId: 'o1' })).status).toBe(404);
    });

    test('a restricted account cannot send', async () => {
        prisma.db.users.find((u) => u.id === AMA).banStatus = 'BANNED';
        expect((await send(AMA, 'emp-kofi', { text: 'hello', requestId: 'a1' })).status).toBe(403);
        expect(prisma.db.messages).toEqual([]);
    });
});

describe('the selected business', () => {
    beforeEach(() => {
        prisma.hire('emp-ama-b', 'biz-b', AMA, { hireDate: new Date('2026-06-01') });
        prisma.hire('emp-kofi-b', 'biz-b', KOFI, { hireDate: new Date('2026-06-01') });
    });

    test('the same two people have a separate conversation in each business', async () => {
        await send(AMA, 'emp-kofi', { text: 'about A', requestId: 'a1' });
        expect((await read(AMA, 'emp-kofi-b', 'biz-b')).body.messages).toEqual([]);
        expect((await team(AMA, 'biz-b')).body.members.every((m) => m.lastMessageAt === null)).toBe(true);
        expect((await read(AMA, 'emp-kofi-b', 'biz-a')).status).toBe(404);
        expect((await send(AMA, 'emp-kofi', { text: 'x', requestId: 'a2' }, 'biz-b')).status).toBe(404);
    });

    test('?workplace= works like the header; neither falls back to another business', async () => {
        const query = (q, header) => as(request(app).get(`${TEAM}?${q}`), AMA, header || null);
        expect(ids(await query('workplace=biz-b'))).toEqual(['emp-kofi-b', 'owner']);
        expect(ids(await query('workplace=biz-b', 'biz-b'))).toEqual(['emp-kofi-b', 'owner']);
        expect(ids(await team(AMA, null))).toEqual(['emp-esi', 'emp-kofi', 'owner']); // the oldest job
        expect((await query('workplace=biz-zzz')).status).toBe(403);
        expect((await team(AMA, 'biz-zzz')).status).toBe(403);
        for (const res of [
            await query('workplace=biz-a', 'biz-b'), await query('workplace='), await query('workplace=biz-a&workplace=biz-b'),
            await query('workplace=' + 'x'.repeat(65)), await team(AMA, 'x'.repeat(65)),
        ]) {
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('INVALID_WORKPLACE');
        }
    });
});

describe('outlet limits', () => {
    test('people limited to different outlets cannot see, read or write to each other', async () => {
        await send(AMA, 'emp-kofi', { text: 'before', requestId: 'a1' });
        employee('emp-ama').roleAssignments = atOutlets('osu');
        employee('emp-kofi').roleAssignments = atOutlets('tema');
        // Esi has no outlet limit, so both still reach her and the owner.
        expect(ids(await team(AMA))).toEqual(['emp-esi', 'owner']);
        expect(ids(await team(ESI))).toEqual(['emp-ama', 'emp-kofi', 'owner']);
        const refused = await read(AMA, 'emp-kofi');
        expect(refused.status).toBe(404);
        expect(refused.body).toEqual((await read(AMA, 'nobody')).body);
        expect((await send(KOFI, 'emp-ama', { text: 'after', requestId: 'k1' })).status).toBe(404);
        expect(prisma.db.messages).toHaveLength(1);
    });

    test('one shared outlet is enough', async () => {
        employee('emp-ama').roleAssignments = atOutlets('osu', 'tema');
        employee('emp-kofi').roleAssignments = atOutlets('tema');
        expect(ids(await team(AMA))).toContain('emp-kofi');
        expect((await send(KOFI, 'emp-ama', { text: 'hi', requestId: 'k1' })).status).toBe(200);
    });
});

describe('sending', () => {
    test.each([
        ['blank', '   '], ['too long', 'x'.repeat(1001)], ['missing', undefined], ['not text', { a: 1 }], ['a NUL character', 'a\0b'],
    ])('text that is %s is refused', async (_name, text) => {
        const res = await send(AMA, 'emp-kofi', { text, requestId: 'a1' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_TEXT');
        expect(prisma.db.messages).toEqual([]);
    });

    test('1000 characters after trimming are accepted', async () => {
        const res = await send(AMA, 'emp-kofi', { text: ` ${'x'.repeat(1000)} `, requestId: 'a1' });
        expect(res.body.message.text).toHaveLength(1000);
    });

    test.each([undefined, '', '  ', 7, 'x'.repeat(101)])('requestId %p is refused', async (requestId) => {
        const res = await send(AMA, 'emp-kofi', { text: 'hi', requestId });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_REQUEST_ID');
    });

    test('the same request sent again returns the first message and stores nothing new', async () => {
        const first = await send(AMA, 'emp-kofi', { text: 'hi', requestId: 'a1' });
        const again = await send(AMA, 'emp-kofi', { text: ' hi ', requestId: 'a1' });
        expect(first.body).toEqual({ success: true, message: { id: 'msg-1', text: 'hi', mine: true, createdAt: '2026-12-21T09:00:01.000Z' } });
        expect(again.body).toEqual(first.body);
        expect(prisma.db.messages).toHaveLength(1);
        // The key belongs to the sender: another person may use the same one.
        expect((await send(KOFI, 'emp-ama', { text: 'hi', requestId: 'a1' })).body.message.id).toBe('msg-2');
    });

    test('two copies arriving at once store one message', async () => {
        const [a, b] = await Promise.all([1, 2].map(() => send(AMA, 'emp-kofi', { text: 'hi', requestId: 'a1' })));
        expect(b.body).toEqual(a.body);
        // The loser of the race: its first look finds nothing, the insert collides.
        prisma.businessTeamMessage.findUnique.mockResolvedValueOnce(null);
        expect((await send(AMA, 'emp-kofi', { text: 'hi', requestId: 'a1' })).body).toEqual(a.body);
        expect(prisma.db.messages).toHaveLength(1);
    });

    test('a requestId reused for another text or person is refused', async () => {
        await send(AMA, 'emp-kofi', { text: 'hi', requestId: 'a1' });
        for (const res of [await send(AMA, 'emp-kofi', { text: 'other', requestId: 'a1' }), await send(AMA, 'emp-esi', { text: 'hi', requestId: 'a1' })]) {
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('REQUEST_ID_REUSED');
        }
        expect(prisma.db.messages).toHaveLength(1);
    });

    test('a database failure tells neither the client nor the log what was written', async () => {
        prisma.businessTeamMessage.create.mockRejectedValueOnce(new Error('insert failed: text "my secret"'));
        const res = await send(AMA, 'emp-kofi', { text: 'my secret', requestId: 'a1' });
        expect(res.status).toBe(500);
        expect(JSON.stringify([res.body, logger.error.mock.calls])).not.toContain('my secret');
    });
});

test('the router is mounted ahead of businessOSRoutes, whose /employees/:id would answer /employees/team', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'index.js'), 'utf8');
    const at = src.indexOf("require('../../routes/businessOSTeamChatRoutes')");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(src.indexOf("require('../../routes/businessOSRoutes')"));
});
