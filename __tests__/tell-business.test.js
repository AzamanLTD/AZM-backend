jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { tellBusiness, tellPerson, tellWorker, whoCanAnswer } = require('../services/tellBusiness');
const { kindOf } = require('../services/notificationChoices');
const { tellOtherSide } = require('../services/storeChatNotices');

const STAFF = [
    { userId: 1, permissions: ['*'] }, // the owner is also on the staff list
    { userId: 2, permissions: ['reservations.manage'] },
    { userId: 3, permissions: ['kitchen.view'] },
    { userId: 4, permissions: ['*'] },
];
function setUp({ send = jest.fn(async () => ({})), row = { id: 'n1', createdAt: 'now' } } = {}) {
    const emit = jest.fn();
    const prisma = {
        businessProfile: { findUnique: jest.fn(async () => ({ userId: 1 })) },
        businessEmployee: { findMany: jest.fn(async () => STAFF) },
        businessNotification: { create: jest.fn(async () => row) },
    };
    const parts = { prisma, notificationService: { sendNotification: send }, socketio: { to: jest.fn(() => ({ emit })) } };
    return { app: { get: (key) => parts[key] }, prisma, send, emit };
}

test('shop message alerts carry the same saved id on either side, never the text or draft key', async () => {
    const { app, prisma, send } = setUp();
    prisma.message = { findFirst: async () => null };
    prisma.user = { findUnique: async () => ({ displayName: 'Ama' }) };
    prisma.businessProfile.findUnique.mockResolvedValue({ businessName: 'Osu', userId: 1 });
    const conversation = { businessProfileId: 'store', participantBId: 8, conversationId: 'thread' };
    const privateFields = { content: 'customer text', localId: 'private draft' };
    await tellOtherSide(app, { conversation, message: { ...privateFields, senderId: 8, id: 'question-1' } });
    expect(send.mock.calls.map(([n]) => n.userId)).toEqual([1, 4]);
    for (const [notice] of send.mock.calls) {
        expect(notice.actionPayload).toMatchObject({
            opens: 'CUSTOMER_CHAT', customerId: 8, businessId: 'store', messageId: 'question-1',
        });
    }
    await tellOtherSide(app, { conversation, message: { ...privateFields, senderId: 1, id: 'answer-2' } });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0]).toMatchObject({
        userId: 8, actionPayload: { type: 'STORE_MESSAGE', businessId: 'store', messageId: 'answer-2' },
    });
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/customer text|private draft/);
});
const asked = { businessProfileId: 'b', rights: ['reservations.manage'], title: 'A guest asks for a room', body: 'Kwame, 3 nights.', opens: 'RESERVATION', ids: { reservationId: 'r1' } };

test('the owner once, and only active staff who can answer', async () => {
    const { prisma } = setUp();
    const people = await whoCanAnswer(prisma, { businessProfileId: 'b', rights: ['reservations.manage'] });
    expect(people).toEqual([{ userId: 1, isOwner: true }, { userId: 2, isOwner: false }, { userId: 4, isOwner: false }]);
    expect(prisma.businessEmployee.findMany.mock.calls[0][0].where).toEqual({ businessProfileId: 'b', status: 'ACTIVE' });
});

test('each hears it on their own phone, and a tap knows what to open', async () => {
    const { app, prisma, send } = setUp();
    expect(await tellBusiness(app, asked)).toBe(3);
    expect(prisma.businessNotification.create.mock.calls[0][0].data).toEqual(expect.objectContaining({ type: 'BUSINESS_UPDATE', metadata: { reservationId: 'r1', opens: 'RESERVATION' } }));
    const [owner, member] = send.mock.calls.map(([notice]) => notice);
    expect(owner.actionPayload).toEqual(expect.objectContaining({ route: '/business/notifications', opens: 'RESERVATION', reservationId: 'r1', businessId: 'b' }));
    expect(member.actionPayload).toEqual(expect.objectContaining({ route: '/worker', side: 'BUSINESS', opens: 'RESERVATION' }));
});

test('whoever did it is not told about it', async () => {
    const { app, send } = setUp();
    await tellBusiness(app, { ...asked, except: 2 });
    expect(send.mock.calls.map(([notice]) => notice.userId)).toEqual([1, 4]);
});

test('one phone that fails does not stop the others, and nothing is thrown', async () => {
    const send = jest.fn(async ({ userId }) => { if (userId === 1) throw new Error('no'); return {}; });
    const { app } = setUp({ send });
    expect(await tellBusiness(app, asked)).toBe(2);
    await expect(tellBusiness({ get: () => null }, asked)).resolves.toBe(0);
    await expect(tellBusiness(app, { ...asked, opens: 'NOWHERE' })).resolves.toBe(0);
});

test('a guest without an account has nobody to tell', async () => {
    const { app, send } = setUp();
    expect(await tellPerson(app, { userId: null, title: 'a', body: 'b', payload: {} })).toBe(false);
    expect(send).not.toHaveBeenCalled();
});

test('news about a job is filed under work, so a person can turn it off alone', async () => {
    const { app, send } = setUp();
    await tellWorker(app, { userId: 9, businessProfileId: 'b', title: 'Your day off', body: 'Approved.', opens: 'TIME_OFF', ids: { requestId: 't' } });
    const { category, actionPayload } = send.mock.calls[0][0];
    expect(kindOf(category, actionPayload)).toBe('work');
    await tellBusiness(app, asked);
    expect(kindOf('STOREFRONT', send.mock.calls[1][0].actionPayload)).toBe('orders');
});
