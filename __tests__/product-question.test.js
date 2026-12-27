// =============================================================================
// Customer product questions (POST /api/direct-messages/product-question and
// GET /api/direct-messages/my-thread), through the real routes and service
// with a mocked database.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({ resolveBusinessContext: jest.fn(), resolvePermissions: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        const id = Number(req.headers['x-test-user']);
        if (!id) return res.status(401).json({ success: false });
        req.user = { id };
        return next();
    },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, res, next) => next() }));

const express = require('express');
const request = require('supertest');
const { shelfVisibleWhere } = require('../services/productStockDisplay');

const OWNER = 7;
const CUSTOMER = 42;
const AT = '2026-12-20T10:00:00.000Z';
const SUPPORT = { id: 'bc-1', conversationId: 'conv-1', channel: 'CUSTOMER_SUPPORT', participantAId: OWNER, participantBId: CUSTOMER };

let state;
let prisma;
let emit;

// Answers a lookup by its channel; the support lookup must name the customer slot.
const findConversation = jest.fn(async ({ where }) => {
    if (where.channel === 'CUSTOMER_SUPPORT') return state.support && state.support.participantBId === where.participantBId ? state.support : null;
    if (where.channel === null) return state.legacy;
    throw new Error('a conversation lookup without an explicit channel');
});

beforeEach(() => {
    jest.clearAllMocks();
    state = {
        business: { id: 'bp-1', userId: OWNER, isSuspended: false, category: 'RETAIL', offeredCategories: [], businessMeta: null },
        product: { name: 'Kente tote' },
        support: null,
        legacy: null,
        messages: [],
    };
    prisma = {
        businessProfile: { findUnique: jest.fn(async () => state.business) },
        businessEmployee: { findMany: jest.fn(async () => []) },
        businessProduct: { findFirst: jest.fn(async () => state.product) },
        businessConversation: {
            findFirst: findConversation,
            create: jest.fn(async ({ data }) => ({ id: 'bc-new', ...data })),
            update: jest.fn(async () => ({})),
        },
        conversation: { create: jest.fn(async () => ({ id: 'conv-new' })) },
        user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id })) },
        message: {
            create: jest.fn(async ({ data }) => ({ id: 'm-1', createdAt: AT, ...data })),
            findMany: jest.fn(async () => state.messages),
        },
        $queryRawUnsafe: jest.fn(async () => [{ id: 'bp-1' }]),
        $queryRaw: jest.fn(async () => [{ id: 'conv-1', n: 2 }]),
    };
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
    emit = jest.fn();
});

const app = () => {
    const a = express();
    a.use(express.json());
    a.set('prisma', prisma);
    a.set('socketio', { to: (room) => ({ emit: (event, payload) => emit(room, event, payload) }) });
    a.use('/api/direct-messages', require('../routes/businessDirectMessageRoutes'));
    return a;
};
const ask = (body = {}, user = CUSTOMER) => request(app()).post('/api/direct-messages/product-question')
    .set('x-test-user', String(user)).send({ businessId: 'bp-1', productId: 'p-1', text: ' Is it in blue? ', ...body });
const read = (query = { businessId: 'bp-1' }, user = CUSTOMER) => request(app()).get('/api/direct-messages/my-thread')
    .set('x-test-user', String(user)).query(query);
const nothingWritten = () => {
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(prisma.conversation.create).not.toHaveBeenCalled();
    expect(prisma.businessConversation.create).not.toHaveBeenCalled();
};

describe('POST /product-question', () => {
    test('opens the support thread with the owner and answers with the four message fields', async () => {
        const res = await ask();
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: { id: 'm-1', text: 'About Kente tote: Is it in blue?', senderType: 'user', createdAt: AT },
        });
        expect(prisma.businessConversation.create.mock.calls[0][0].data).toEqual({
            businessProfileId: 'bp-1', conversationId: 'conv-new', participantAId: OWNER, participantBId: CUSTOMER,
            createdBy: CUSTOMER, channel: 'CUSTOMER_SUPPORT',
        });
        expect(emit).toHaveBeenCalledWith(`user_${OWNER}`, 'biz_new_message', expect.objectContaining({ conversationId: 'conv-new' }));
    });

    test('a second question goes into the same support thread', async () => {
        state.support = SUPPORT;
        expect((await ask()).status).toBe(200);
        expect(prisma.businessConversation.create).not.toHaveBeenCalled();
        expect(prisma.message.create.mock.calls[0][0].data).toMatchObject({ conversationId: 'conv-1', senderId: CUSTOMER });
    });

    test('a caller-supplied userId is ignored: the customer is the signed-in person', async () => {
        await ask({ userId: 99 });
        expect(prisma.businessConversation.create.mock.calls[0][0].data.participantBId).toBe(CUSTOMER);
        expect(prisma.message.create.mock.calls[0][0].data.senderId).toBe(CUSTOMER);
    });

    test('the product is looked up on the public shelf of that business', async () => {
        await ask();
        expect(prisma.businessProduct.findFirst.mock.calls[0][0].where).toEqual({
            id: 'p-1', businessProfileId: 'bp-1', isActive: true, isAvailable: true, AND: [shelfVisibleWhere()],
        });
    });

    test('a product that is not on the shelf is refused and nothing is written', async () => {
        state.product = null;
        expect((await ask()).status).toBe(404);
        nothingWritten();
    });

    test.each([
        ['unknown', () => { state.business = null; }],
        ['suspended', () => { state.business.isSuspended = true; }],
        ['a restaurant', () => { state.business.category = 'FOOD_BEVERAGE'; }],
        ['a retailer that opens as a restaurant', () => {
            Object.assign(state.business, { offeredCategories: ['FOOD_BEVERAGE'], businessMeta: { experienceVertical: 'FOOD_BEVERAGE' } });
        }],
    ])('a store that is %s is refused and nothing is written', async (_name, arrange) => {
        arrange();
        expect((await ask()).status).toBe(404);
        nothingWritten();
    });

    test('a business that chose to open as a shop accepts questions', async () => {
        Object.assign(state.business, { category: 'FOOD_BEVERAGE', offeredCategories: ['RETAIL'], businessMeta: { experienceVertical: 'RETAIL' } });
        expect((await ask()).status).toBe(200);
    });

    test('the owner cannot ask their own store', async () => {
        expect((await ask({}, OWNER)).status).toBe(403);
        nothingWritten();
    });

    test('a legacy conversation is refused, never written to or duplicated', async () => {
        state.legacy = { id: 'bc-old' };
        expect((await ask()).status).toBe(409);
        nothingWritten();
    });

    test('the support thread is used even when a legacy conversation also exists', async () => {
        state.support = SUPPORT;
        state.legacy = { id: 'bc-old' };
        expect((await ask()).status).toBe(200);
        expect(prisma.message.create.mock.calls[0][0].data.conversationId).toBe('conv-1');
    });

    test.each([
        ['businessId', undefined], ['businessId', { not: '' }], ['productId', ''], ['productId', { not: '' }], ['text', '   '], ['text', ['x']],
    ])('refuses a bad %s (%j) before any database read', async (field, value) => {
        expect((await ask({ [field]: value })).status).toBe(400);
        expect(prisma.businessProfile.findUnique).not.toHaveBeenCalled();
    });

    test('a long product name is shortened so the question shows in the inbox preview', async () => {
        state.product = { name: 'x'.repeat(200) };
        await ask();
        expect(prisma.businessConversation.update.mock.calls[0][0].data.lastMessagePreview).toMatch(/…: Is it in blue\?$/);
    });

    test('needs a signed-in person', async () => {
        const res = await request(app()).post('/api/direct-messages/product-question').send({ businessId: 'bp-1', productId: 'p-1', text: 'x' });
        expect(res.status).toBe(401);
    });
});

describe('GET /my-thread', () => {
    test('returns the caller\'s own support thread, with staff replies as the business', async () => {
        state.support = SUPPORT;
        state.messages = [
            { id: 'm-1', content: 'Blue?', senderId: CUSTOMER, createdAt: AT },
            { id: 'm-2', content: 'Yes', senderId: 31, createdAt: AT },
        ];
        const res = await read({ businessId: 'bp-1', userId: '99' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            success: true,
            messages: [
                { id: 'm-1', text: 'Blue?', senderType: 'user', createdAt: AT },
                { id: 'm-2', text: 'Yes', senderType: 'business', createdAt: AT },
            ],
        });
        expect(prisma.message.findMany.mock.calls[0][0].where).toEqual({ conversationId: 'conv-1' });
    });

    test('another customer gets an empty list, not this thread', async () => {
        state.support = SUPPORT;
        const res = await read(undefined, 99);
        expect(res.body).toEqual({ success: true, messages: [] });
        expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    test('a thread with a store that was later suspended stays readable', async () => {
        state.support = SUPPORT;
        state.business.isSuspended = true;
        expect((await read()).status).toBe(200);
    });

    test.each([
        ['a legacy conversation', 409, () => { state.legacy = { id: 'bc-old' }; }],
        ['an unknown store', 404, () => { state.business = null; }],
    ])('%s is refused (%i) and no message is read', async (_name, status, arrange) => {
        arrange();
        expect((await read()).status).toBe(status);
        expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    test('the owner is refused and a missing businessId is a bad request', async () => {
        expect((await read(undefined, OWNER)).status).toBe(403);
        expect((await read({})).status).toBe(400);
    });
});

describe('Marketplace inbox', () => {
    test('only customer support with actual messages is listed for the signed-in customer', async () => {
        prisma.businessConversation.findMany = jest.fn(async () => [{
            businessProfile: { id: 'bp-1', businessName: 'Stay', logoUrl: null, isSuspended: true },
            conversationId: 'conv-1', lastMessageAt: AT, lastMessagePreview: 'Welcome',
        }]);
        const result = await request(app()).get('/api/direct-messages/my-inbox?userId=9').set('x-test-user', String(CUSTOMER));
        expect(result.status).toBe(200);
        expect(prisma.businessConversation.findMany.mock.calls[0][0].where).toEqual({
            participantBId: CUSTOMER, channel: 'CUSTOMER_SUPPORT', lastMessagePreview: { not: null },
            businessProfile: { userId: { not: CUSTOMER } },
        });
        expect(result.body.conversations).toEqual([{ businessId: 'bp-1', businessName: 'Stay', logoUrl: null, canReply: false, lastMessageAt: AT, lastMessagePreview: 'Welcome', unreadCount: 2 }]);
    });
    const reply = () => request(app()).post('/api/direct-messages/my-thread')
        .set('x-test-user', String(CUSTOMER)).send({ businessId: 'bp-1', userId: 9, text: 'Thanks' });
    test('reply cannot start a new conversation', async () => {
        state.support = null;
        expect((await reply()).status).toBe(404);
        nothingWritten();
    });
    test('existing support replies keep customer identity and hide staff identifiers', async () => {
        state.support = SUPPORT;
        const result = await reply();
        expect(result.status).toBe(200);
        expect(findConversation.mock.calls.at(-1)[0].where).toEqual({
            businessProfileId: 'bp-1', participantBId: CUSTOMER, channel: 'CUSTOMER_SUPPORT',
            lastMessagePreview: { not: null }, businessProfile: { isSuspended: false, userId: { not: CUSTOMER } },
        });
        expect(result.body.message).toEqual({ id: 'm-1', senderType: 'user', text: 'Thanks', createdAt: AT });
    });
});
