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
            if (op === 'not') return !hit(value, x);
            if (op === 'lt') return value < x;
            if (op === 'lte') return value <= x;
            throw new Error(`stub: unsupported operator ${op}`);
        });
    }
    if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
    return cond === null ? value === null || value === undefined : value === cond;
};
const match = (row, where = {}) => Object.entries(where).every(([k, c]) => (k === 'OR' ? c.some((w) => match(row, w)) : hit(row[k], c)));

function world() {
    const user = (id, username, extra = {}) => ({ id, username, displayName: null, azamanId: `AZM-00000000${id}`, profilePictureUrl: null, isDeleted: false, banStatus: 'ACTIVE', ...extra });
    const db = {
        users: [user(OWNER, 'nana', { displayName: 'Nana Owusu' }), user(AMA, 'ama'), user(KOFI, 'kofi'), user(ESI, 'esi'), user(YAW, 'yaw'), user(STRANGER, 'stranger')],
        businesses: [{ id: 'biz-a', userId: OWNER, businessName: 'Osu Grill' }, { id: 'biz-b', userId: YAW, businessName: 'Yaw Stores' }],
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
    const clockIn = (userId, businessProfileId = 'biz-a', extra = {}) => db.shifts.push({
        businessProfileId, userId, status: 'CLOCKED_IN', clockInTime: new Date('2026-12-21T08:00:00Z'), clockOutTime: null, ...extra,
    });
    [AMA, KOFI, ESI].forEach((id) => clockIn(id));

    const withUser = (r) => r && { ...r, user: db.users.find((u) => u.id === r.userId) };
    const employees = (where) => db.employees.filter((e) => match(e, where)).map((e) => ({ ...withUser(e), businessProfile: db.businesses.find((b) => b.id === e.businessProfileId) }));
    let clock = Date.parse('2026-12-21T09:00:00Z');
    const prisma = {
        db,
        hire,
        clockIn,
        user: { findUnique: jest.fn(async ({ where }) => db.users.find((u) => u.id === where.id) || null) },
        businessProfile: {
            findUnique: jest.fn(async ({ where }) => withUser(db.businesses.find((b) => b.id === where.id)) || null),
            findFirst: jest.fn(async ({ where }) => db.businesses.find((b) => match(b, where)) || null),
            findMany: jest.fn(async ({ where }) => db.businesses.filter((b) => match(b, where))),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => employees(where)[0] || null),
            findMany: jest.fn(async ({ where }) => employees(where)),
        },
        shift: { findMany: jest.fn(async ({ where }) => db.shifts.filter((s) => match(s, where))) },
        businessTeamMessage: {
            findUnique: jest.fn(async ({ where }) => db.messages.find((m) => match(m, where.senderId_requestId)) || null),
            findMany: jest.fn(async ({ where, take }) => db.messages.filter((m) => match(m, where)).sort((a, b) => b.createdAt - a.createdAt).slice(0, take)),
            findFirst: jest.fn(async ({ where }) => db.messages.find((m) => match(m, where)) || null),
            count: jest.fn(async ({ where }) => db.messages.filter((m) => match(m, where)).length),
            updateMany: jest.fn(async ({ where, data }) => {
                const rows = db.messages.filter((m) => match(m, where));
                rows.forEach((m) => Object.assign(m, data));
                return { count: rows.length };
            }),
            groupBy: jest.fn(async ({ by: [key], where }) => {
                const count = {};
                for (const m of db.messages.filter((x) => match(x, where))) count[m[key]] = (count[m[key]] || 0) + 1;
                const max = new Map();
                for (const m of db.messages.filter((x) => match(x, where))) if (!max.has(m[key]) || m.createdAt > max.get(m[key])) max.set(m[key], m.createdAt);
                return [...max].map(([id, createdAt]) => ({ [key]: id, _max: { createdAt }, _count: { _all: count[id] } }));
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
const clockOut = (userId, biz = 'biz-a') => prisma.db.shifts
    .filter((s) => s.userId === userId && s.businessProfileId === biz)
    .forEach((s) => Object.assign(s, { status: 'CLOCKED_OUT', clockOutTime: new Date() }));
const inbox = (userId, biz = null) => as(request(app).get(`${TEAM}/inbox`), userId, biz);
const atOutlets = (...outlets) => outlets.map((locationId) => ({
    businessProfileId: 'biz-a', locationId, grants: [], revokes: [], limits: {},
    role: { key: 'WAITER', label: 'Waiter', permissions: [], limits: {}, archivedAt: null },
}));

describe('the list of people', () => {
    test('has exactly the agreed fields, leaves out the caller, and names the owner "owner"', async () => {
        clockOut(ESI);
        prisma.db.shifts.find((s) => s.userId === KOFI).status = 'LATE';
        prisma.db.users.find((u) => u.id === KOFI).profilePictureUrl = 'https://img.example/kofi.jpg';
        prisma.db.users.find((u) => u.id === ESI).azamanId = null;
        const sent = await send(KOFI, 'emp-ama', { text: 'Table 4 is ready', requestId: 'k1' });
        const res = await team(AMA);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.body).toEqual({
            success: true,
            canChat: true,
            members: [
                { id: 'emp-kofi', name: 'kofi', username: 'kofi', azamanId: 'AZM-000000003', avatarUrl: 'https://img.example/kofi.jpg', role: 'Staff', onDuty: true, lastMessageAt: sent.body.message.createdAt, unreadCount: 1 },
                { id: 'emp-esi', name: 'esi', username: 'esi', azamanId: null, avatarUrl: null, role: 'Staff', onDuty: false, lastMessageAt: null, unreadCount: 0 },
                { id: 'owner', name: 'Nana Owusu', username: 'nana', azamanId: 'AZM-000000001', avatarUrl: null, role: 'Owner', onDuty: false, lastMessageAt: null, unreadCount: 0 },
            ],
        });
    });

    test.each(['javascript:alert(1)', 'http://img.example/a.jpg', '/uploads/a.jpg', 'https://me:pw@img.example/a.jpg', '', 'data:image/svg+xml,x'])(
        'a picture address of %p is not passed on', async (profilePictureUrl) => {
            prisma.db.users.find((u) => u.id === KOFI).profilePictureUrl = profilePictureUrl;
            expect((await team(AMA)).body.members.find((m) => m.id === 'emp-kofi').avatarUrl).toBeNull();
        },
    );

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

describe('on duty', () => {
    const expectOffDuty = (res) => {
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ success: false, code: 'NOT_ON_DUTY', message: 'Clock in at this business to use team chat.' });
    };

    test('clocking out closes messages at once, keeps the list of people, and clocking in opens them again', async () => {
        await send(KOFI, 'emp-ama', { text: 'before', requestId: 'k1' });
        await send(AMA, 'emp-kofi', { text: 'mine', requestId: 'a1' });
        clockOut(AMA);
        expectOffDuty(await read(AMA, 'emp-kofi'));
        expectOffDuty(await send(AMA, 'emp-kofi', { text: 'after', requestId: 'a2' }));
        // A replay of a stored message is refused too, and so is a person who does not exist.
        expectOffDuty(await send(AMA, 'emp-kofi', { text: 'mine', requestId: 'a1' }));
        expectOffDuty(await read(AMA, 'nobody'));
        const list = await team(AMA);
        expect(list.body.canChat).toBe(false);
        expect(ids(list)).toEqual(['emp-esi', 'emp-kofi', 'owner']);
        expect(JSON.stringify(list.body)).not.toContain('before');
        prisma.clockIn(AMA);
        expect((await team(AMA)).body.canChat).toBe(true);
        expect((await send(AMA, 'emp-kofi', { text: 'mine', requestId: 'a1' })).status).toBe(200);
        expect((await read(AMA, 'emp-kofi')).body.messages.map((m) => m.text)).toEqual(['before', 'mine']);
    });

    test('an off-duty colleague still receives, and reads it when back', async () => {
        clockOut(KOFI);
        expect((await send(AMA, 'emp-kofi', { text: 'Bring the keys', requestId: 'a1' })).status).toBe(200);
        expectOffDuty(await read(KOFI, 'emp-ama'));
        prisma.clockIn(KOFI);
        expect((await read(KOFI, 'emp-ama')).body.messages).toMatchObject([{ text: 'Bring the keys', mine: false }]);
    });

    test('a shift at another business, a planned one, or one never clocked in does not count', async () => {
        clockOut(AMA);
        prisma.hire('emp-ama-b', 'biz-b', AMA, { hireDate: new Date('2026-06-01') });
        prisma.clockIn(AMA, 'biz-b');
        prisma.clockIn(AMA, 'biz-a', { status: 'SCHEDULED', clockInTime: null });
        prisma.clockIn(AMA, 'biz-a', { status: 'LATE', clockInTime: null });
        expectOffDuty(await read(AMA, 'emp-kofi'));
        expect((await team(AMA)).body.canChat).toBe(false);
        expect((await team(AMA, 'biz-b')).body.canChat).toBe(true);
    });

    test('the owner needs no shift at their own business, but does where they are staff', async () => {
        expect((await team(OWNER)).body.canChat).toBe(true);
        expect((await send(OWNER, 'emp-ama', { text: 'Morning', requestId: 'o1' })).status).toBe(200);
        prisma.hire('emp-nana-b', 'biz-b', OWNER);
        expect((await team(OWNER, 'biz-b')).body.canChat).toBe(false);
        expectOffDuty(await send(OWNER, 'owner', { text: 'Hi', requestId: 'o2' }, 'biz-b'));
    });

    test('an open shift does not help someone who no longer works here', async () => {
        employee('emp-ama').status = 'TERMINATED';
        for (const res of [await team(AMA), await read(AMA, 'emp-kofi'), await send(AMA, 'emp-kofi', { text: 'x', requestId: 'a1' })]) {
            expect(res.status).toBe(403);
            expect(res.body.code).toBe('BUSINESS_NOT_ALLOWED');
        }
    });
});

describe('the inbox across businesses', () => {
    beforeEach(async () => {
        prisma.hire('emp-ama-b', 'biz-b', AMA, { hireDate: new Date('2026-06-01') });
        prisma.clockIn(AMA, 'biz-b');
        await send(AMA, 'emp-kofi', { text: 'first', requestId: 'a1' });
        await send(KOFI, 'emp-ama', { text: 'about A', requestId: 'k1' });
        await send(YAW, 'emp-ama-b', { text: 'about B', requestId: 'y1' }, 'biz-b');
        await send(KOFI, 'emp-esi', { text: 'not for Ama', requestId: 'k2' });
    });

    test('has each conversation once with its newest message, newest first, and nobody else\'s', async () => {
        const res = await inbox(AMA);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.body).toEqual({
            success: true,
            canChat: true,
            conversations: [
                {
                    businessId: 'biz-b', businessName: 'Yaw Stores',
                    member: { id: 'owner', name: 'yaw', username: 'yaw', azamanId: 'AZM-000000005', avatarUrl: null, role: 'Owner', onDuty: false, lastMessageAt: '2026-12-21T09:00:03.000Z' },
                    lastMessage: { id: 'msg-3', text: 'about B', mine: false, createdAt: '2026-12-21T09:00:03.000Z' },
                    unreadCount: 1,
                },
                {
                    businessId: 'biz-a', businessName: 'Osu Grill',
                    member: { id: 'emp-kofi', name: 'kofi', username: 'kofi', azamanId: 'AZM-000000003', avatarUrl: null, role: 'Staff', onDuty: true, lastMessageAt: '2026-12-21T09:00:02.000Z' },
                    lastMessage: { id: 'msg-2', text: 'about A', mine: false, createdAt: '2026-12-21T09:00:02.000Z' },
                    unreadCount: 1,
                },
            ],
        });
    });

    test('a business leaves it on clocking out and on losing the job', async () => {
        const places = async (userId) => (await inbox(userId)).body.conversations.map((c) => c.businessId);
        clockOut(AMA, 'biz-b');
        expect(await places(AMA)).toEqual(['biz-a']);
        employee('emp-ama').status = 'SUSPENDED';
        expect((await inbox(AMA)).body).toEqual({ success: true, canChat: false, conversations: [] });
        // The owner's own business is always there.
        expect(await places(YAW)).toEqual(['biz-b']);
    });

    test('a colleague who left or is out of reach leaves it too', async () => {
        employee('emp-kofi').status = 'TERMINATED';
        prisma.db.users.find((u) => u.id === YAW).isDeleted = true;
        expect((await inbox(AMA)).body).toEqual({ success: true, canChat: true, conversations: [] });
    });

    test('a stranger has an empty one; an admin looking in and a signed-out person are refused', async () => {
        expect((await inbox(STRANGER)).body).toEqual({ success: true, canChat: false, conversations: [] });
        expect((await request(app).get(`${TEAM}/inbox`)).status).toBe(401);
        adminScope = { businessProfileId: 'biz-a' };
        expect((await inbox(OWNER)).body.code).toBe('TEAM_CHAT_PRIVATE');
    });
});

describe('unread counts and saying a message was read', () => {
    const unread = (userId) => as(request(app).get(`${TEAM}/unread`), userId, null);
    const markRead = (userId, member, messageId, biz) => as(request(app).post(`${TEAM}/${member}/read`), userId, biz).send({ messageId });
    const waiting = async (userId, member, biz) => (await team(userId, biz)).body.members.find((m) => m.id === member).unreadCount;
    let k1; let k2;
    beforeEach(async () => {
        k1 = (await send(KOFI, 'emp-ama', { text: 'first secret', requestId: 'k1' })).body.message.id;
        k2 = (await send(KOFI, 'emp-ama', { text: 'second secret', requestId: 'k2' })).body.message.id;
        await send(ESI, 'emp-ama', { text: 'third secret', requestId: 'e1' });
    });

    test('the badge counts without building a roster or reading message history', async () => {
        const result = await unread(AMA);
        expect(result.status).toBe(200);
        expect(result.body.unreadCount).toBe(3);
        expect(prisma.businessTeamMessage.groupBy).not.toHaveBeenCalled();
        expect(prisma.businessTeamMessage.findMany).not.toHaveBeenCalled();
        expect(prisma.businessTeamMessage.count).toHaveBeenCalledWith({
            where: expect.objectContaining({ businessProfileId: 'biz-a', recipientId: AMA, readAt: null }),
        });
        employee('emp-kofi').status = 'TERMINATED';
        expect((await unread(AMA)).body.unreadCount).toBe(1);
    });

    test('clocking out while the badge loads suppresses that workplace', async () => {
        const load = prisma.shift.findMany.getMockImplementation();
        prisma.shift.findMany.mockImplementationOnce(async args => {
            const initial = await load(args);
            clockOut(AMA);
            return initial;
        });
        expect((await unread(AMA)).body).toMatchObject({ canChat: false, unreadCount: null, businesses: [] });
    });

    test('only messages to the caller count, and reading or answering marks nothing', async () => {
        await read(AMA, 'emp-kofi');
        await inbox(AMA);
        await send(AMA, 'emp-kofi', { text: 'ok', requestId: 'a1' });
        expect(await waiting(AMA, 'emp-kofi')).toBe(2);
        expect(await waiting(KOFI, 'emp-ama')).toBe(1);
        expect(await waiting(KOFI, 'emp-esi')).toBe(0);
        expect((await unread(OWNER)).body.unreadCount).toBe(0);
        expect(prisma.businessTeamMessage.updateMany).not.toHaveBeenCalled();
    });

    test('naming a message marks it and those before it, in that conversation only, once', async () => {
        const first = await markRead(AMA, 'emp-kofi', k1);
        expect(first.status).toBe(200);
        expect(first.headers['cache-control']).toBe('private, no-store');
        expect(first.body).toEqual({ success: true, unreadCount: 1 });
        const { readAt } = prisma.db.messages.find((m) => m.id === k1);
        expect(readAt).toBeInstanceOf(Date);
        expect((await markRead(AMA, 'emp-kofi', k2)).body.unreadCount).toBe(0);
        // An older one named late does not move it back or change when it was read.
        expect((await markRead(AMA, 'emp-kofi', k1)).body.unreadCount).toBe(0);
        expect(prisma.db.messages.find((m) => m.id === k1).readAt).toBe(readAt);
        expect(await waiting(AMA, 'emp-esi')).toBe(1);
    });

    test('messages stored at the same instant are told apart by id, as the conversation orders them', async () => {
        const [a, b] = [k1, k2].map((id) => prisma.db.messages.find((m) => m.id === id));
        b.createdAt = a.createdAt;
        expect((await markRead(AMA, 'emp-kofi', a.id)).body.unreadCount).toBe(1);
        expect((await markRead(AMA, 'emp-kofi', b.id)).body.unreadCount).toBe(0);
    });

    test('a message that came after the one named stays unread', async () => {
        await send(KOFI, 'emp-ama', { text: 'late', requestId: 'k3' });
        expect((await markRead(AMA, 'emp-kofi', k2)).body.unreadCount).toBe(1);
    });

    test('the sender is never told', async () => {
        const before = [(await read(KOFI, 'emp-ama')).body, (await team(KOFI)).body, (await inbox(KOFI)).body];
        await markRead(AMA, 'emp-kofi', k2);
        const after = [(await read(KOFI, 'emp-ama')).body, (await team(KOFI)).body, (await inbox(KOFI)).body];
        expect(after).toEqual(before);
        expect(JSON.stringify([after, (await read(AMA, 'emp-kofi')).body])).not.toMatch(/readAt/);
    });

    test('one\'s own message, another conversation\'s and an unknown one are refused alike and mark nothing', async () => {
        const mine = (await send(AMA, 'emp-kofi', { text: 'mine', requestId: 'a1' })).body.message.id;
        const others = (await send(KOFI, 'emp-esi', { text: 'not for Ama', requestId: 'k9' })).body.message.id;
        const refused = [
            await markRead(AMA, 'emp-kofi', mine), await markRead(AMA, 'emp-kofi', others), await markRead(AMA, 'emp-esi', k1),
            await markRead(AMA, 'emp-kofi', 'nothing'), await markRead(OWNER, 'emp-ama', k1),
        ];
        for (const res of refused) {
            expect(res.status).toBe(404);
            expect(res.body).toEqual({ success: false, code: 'TEAM_MESSAGE_NOT_FOUND', message: 'That message is not in this conversation.' });
        }
        expect(prisma.businessTeamMessage.updateMany).not.toHaveBeenCalled();
    });

    test.each([undefined, '', 7, { not: '' }, 'x'.repeat(65), 'a\0b'])('messageId %p is refused', async (messageId) => {
        const res = await markRead(AMA, 'emp-kofi', messageId);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_MESSAGE_ID');
    });

    test('off duty no figure is given and nothing can be marked; both come back on clocking in', async () => {
        clockOut(AMA);
        expect((await unread(AMA)).body).toEqual({ success: true, canChat: false, unreadCount: null, businesses: [] });
        expect((await team(AMA)).body.members.every((m) => m.unreadCount === null)).toBe(true);
        const res = await markRead(AMA, 'emp-kofi', k2);
        expect([res.status, res.body.code]).toEqual([403, 'NOT_ON_DUTY']);
        expect(prisma.businessTeamMessage.updateMany).not.toHaveBeenCalled();
        prisma.clockIn(AMA);
        expect((await unread(AMA)).body.unreadCount).toBe(3);
    });

    test('the total is told apart by business, leaves out one not clocked in at, and holds numbers only', async () => {
        prisma.hire('emp-ama-b', 'biz-b', AMA, { hireDate: new Date('2026-06-01') });
        await send(YAW, 'emp-ama-b', { text: 'about B', requestId: 'y1' }, 'biz-b');
        expect((await unread(AMA)).body.businesses).toEqual([{ businessId: 'biz-a', unreadCount: 3 }]);
        prisma.clockIn(AMA, 'biz-b');
        const res = await unread(AMA);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.body).toEqual({
            success: true, canChat: true, unreadCount: 4,
            businesses: [{ businessId: 'biz-a', unreadCount: 3 }, { businessId: 'biz-b', unreadCount: 1 }],
        });
    });

    test('someone who can no longer be reached is not counted, so no figure is left that cannot be cleared', async () => {
        employee('emp-kofi').status = 'TERMINATED';
        expect((await unread(AMA)).body.unreadCount).toBe(1);
        expect((await markRead(AMA, 'emp-kofi', k2)).body.code).toBe('TEAM_MEMBER_NOT_FOUND');
    });

    test('an admin looking in, a signed-out person and a restricted account are refused', async () => {
        expect((await request(app).get(`${TEAM}/unread`)).status).toBe(401);
        prisma.db.users.find((u) => u.id === AMA).banStatus = 'BANNED';
        expect((await markRead(AMA, 'emp-kofi', k1)).status).toBe(403);
        adminScope = { businessProfileId: 'biz-a' };
        for (const res of [await unread(OWNER), await markRead(OWNER, 'emp-ama', k1)]) expect(res.body.code).toBe('TEAM_CHAT_PRIVATE');
    });
});

test('nothing is written to personal chat or sent as a notification', () => {
    // The stand-in above has no other table, so any other write would fail these tests; the source has none either.
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'businessOS', 'teamChatService.js'), 'utf8');
    expect(src).not.toMatch(/prisma\.(directMessage|message|conversation|friendship|notification)\b|socketio|sendNotification/);
});

describe('the selected business', () => {
    beforeEach(() => {
        prisma.hire('emp-ama-b', 'biz-b', AMA, { hireDate: new Date('2026-06-01') });
        prisma.hire('emp-kofi-b', 'biz-b', KOFI, { hireDate: new Date('2026-06-01') });
        prisma.clockIn(AMA, 'biz-b');
        prisma.clockIn(KOFI, 'biz-b');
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
