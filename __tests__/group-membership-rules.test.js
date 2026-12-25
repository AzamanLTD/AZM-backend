// =============================================================================
// Who may be in a group and who may change it.
//
// The real routes, controller and service run over a small store. Every query
// is checked against the schema first (schemaCheckedPrisma), so a guessed
// column fails here as it would on the database.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockCaller = { id: 1 };
const mockAs = (req, _res, next) => { req.user = { id: mockCaller.id }; next(); };
jest.mock('../middleware/authMiddleware', () => ({ protect: (...a) => mockAs(...a) }));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (...a) => mockAs(...a) }));

const express = require('express');
const request = require('supertest');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { GroupChatService, MAX_GROUP_MEMBERS } = require('../services/groupChatService');

const [AMA, KOJO, ESI, KOFI, GONE] = [1, 2, 3, 4, 5]; // Ama made the group
const PHONE = '+233200000004'; // Kofi's
const G = 'g1';
const at = (day) => new Date(Date.UTC(2026, 0, day));

let members; let messages; let sent; let live; let left; let app; let group; let susuSeat; let locks;

const deleted = (id) => id === GONE;
const user = (id) => ({ id, username: `user${id}`, profilePictureUrl: null, isDeleted: deleted(id) });
const fits = (m, where = {}) => (where.groupId === undefined || m.groupId === where.groupId)
    && (where.id === undefined || m.id === where.id)
    && (where.userId === undefined || m.userId === where.userId)
    && (where.role === undefined || m.role === where.role)
    && (where.removedAt === undefined || (where.removedAt === null ? !m.removedAt : !!m.removedAt))
    && (!where.user || deleted(m.userId) === where.user.isDeleted);
const seat = (where) => members.find((m) => (where.id ? m.id === where.id
    : m.groupId === where.groupId_userId.groupId && m.userId === where.groupId_userId.userId));
const withUser = (m) => ({ ...m, user: user(m.userId) });

function store() {
    return schemaCheckedPrisma({
        groupChat: {
            findUnique: async ({ include }) => (group ? {
                ...group,
                ...(include ? { members: members.filter((m) => fits(m, include.members?.where)).map(withUser), susuGroup: null } : {}),
            } : null),
            findMany: async ({ include }) => [{ ...group, members: members.filter((m) => fits(m, include.members.where)).map(withUser) }],
            update: async ({ data }) => Object.assign(group, data),
            create: async ({ data }) => ({ ...data, id: 'new', members: data.members.create.map(withUser) }),
        },
        groupMember: {
            findUnique: async ({ where }) => (seat(where) ? { ...seat(where) } : null),
            findMany: async ({ where }) => members.filter((m) => fits(m, where)).sort((a, b) => a.joinedAt - b.joinedAt).map(withUser),
            count: async ({ where }) => members.filter((m) => fits(m, where)).length,
            update: async ({ where, data }) => ({ ...Object.assign(seat(where), data) }),
            updateMany: async ({ where, data }) => {
                const rows = members.filter((m) => fits(m, where));
                rows.forEach((m) => Object.assign(m, data));
                return { count: rows.length };
            },
            upsert: async ({ where, update, create }) => {
                const row = seat(where);
                if (row) return { ...Object.assign(row, update) };
                members.push({ id: `m${create.userId}`, joinedAt: new Date(), removedAt: null, ...create });
                return { ...members[members.length - 1] };
            },
        },
        user: {
            findUnique: async ({ where }) => (where.id <= GONE ? user(where.id) : null),
            findFirst: async ({ where }) => (where.OR?.some((o) => o.phoneNumber === PHONE) && where.discoverable ? { id: KOFI } : null),
            findMany: async ({ where }) => where.id.in.filter((id) => id < GONE).map(user),
        },
        groupMessage: { create: async ({ data }) => { messages.push(data); return { id: `x${messages.length}`, ...data }; } },
        susuMember: { findFirst: async () => susuSeat },
        privacyChoice: { findMany: async () => [] }, // nobody chose anything
    }, { $queryRaw: async () => { locks += 1; return []; } });
}

const member = (userId, role, day, removedAt = null) => ({ id: `m${userId}`, groupId: G, userId, role, joinedAt: at(day), removedAt });
const roleOf = (id) => members.find((m) => m.userId === id && !m.removedAt)?.role;
const notes = () => messages.map((m) => m.metadata.kind);
const settle = () => new Promise((ok) => { setImmediate(ok); });

beforeEach(() => {
    mockCaller.id = AMA;
    members = [member(AMA, 'ADMIN', 1), member(KOJO, 'MEMBER', 3), member(ESI, 'MEMBER', 2)];
    group = { id: G, name: 'Family', createdById: AMA, susuGroupId: null };
    messages = []; sent = []; live = []; left = []; susuSeat = null; locks = 0;
    const io = {
        to: (rooms) => ({ emit: (event, data) => live.push({ rooms: [].concat(rooms), event, data }) }),
        in: (room) => ({ socketsLeave: (r) => left.push([room, r]), fetchSockets: async () => [] }),
        sockets: { adapter: { rooms: new Map() }, sockets: new Map() },
    };
    app = express();
    app.use(express.json());
    app.set('groupChatService', new GroupChatService(store(), io, { sendNotification: async (n) => { sent.push(n); } }));
    app.use('/api/group-chats', require('../routes/groupChatRoutes'));
});

const api = (method, path, body) => {
    const r = request(app)[method](`/api/group-chats${path}`);
    return body === undefined ? r : r.send(body);
};

describe('creating a group', () => {
    const create = (body) => api('post', '/', { name: 'Trip', ...body });

    test('the people chosen are in it once each, and are told who added them', async () => {
        const res = await create({ initialMemberIds: [KOJO, ESI, KOJO, AMA] });
        expect(res.status).toBe(201);
        expect(res.body.group.members.map((m) => [m.userId, m.role])).toEqual([[AMA, 'ADMIN'], [KOJO, 'MEMBER'], [ESI, 'MEMBER']]);
        await settle();
        expect(sent.map((n) => [n.userId, n.actorId])).toEqual([[KOJO, AMA], [ESI, AMA]]);
    });

    test('a group of one is allowed', async () => {
        expect((await create({})).status).toBe(201);
    });

    test.each([
        ['a name of spaces', { name: '   ' }, 400, 'INVALID_GROUP'],
        ['people sent as something else', { initialMemberIds: 'all' }, 400, 'INVALID_GROUP'],
        ['an id that is not a number', { initialMemberIds: ['x'] }, 400, 'INVALID_GROUP'],
        ['a picture that is not a web address', { avatarUrl: 'file:///etc/x' }, 400, 'INVALID_GROUP'],
        ['a deleted account', { initialMemberIds: [KOJO, GONE] }, 404, 'MEMBER_NOT_FOUND'],
        ['someone who never existed', { initialMemberIds: [999] }, 404, 'MEMBER_NOT_FOUND'],
        ['too many people', { initialMemberIds: Array.from({ length: MAX_GROUP_MEMBERS }, (_, i) => i + 2) }, 409, 'GROUP_FULL'],
        ['three admins', { initialMemberIds: [KOJO, ESI], adminIds: [KOJO, ESI] }, 409, 'TOO_MANY_ADMINS'],
    ])('%s is refused in plain words', async (_name, body, status, code) => {
        const res = await create(body);
        expect([res.status, res.body.code]).toEqual([status, code]);
        expect(res.body.message).toMatch(/^[A-Z][^\n]+$/);
    });
});

describe('changing a group', () => {
    test('a rename is written in the chat and reaches everyone in it', async () => {
        const res = await api('patch', `/${G}`, { name: '  Cousins ' });
        expect(res.body.group.name).toBe('Cousins');
        expect(messages[0].metadata).toEqual({ kind: 'GROUP_RENAMED', actorId: AMA, name: 'Cousins' });
        expect(live.filter((e) => e.event === 'group_changed')).toEqual([
            { rooms: [`user_${AMA}`, `user_${KOJO}`, `user_${ESI}`].sort(), event: 'group_changed', data: { groupId: G, member: true } },
        ].map((e) => ({ ...e, rooms: expect.arrayContaining(e.rooms) })));
    });

    test('an empty name is refused, and an ordinary member may not rename it', async () => {
        expect((await api('patch', `/${G}`, { name: ' ' })).status).toBe(400);
        mockCaller.id = KOJO;
        const res = await api('patch', `/${G}`, { name: 'Mine' });
        expect([res.status, res.body.code]).toEqual([403, 'ADMIN_ONLY']);
        expect(group.name).toBe('Family');
    });
});

describe('adding someone', () => {
    const add = (body) => api('post', `/${G}/members`, body);

    test('by id: they are in, told, and the note names no phone number', async () => {
        const res = await add({ userId: KOFI });
        expect([res.status, res.body.member.userId]).toEqual([201, KOFI]);
        expect(messages[0].metadata).toMatchObject({ kind: 'MEMBER_ADDED', actorId: AMA, targetUserId: KOFI });
        await settle();
        expect(sent).toEqual([expect.objectContaining({ userId: KOFI, actorId: AMA })]);
    });

    test('by phone number, however it is typed', async () => {
        const res = await add({ phone: '020 000 0004' });
        expect([res.status, res.body.member?.userId]).toEqual([201, KOFI]);
        expect(JSON.stringify(messages)).not.toContain('0000004');
    });

    test('a number nobody has is not answered as added', async () => {
        const res = await add({ phone: '+233200000099' });
        expect([res.status, res.body.code]).toEqual([404, 'MEMBER_NOT_FOUND']);
        expect(messages).toHaveLength(0);
    });

    test.each([['nobody', {}, 400], ['a deleted account', { userId: GONE }, 404], ['a made-up role', { userId: KOFI, role: 'OWNER' }, 400]])(
        '%s is refused', async (_name, body, status) => {
            expect((await add(body)).status).toBe(status);
            expect(members).toHaveLength(3);
        },
    );

    test('adding an admin again does not take their role away', async () => {
        const res = await add({ userId: AMA });
        expect([res.status, res.body.code]).toEqual([409, 'ALREADY_A_MEMBER']);
        expect(roleOf(AMA)).toBe('ADMIN');
    });

    test('someone who was an admin and was removed comes back as a member', async () => {
        members[1] = member(KOJO, 'ADMIN', 3, at(4));
        expect((await add({ userId: KOJO })).status).toBe(201);
        expect(roleOf(KOJO)).toBe('MEMBER');
    });

    test('only an admin adds', async () => {
        mockCaller.id = KOJO;
        expect((await add({ userId: KOFI })).status).toBe(403);
    });
});

describe('removing someone', () => {
    test('works with no body, as the app sends it', async () => {
        const res = await api('delete', `/${G}/members/${KOJO}`);
        expect(res.status).toBe(200);
        expect(roleOf(KOJO)).toBeUndefined();
        expect(live).toContainEqual({ rooms: [`user_${KOJO}`], event: 'group_changed', data: { groupId: G, member: false } });
    });

    test('twice is refused the second time', async () => {
        await api('delete', `/${G}/members/${KOJO}`);
        expect((await api('delete', `/${G}/members/${KOJO}`)).status).toBe(404);
        expect(notes()).toEqual(['MEMBER_REMOVED']);
    });

    test('another admin cannot remove the person who made the group', async () => {
        members[1].role = 'ADMIN';
        mockCaller.id = KOJO;
        const res = await api('delete', `/${G}/members/${AMA}`);
        expect([res.status, res.body.code]).toEqual([409, 'GROUP_CREATOR']);
        expect(roleOf(AMA)).toBe('ADMIN');
    });

    test('someone in the group\'s running Susu stays', async () => {
        group.susuGroupId = 's1';
        susuSeat = { id: 'seat' };
        const res = await api('delete', `/${G}/members/${KOJO}`);
        expect([res.status, res.body.code]).toEqual([409, 'SUSU_RUNNING']);
        expect(roleOf(KOJO)).toBe('MEMBER');
    });

    test('they no longer read the group, and the others see who was there', async () => {
        await api('delete', `/${G}/members/${KOJO}`);
        const seen = await api('get', `/${G}`);
        expect(seen.body.group.members.map((m) => m.userId).sort()).toEqual([AMA, ESI]);
        expect(seen.body.group.formerMembers.map((m) => m.user.username)).toEqual([`user${KOJO}`]);
        mockCaller.id = KOJO;
        expect((await api('get', `/${G}`)).status).toBe(404);
        expect((await api('get', `/${G}/messages`)).status).toBe(403);
        expect((await api('post', `/${G}/messages`, { content: 'hi' })).status).toBe(403);
    });
});

describe('leaving', () => {
    const leave = () => api('post', `/${G}/leave`);

    test('a member leaves and hears no more', async () => {
        mockCaller.id = KOJO;
        expect((await leave()).status).toBe(200);
        expect(roleOf(KOJO)).toBeUndefined();
        expect(notes()).toEqual(['MEMBER_LEFT']);
        expect((await leave()).status).toBe(403);
    });

    test('when the only admin leaves, whoever has been there longest takes over and is told', async () => {
        expect((await leave()).status).toBe(200);
        expect([roleOf(ESI), roleOf(KOJO)]).toEqual(['ADMIN', 'MEMBER']);
        expect(notes()).toEqual(['MEMBER_LEFT', 'ADMIN_ADDED']);
        expect(locks).toBe(1);
        await settle();
        expect(sent).toEqual([expect.objectContaining({ userId: ESI, title: 'You are now a group admin' })]);
    });

    test('a deleted account does not take over', async () => {
        members = [member(AMA, 'ADMIN', 1), member(GONE, 'MEMBER', 2), member(KOJO, 'MEMBER', 3)];
        await leave();
        expect(roleOf(KOJO)).toBe('ADMIN');
    });

    test('nobody is promoted while another admin stays, or when nobody is left', async () => {
        members[1].role = 'ADMIN';
        await leave();
        expect(notes()).toEqual(['MEMBER_LEFT']);
        members = [member(AMA, 'ADMIN', 1)];
        expect((await leave()).status).toBe(200);
    });

    test('someone in the running Susu cannot leave', async () => {
        group.susuGroupId = 's1';
        susuSeat = { id: 'seat' };
        expect((await leave()).body.code).toBe('SUSU_RUNNING');
        expect(roleOf(AMA)).toBe('ADMIN');
    });

    test('an admin removing themselves is the same as leaving', async () => {
        expect((await api('delete', `/${G}/members/${AMA}`)).status).toBe(200);
        expect(roleOf(ESI)).toBe('ADMIN');
    });
});

describe('admins', () => {
    const role = (id, value) => api('put', `/${G}/members/${id}/role`, { role: value });

    test('a second admin can be made, a third cannot', async () => {
        expect((await role(KOJO, 'ADMIN')).status).toBe(200);
        const third = await role(ESI, 'ADMIN');
        expect([third.status, third.body.message]).toEqual([409, 'A group can have at most 2 admins.']);
    });

    test('the last admin cannot step down', async () => {
        expect((await role(AMA, 'MEMBER')).body.code).toBe('LAST_ADMIN');
        expect(roleOf(AMA)).toBe('ADMIN');
    });

    test('another admin cannot demote the person who made the group; they may step down', async () => {
        members[1].role = 'ADMIN';
        mockCaller.id = KOJO;
        expect((await role(AMA, 'MEMBER')).body.code).toBe('GROUP_CREATOR');
        mockCaller.id = AMA;
        expect((await role(AMA, 'MEMBER')).status).toBe(200);
    });

    test('someone who was removed cannot be made an admin', async () => {
        members[1].removedAt = at(5);
        expect((await role(KOJO, 'ADMIN')).status).toBe(404);
    });
});

test('a fault of the database is a 500 with plain words, not the raw error', async () => {
    const svc = app.get('groupChatService');
    svc.listForUser = async () => { throw Object.assign(new Error('Invalid `prisma.groupChat.findMany()` at /srv/x'), { name: 'PrismaClientKnownRequestError' }); };
    const res = await api('get', '/');
    expect([res.status, res.body.message]).toEqual([500, 'Something went wrong. Try again.']);
});
