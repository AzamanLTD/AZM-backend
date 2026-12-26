// =============================================================================
// Socket handlers act as the verified socket user, never as an id the client
// puts in the payload.
//
// Before: any logged-in user could join admin_spy_room by sending
// join_admin_spy { adminUserId: 1 } (two listeners with no role check ran
// beside the checked one), and join_trade_chat / join_personal_chat /
// join_group / join_friend_chat trusted data.userId, joining that user's
// private user_<id> room. Send handlers trusted data.senderId, so one user
// could post as another, and send_trade_message / send_friend_message_v2
// wrote into chats the sender was not part of.
//
// Now the only join_admin_spy listener is the role-checked one in
// src/sockets/connectionHandler.js, every handler takes the actor from
// socket.user, and the join handlers no longer join any user_<id> room (the
// user's own room is joined on connect).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const TradeSocketService = require('../services/tradeSocketService');
const ChatSocketService = require('../services/chatSocketService');
const GroupChatSocketService = require('../services/groupChatSocketService');
const FriendSocketService = require('../services/friendSocketService');

const BUYER = 11;
const VENDOR = 12;
const STRANGER = 99;

function fakeIo() {
    const emitted = [];
    return {
        emitted,
        to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }),
        in: () => ({ allSockets: async () => new Set() }),
    };
}

function fakeSocket(user) {
    const handlers = {};
    const joined = new Set();
    const sent = [];
    const socket = {
        id: `sock-${user.id}`,
        user,
        on: (event, fn) => { (handlers[event] = handlers[event] || []).push(fn); },
        join: (room) => joined.add(room),
        leave: (room) => joined.delete(room),
        emit: (event, payload) => sent.push({ event, payload }),
        to: () => ({ emit: () => {} }),
        broadcast: { emit: () => {} },
    };
    // Socket.IO runs every listener registered for an event.
    const fire = async (event, data) => {
        for (const fn of handlers[event] || []) await fn(data);
    };
    return { socket, joined, sent, fire, handlers };
}

function fakePrisma() {
    const created = { message: [], groupMessage: [], directMessage: [] };
    return {
        created,
        trade: {
            findUnique: jest.fn(async ({ where }) => (where.id === 7 ? { id: 7, userId: BUYER, vendorId: VENDOR, expiresAt: new Date(), status: 'PAID' } : null)),
            update: jest.fn(async () => ({})),
        },
        conversation: {
            findUnique: jest.fn(async () => ({ id: 'conv-7', participants: [{ id: BUYER }, { id: VENDOR }] })),
            findFirst: jest.fn(async () => ({ id: 'conv-p', participants: [] })),
            create: jest.fn(async () => ({ id: 'conv-new', participants: [] })),
        },
        message: { create: jest.fn(async ({ data }) => { created.message.push(data); return { ...data, id: 'm1', createdAt: new Date(), sender: { id: data.senderId, username: 'u' } }; }) },
        user: { findUnique: jest.fn(async () => ({ fcmToken: null })) },
        groupMember: {
            findFirst: jest.fn(async ({ where }) => (where.groupId === 'g1' && where.userId === BUYER ? { id: 'gm', role: 'MEMBER' } : null)),
            findMany: jest.fn(async () => []),
        },
        groupMessage: { create: jest.fn(async ({ data }) => { created.groupMessage.push(data); return { ...data, id: 'gm1', createdAt: new Date(), sender: { id: data.senderId, username: 'u' } }; }) },
        groupChat: { findUnique: jest.fn(async () => ({ disappearAfterSeconds: null })), update: jest.fn(async () => ({})) },
        friendship: {
            findUnique: jest.fn(async ({ where }) => (where.id === 'f1'
                ? { id: 'f1', requesterId: BUYER, addresseeId: VENDOR, status: 'ACCEPTED', requester: { id: BUYER }, addressee: { id: VENDOR } }
                : null)),
            update: jest.fn(async () => ({})),
        },
        directMessage: { create: jest.fn(async ({ data }) => { created.directMessage.push(data); return { ...data, id: 'dm1', createdAt: new Date(), sender: { id: data.senderId, username: 'u' } }; }) },
    };
}

function wire(user) {
    const io = fakeIo();
    const prisma = fakePrisma();
    const s = fakeSocket(user);
    new TradeSocketService(io, prisma).registerHandlers(s.socket);
    new ChatSocketService(io, prisma).registerHandlers(s.socket);
    new GroupChatSocketService(io, prisma).registerHandlers(s.socket);
    new FriendSocketService(io, prisma).registerHandlers(s.socket);
    return { io, prisma, created: prisma.created, ...s };
}

describe('admin spy room', () => {
    test('a user who is not an admin cannot join it by naming an admin id', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('join_admin_spy', { adminUserId: 1 });
        expect(w.joined.has('admin_spy_room')).toBe(false);
    });

    test('no service other than the connection handler listens for join_admin_spy', () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        expect(w.handlers.join_admin_spy).toBeUndefined();
    });
});

describe('joining rooms uses the verified user', () => {
    test('join_trade_chat: a stranger naming the buyer joins neither the trade nor the buyer\'s room', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('join_trade_chat', { tradeId: 7, userId: BUYER });
        expect(w.joined.has('trade_7')).toBe(false);
        expect(w.joined.has(`user_${BUYER}`)).toBe(false);
        expect(w.sent).toContainEqual({ event: 'chat_error', payload: { reason: 'not_participant' } });
    });

    test('join_trade_chat: the buyer joins the trade room and no user room', async () => {
        const w = wire({ id: BUYER, role: 'USER' });
        await w.fire('join_trade_chat', { tradeId: 7, userId: STRANGER });
        expect(w.joined.has('trade_7')).toBe(true);
        expect([...w.joined].filter((r) => r.startsWith('user_'))).toEqual([]);
    });

    test('join_personal_chat never joins another user\'s room', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('join_personal_chat', { userId: BUYER, otherUserId: VENDOR });
        expect([...w.joined].filter((r) => r.startsWith('user_'))).toEqual([]);
    });

    test('join_group: membership is checked for the socket user, not data.userId', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('join_group', { groupId: 'g1', userId: BUYER });
        expect(w.joined.has('group_g1')).toBe(false);
        expect(w.joined.has(`user_${BUYER}`)).toBe(false);
        expect(w.prisma.groupMember.findFirst).toHaveBeenCalledWith({ where: { groupId: 'g1', userId: STRANGER, removedAt: null } });
    });

    test('join_friend_chat: a stranger naming a friend joins nothing', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('join_friend_chat', { friendshipId: 'f1', userId: BUYER });
        expect(w.joined.has('friend_chat_f1')).toBe(false);
        expect(w.joined.has(`user_${BUYER}`)).toBe(false);
    });

    test('join_friend_chat: a friend joins the chat room and no user room', async () => {
        const w = wire({ id: VENDOR, role: 'USER' });
        await w.fire('join_friend_chat', { friendshipId: 'f1', userId: BUYER });
        expect(w.joined.has('friend_chat_f1')).toBe(true);
        expect([...w.joined].filter((r) => r.startsWith('user_'))).toEqual([]);
    });
});

describe('sending uses the verified user', () => {
    test('send_trade_message: a stranger cannot post in a trade chat, as anyone', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('send_trade_message', { tradeId: 7, senderId: BUYER, content: 'pay me here' });
        expect(w.created.message).toEqual([]);
    });

    test('send_trade_message: a participant posts as themselves whatever senderId says', async () => {
        const w = wire({ id: VENDOR, role: 'USER' });
        await w.fire('send_trade_message', { tradeId: 7, senderId: BUYER, content: 'hello' });
        expect(w.created.message).toHaveLength(1);
        expect(w.created.message[0].senderId).toBe(VENDOR);
    });

    test('send_group_message: written as the socket user, refused when they are not a member', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('send_group_message', { groupId: 'g1', senderId: BUYER, content: 'hi' });
        expect(w.created.groupMessage).toEqual([]);
    });

    test('susu_event_card: neither members nor strangers can issue transaction cards', async () => {
        const stranger = wire({ id: STRANGER, role: 'USER' });
        await stranger.fire('susu_event_card', { groupId: 'g1', type: 'SUSU_PAYOUT', senderId: BUYER, metadata: { amount: 500 } });
        expect(stranger.created.groupMessage).toEqual([]);

        const member = wire({ id: BUYER, role: 'USER' });
        await member.fire('susu_event_card', { groupId: 'g1', type: 'SUSU_PAYOUT', senderId: VENDOR, metadata: {} });
        expect(member.created.groupMessage).toEqual([]);
        await member.fire('send_group_message', { groupId: 'g1', senderId: VENDOR, content: 'hello' });
        expect(member.created.groupMessage).toHaveLength(1);
        expect(member.created.groupMessage[0].senderId).toBe(BUYER);
    });

    test('send_friend_message and send_friend_message_v2: a stranger cannot post in a friendship', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('send_friend_message', { friendshipId: 'f1', senderId: BUYER, content: 'hi' });
        await w.fire('send_friend_message_v2', { friendshipId: 'f1', senderId: BUYER, content: 'hi' });
        expect(w.created.directMessage).toEqual([]);
    });

    test('send_friend_message_v2: a friend posts as themselves whatever senderId says', async () => {
        const w = wire({ id: BUYER, role: 'USER' });
        await w.fire('send_friend_message_v2', { friendshipId: 'f1', senderId: VENDOR, content: 'hi' });
        expect(w.created.directMessage).toHaveLength(1);
        expect(w.created.directMessage[0]).toEqual(expect.objectContaining({ senderId: BUYER, receiverId: VENDOR }));
    });

    test('send_crypto_transfer: the incoming notice names the socket user as sender', async () => {
        const w = wire({ id: STRANGER, role: 'USER' });
        await w.fire('send_crypto_transfer', { senderId: BUYER, receiverId: VENDOR, amountUsdc: 50 });
        const incoming = w.io.emitted.find((e) => e.event === 'transfer_incoming');
        expect(incoming.payload.fromUserId).toBe(STRANGER);
        expect(w.io.emitted.find((e) => e.event === 'transfer_pending').room).toBe(`user_${STRANGER}`);
    });

    test('extend_time: only the buyer or vendor may move a trade deadline', async () => {
        const stranger = wire({ id: STRANGER, role: 'USER' });
        await stranger.fire('extend_time', { tradeId: 7, addedMinutes: 30 });
        expect(stranger.prisma.trade.update).not.toHaveBeenCalled();
        expect(stranger.sent).toContainEqual({ event: 'extend_time_error', payload: { reason: 'not_participant' } });
    });
});
