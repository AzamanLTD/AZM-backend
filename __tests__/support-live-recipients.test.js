const { BusinessDirectMessageService } = require('../services/businessOS/businessDirectMessageService');

function setup() {
    const conv = { id: 1, conversationId: 'c', channel: 'CUSTOMER_SUPPORT', businessProfileId: 9, participantAId: 2, participantBId: 3 };
    const emitted = [];
    const io = { to: room => ({ emit: event => emitted.push([room, event]) }) };
    const db = {
        $transaction: fn => fn(db),
        message: { create: async ({ data }) => ({ id: 6, ...data }) },
        businessConversation: { update: jest.fn() },
        businessProfile: { findUnique: jest.fn().mockResolvedValue({ userId: 1 }) },
        businessEmployee: { findMany: jest.fn().mockResolvedValue([
            { userId: 2, permissions: ['stock.view'] },
            { userId: 4, permissions: ['customers.messages'] },
        ]) },
    };
    const svc = new BusinessDirectMessageService(db, io);
    const send = senderId => svc._appendMessage({ conv, senderId, content: 'Hello', viewerIsStaff: senderId !== 3 });
    const rooms = event => emitted.filter(row => row[1] === event).map(row => row[0]).sort();
    return { db, send, rooms, conv, svc };
}

test('a former responder no longer receives customer messages', async () => {
    const { send, rooms, db } = setup();
    await send(3);
    expect(rooms('new_message')).toEqual(['user_1', 'user_4']);
    expect(rooms('biz_new_message')).toEqual(['user_1', 'user_4']);
    expect(db.businessEmployee.findMany.mock.calls[0][0].where).toEqual({ businessProfileId: 9, status: 'ACTIVE' });
});

test('a reply reaches the customer once and the authorised colleague', async () => {
    const { send, rooms } = setup();
    await send(4);
    expect(rooms('biz_new_message')).toEqual(['user_1', 'user_3']);
});

test('a failed staff lookup never falls back to the opener or fails a saved reply', async () => {
    const { send, rooms, db } = setup();
    db.businessEmployee.findMany.mockRejectedValue(new Error('offline'));
    await send(4);
    expect(rooms('new_message')).toEqual(['user_3']);
});

test('internal threads stay between their participants', async () => {
    const { send, rooms, conv } = setup();
    conv.channel = 'INTERNAL';
    await send(3);
    expect(rooms('new_message')).toEqual(['user_2']);
});

test('legacy replies also use the current staff and preserve the legacy envelope', async () => {
    const { svc, conv, rooms } = setup();
    await svc.publishMessage(conv, { senderId: 4, content: 'Reply' }, true, { legacy: true });
    expect(rooms('biz_new_message')).toEqual(['user_1', 'user_3']);
    expect(rooms('customer_chat_changed')).toEqual(['user_1']);
    expect(rooms('new_message')).toEqual([]);
});
