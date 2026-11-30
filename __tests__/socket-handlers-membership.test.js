// =============================================================================
// Socket handlers act only inside chats, trades and calls the sender is part
// of (follows socket-identity-from-token.test.js).
//
//  a. group delete_message checked admin rights in the group the client named
//     (contextId), not the message's own group: an admin of any group could
//     delete messages in every group. React and edit now also act on, and
//     announce in, the message's own chat.
//  b. extend_time extended any trade by any amount for either party. Now it
//     follows POST /api/trades/extend: at most 120 minutes, only while
//     PENDING_PAYMENT or PAID, only the vendor extends; the buyer's ask
//     becomes a request card for the vendor.
//  c. mark_messages_read (trade, group) and group_mark_read check membership.
//  d. typing goes only to rooms the sender is in.
//  e. client-sent trade events were copied into the admin room for any trade
//     id; nothing reads the copies, so they are no longer forwarded.
//  f. webrtc_call_end / webrtc_call_reject: only a party to the call, and the
//     notice goes to the other party.
//  g. join_admin_spy admits only an admin whose database-resolved role holds
//     messages.view.
//  Also: send_personal_message (dead: it used an undeclared variable) is
//  removed rather than revived: it let any user message any user id with no
//  friendship, block or rate check, and no client sends it.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
const mockNotify = jest.fn(async () => ({}));
jest.mock('../services/notificationService', () => jest.fn().mockImplementation(() => ({ sendNotification: mockNotify })));

const TradeSocketService = require('../services/tradeSocketService');
const ChatSocketService = require('../services/chatSocketService');
const GroupChatSocketService = require('../services/groupChatSocketService');
const FriendSocketService = require('../services/friendSocketService');
const WebRTCSocketService = require('../services/webrtcSocketService');
const { setupSocketHandlers } = require('../src/sockets/connectionHandler');

const BUYER = 11;
const VENDOR = 12;
const STRANGER = 99;

function fakeIo() {
    const emitted = [];
    return {
        emitted,
        to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }),
        in: () => ({ allSockets: async () => new Set(['x']) }),
    };
}

function fakeSocket(user, rooms = []) {
    const handlers = {};
    const joined = new Set(rooms);
    const sent = [];
    const relayed = [];
    const socket = {
        id: `sock-${user.id}`, user, rooms: joined,
        on: (event, fn) => { (handlers[event] = handlers[event] || []).push(fn); },
        join: (room) => joined.add(room),
        leave: (room) => joined.delete(room),
        emit: (event, payload) => sent.push({ event, payload }),
        to: (room) => ({ emit: (event, payload) => relayed.push({ room, event, payload }) }),
        broadcast: { emit: () => {} },
    };
    const fire = async (event, data) => { for (const fn of handlers[event] || []) await fn(data); };
    return { socket, joined, sent, relayed, fire, handlers };
}

const tradeRow = (status = 'PAID') => ({ id: 7, userId: BUYER, vendorId: VENDOR, status, expiresAt: new Date('2030-01-01T10:00:00Z'), user: { username: 'buyer' } });

function fakePrisma(overrides = {}) {
    const writes = [];
    const rec = (model, method) => jest.fn(async (args) => { writes.push({ model, method, args }); return { count: 1, id: 'new', createdAt: new Date(), ...((args && args.data) || {}) }; });
    const prisma = {
        writes,
        trade: { findUnique: jest.fn(async () => tradeRow()), update: rec('trade', 'update') },
        conversation: {
            findUnique: jest.fn(async () => ({ id: 'conv-7', tradeId: '7', participants: [{ id: BUYER }, { id: VENDOR }] })),
            findFirst: jest.fn(async () => ({ id: 'conv-7', tradeId: '7', participants: [{ id: BUYER }, { id: VENDOR }] })),
        },
        message: { create: rec('message', 'create'), update: rec('message', 'update'), updateMany: rec('message', 'updateMany'), findUnique: jest.fn(async () => ({ id: 'm1', conversationId: 'conv-7', tradeId: 7, reactions: {} })) },
        groupMember: { findFirst: jest.fn(async ({ where }) => (where.groupId === 'g-mine' && where.userId === BUYER ? { role: 'ADMIN' } : null)) },
        groupMessage: {
            findUnique: jest.fn(async () => ({ id: 'gm1', groupId: 'g-other', senderId: VENDOR, reactions: {}, createdAt: new Date() })),
            update: rec('groupMessage', 'update'),
        },
        groupReadCursor: { upsert: rec('groupReadCursor', 'upsert') },
        directMessage: { findUnique: jest.fn(async () => ({ id: 'dm1', friendshipId: 'f1', senderId: BUYER, receiverId: VENDOR, reactions: {} })), update: rec('directMessage', 'update') },
        user: { findUnique: jest.fn(async () => ({ fcmToken: null })) },
        callLog: { update: jest.fn(async () => ({})) },
        ...overrides,
    };
    return prisma;
}

function wire(user, { rooms = [], prisma = fakePrisma() } = {}) {
    const io = fakeIo();
    const s = fakeSocket(user, rooms);
    new TradeSocketService(io, prisma).registerHandlers(s.socket);
    new ChatSocketService(io, prisma).registerHandlers(s.socket);
    new GroupChatSocketService(io, prisma).registerHandlers(s.socket);
    new FriendSocketService(io, prisma).registerHandlers(s.socket);
    return { io, prisma, ...s };
}

describe('a. group delete_message', () => {
    test('an admin of one group cannot delete a message in another group by naming their own', async () => {
        const w = wire({ id: BUYER });
        await w.fire('delete_message', { messageId: 'gm1', context: 'group', contextId: 'g-mine' });
        expect(w.prisma.writes.filter((x) => x.model === 'groupMessage')).toEqual([]);
        expect(w.prisma.groupMember.findFirst).toHaveBeenCalledWith({ where: { groupId: 'g-other', userId: BUYER, removedAt: null } });
    });

    test('react and edit announce in the message\'s own chat, not the one the client names', async () => {
        const w = wire({ id: BUYER });
        await w.fire('react_to_message', { messageId: 'dm1', emoji: '👍', context: 'friend', contextId: 'f-elsewhere' });
        expect(w.io.emitted.find((e) => e.event === 'reaction_updated').room).toBe('friend_chat_f1');
        const stranger = wire({ id: STRANGER });
        await stranger.fire('react_to_message', { messageId: 'dm1', emoji: '👍', context: 'friend', contextId: 'f1' });
        expect(stranger.prisma.writes).toEqual([]);
    });
});

describe('b. extend_time', () => {
    test('more than 120 minutes is refused', async () => {
        const w = wire({ id: VENDOR });
        await w.fire('extend_time', { tradeId: 7, addedMinutes: 600 });
        expect(w.prisma.trade.update).not.toHaveBeenCalled();
        expect(w.sent[0]).toEqual(expect.objectContaining({ event: 'extend_time_error', payload: expect.objectContaining({ reason: 'too_long' }) }));
    });

    test('a finished trade is not extended', async () => {
        const w = wire({ id: VENDOR }, { prisma: fakePrisma({ trade: { findUnique: jest.fn(async () => tradeRow('COMPLETED')), update: jest.fn() } }) });
        await w.fire('extend_time', { tradeId: 7, addedMinutes: 15 });
        expect(w.prisma.trade.update).not.toHaveBeenCalled();
    });

    test('the vendor extends', async () => {
        const w = wire({ id: VENDOR });
        await w.fire('extend_time', { tradeId: 7, addedMinutes: 15 });
        expect(w.prisma.trade.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { expiresAt: new Date('2030-01-01T10:15:00Z') } });
    });

    test('the buyer\'s ask becomes a request card for the vendor; the deadline does not move', async () => {
        const w = wire({ id: BUYER });
        await w.fire('extend_time', { tradeId: 7, addedMinutes: 15 });
        expect(w.prisma.trade.update).not.toHaveBeenCalled();
        const card = w.prisma.writes.find((x) => x.model === 'message' && x.method === 'create');
        expect(JSON.parse(card.args.data.content)).toEqual(expect.objectContaining({ type: 'TIME_EXTENSION_REQUEST', addedMinutes: 15, status: 'PENDING' }));
        expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ userId: VENDOR }));
        expect(w.sent).toContainEqual(expect.objectContaining({ event: 'extend_time_requested' }));
    });
});

describe('c. marking read', () => {
    test('a stranger cannot mark a trade chat read', async () => {
        const w = wire({ id: STRANGER });
        await w.fire('mark_messages_read', { context: 'trade', contextId: '7' });
        expect(w.prisma.message.updateMany).not.toHaveBeenCalled();
    });

    test('a non-member cannot mark a group read (either event)', async () => {
        const w = wire({ id: STRANGER });
        await w.fire('mark_messages_read', { context: 'group', contextId: 'g-mine', upToMessageId: 'x' });
        await w.fire('group_mark_read', { groupId: 'g-mine', lastMessageId: 'x' });
        expect(w.prisma.groupReadCursor.upsert).not.toHaveBeenCalled();
    });
});

describe('d. typing', () => {
    test.each([
        ['typing', { context: 'trade', contextId: '7', isTyping: true }],
        ['typing_trade', { tradeId: 7, isTyping: true }],
        ['group_typing', { groupId: 'g-mine', isTyping: true }],
        ['typing_friend', { friendshipId: 'f1', isTyping: true }],
    ])('%s reaches no room the sender has not joined', async (event, data) => {
        const w = wire({ id: STRANGER });
        await w.fire(event, data);
        expect(w.relayed).toEqual([]);
    });

    test('typing reaches a room the sender joined', async () => {
        const w = wire({ id: BUYER }, { rooms: ['trade_7'] });
        await w.fire('typing_trade', { tradeId: 7, isTyping: true });
        expect(w.relayed).toEqual([{ room: 'trade_7', event: 'user_typing_trade', payload: { userId: BUYER, isTyping: true } }]);
    });
});

describe('e. client-sent trade events', () => {
    test.each(['trade_update', 'payment_confirmed', 'chat_message', 'new_message'])('%s is not copied into the admin room', async (event) => {
        const w = wire({ id: STRANGER });
        expect(w.handlers[event]).toBeUndefined();
        await w.fire(event, { tradeId: 7, status: 'COMPLETED' });
        expect(w.io.emitted.filter((e) => e.room === 'admin_spy_room' || e.room === 'admin_ops_room')).toEqual([]);
    });
});

describe('f. calls', () => {
    function call() {
        const io = fakeIo();
        const svc = new WebRTCSocketService(io, fakePrisma());
        svc.activeCalls.set('call-1', { callerId: BUYER, calleeId: VENDOR, status: 'ACCEPTED', startedAt: new Date() });
        svc.userCallMap.set(BUYER, 'call-1');
        svc.userCallMap.set(VENDOR, 'call-1');
        return { io, svc };
    }

    test.each(['webrtc_call_end', 'webrtc_call_reject'])('%s from someone outside the call does nothing', async (event) => {
        const { io, svc } = call();
        const s = fakeSocket({ id: STRANGER });
        svc.register(s.socket, STRANGER);
        await s.fire(event, { callId: 'call-1', to: BUYER });
        expect(io.emitted).toEqual([]);
        expect(svc.activeCalls.has('call-1')).toBe(true);
    });

    test('a party ending the call notifies the other party, whatever `to` says', async () => {
        const { io, svc } = call();
        const s = fakeSocket({ id: VENDOR });
        svc.register(s.socket, VENDOR);
        await s.fire('webrtc_call_end', { callId: 'call-1', to: STRANGER });
        expect(io.emitted).toEqual([{ room: `user_${BUYER}`, event: 'webrtc_call_ended', payload: { callId: 'call-1' } }]);
    });
});

describe('g. join_admin_spy', () => {
    function connect(userId, assignment, storedRole = 'ADMIN') {
        const prisma = {
            adminRoleAssignment: { findUnique: jest.fn(async () => (assignment ? { userId, role: assignment, assignedAt: new Date('2026-02-01') } : null)) },
            user: { findUnique: jest.fn(async () => ({ role: storedRole, isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') })), update: jest.fn(() => Promise.resolve()) },
        };
        let onConnection;
        const io = { on: (event, fn) => { if (event === 'connection') onConnection = fn; }, to: () => ({ emit: () => {} }) };
        const noop = { registerHandlers: () => {} };
        setupSocketHandlers(io, {
            prisma, socketRateLimiter: { attach: () => {} },
            tradeSocketService: noop, chatSocketService: noop, groupChatSocketService: noop, friendSocketService: noop, ticketSocketService: noop,
            notificationService: {}, webrtcSocketService: null, pushIfOffline: () => {}, emitBalanceUpdate: async () => {},
        });
        const s = fakeSocket({ id: userId, role: 'ADMIN' });
        onConnection(s.socket);
        return s;
    }

    // Operational events (admin_alert, escrow_*, vendor applications) go to
    // admin_ops_room; the message mirror stays in admin_spy_room. A finance,
    // compliance or read-only admin was refused the one admin room and lost
    // every live alert with it.
    test.each([['READ_ONLY_ADMIN'], ['FINANCE_ADMIN'], ['COMPLIANCE_ADMIN']])('a %s (token says ADMIN) gets the operations room but not the message mirror', async (role) => {
        const s = connect(5, role);
        await s.fire('join_admin_spy');
        expect(s.joined.has('admin_ops_room')).toBe(true);
        expect(s.joined.has('admin_spy_room')).toBe(false);
    });

    test.each([['SUPPORT_ADMIN'], ['SUPER_ADMIN'], [null]])('a %s (null = legacy full admin) joins both rooms', async (role) => {
        const s = connect(5, role);
        await s.fire('join_admin_spy');
        expect(s.joined.has('admin_ops_room')).toBe(true);
        expect(s.joined.has('admin_spy_room')).toBe(true);
    });

    test('an account that is not an admin in the database joins neither, whatever its token says', async () => {
        const s = connect(5, 'FINANCE_ADMIN', 'USER');
        await s.fire('join_admin_spy');
        expect(s.joined.has('admin_ops_room')).toBe(false);
        expect(s.joined.has('admin_spy_room')).toBe(false);
        expect(s.sent).toContainEqual(expect.objectContaining({ event: 'error' }));
    });
});

describe('send_personal_message', () => {
    // It let any user message any user id (no friendship or block check, no
    // rate limit) with a push and an admin-room copy. No client sends it;
    // personal messages go through the REST routes, which check both.
    test('is not handled: nothing is saved, sent or pushed', async () => {
        const prisma = fakePrisma({
            conversation: { findFirst: jest.fn(async () => ({ id: 'pc', participants: [{ id: BUYER, username: 'b' }, { id: STRANGER, username: 's' }] })), create: jest.fn() },
            message: { create: jest.fn(async ({ data }) => ({ id: 'pm1', ...data, createdAt: new Date(), sender: { id: STRANGER, username: 's' } })) },
        });
        const w = wire({ id: STRANGER }, { prisma });
        expect(w.handlers.send_personal_message).toBeUndefined();
        await w.fire('send_personal_message', { otherUserId: BUYER, content: 'hello' });
        expect(prisma.message.create).not.toHaveBeenCalled();
        expect(prisma.conversation.create).not.toHaveBeenCalled();
        expect(w.io.emitted).toEqual([]);
    });
});
