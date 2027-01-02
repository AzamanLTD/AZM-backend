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

    test('a diner can ask about a visible dish in a current restaurant menu', async () => {
        state.business.category = 'FOOD_BEVERAGE';
        expect((await ask({ menu: true })).status).toBe(200);
        expect(prisma.businessProduct.findFirst.mock.calls[0][0].where).toEqual({
            id: 'p-1', businessProfileId: 'bp-1', isActive: true, isAvailable: true, AND: [shelfVisibleWhere()],
            OR: [{ catalogSectionId: null }, { catalogSection: { businessProfileId: 'bp-1', isActive: true } }],
        });
    });

    test('a menu claim cannot open a conversation for a different vertical or an unavailable dish', async () => {
        state.business.category = 'HOSPITALITY';
        expect((await ask({ menu: true })).status).toBe(404);
        state.business.category = 'FOOD_BEVERAGE';
        state.product = null;
        expect((await ask({ menu: true })).status).toBe(404);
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

describe('merchant purchase history in cart discussions', () => {
    const history = () => request(app()).get('/api/direct-messages/cart-questions')
        .set('x-test-user', String(OWNER)).query({ businessId: 'bp-1', userId: CUSTOMER });

    beforeEach(() => {
        state.support = SUPPORT;
        require('../middleware/requirePermission').resolveBusinessContext.mockResolvedValue({
            businessProfileId: 'bp-1', isBusinessOwner: true,
        });
        prisma.cartOffer = { findMany: jest.fn(async () => [{
            id: 'cart-1', messageId: 'm-1', subtotalGhs: '20.00', totalGhs: '20.00',
            expiresAt: new Date(Date.now() + 10000), items: [],
        }]) };
        prisma.$queryRaw.mockResolvedValue([{ purchases: 2 }]);
    });

    test('the owner sees the scoped count without customer order details', async () => {
        const res = await history();
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ canOffer: true, completedPurchases: 2 });
        expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.any(Array), 'bp-1', CUSTOMER, 'POS-%');
    });

    test('a chat reader cannot fetch a purchase count without promotions access', async () => {
        const roles = require('../middleware/requirePermission');
        roles.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: false });
        roles.resolvePermissions.mockResolvedValue(['customers.messages']);
        prisma.businessEmployee.findFirst = jest.fn(async () => ({ id: 'staff' }));
        expect((await history()).body).toMatchObject({ canOffer: false, completedPurchases: null });
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    test('an empty discussion does not expose a customer history', async () => {
        prisma.cartOffer.findMany.mockResolvedValue([]);
        expect((await history()).body).toMatchObject({ completedPurchases: null });
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
});

describe('GET /my-thread', () => {
    const question = (id, changes = {}) => ({
        id, conversationId: SUPPORT.conversationId, content: 'Could we agree a price?',
        senderId: CUSTOMER, messageType: 'TEXT', createdAt: AT, ...changes,
    });
    function purchase(messageId, orderId = 'o1') {
        const items = [
            { productId: 'p1', quantity: 2, name: 'Shirt', unitGhs: '25.50', variants: { Size: 'L', Colour: 'Blue' } },
            { productId: 'p2', quantity: 1, name: 'Tote', unitGhs: '10.00', variants: {} },
        ];
        return {
            businessProfileId: 'bp-1', customerId: CUSTOMER, conversationId: SUPPORT.conversationId,
            messageId, orderId, orderRef: 'AZM-' + orderId, subtotalGhs: '61.00', items,
            signature: require('../services/cartOffers').signature(items),
            lines: [
                { productId: 'p2', quantity: 1, unitGhs: '10.00', lineTotalGhs: '10.00', variants: null },
                { productId: 'p1', quantity: 2, unitGhs: '25.50', lineTotalGhs: '51.00', variants: { Colour: 'Blue', Size: 'L' } },
            ],
        };
    }

    test('only the original customer questions link to their own purchases with one scoped lookup', async () => {
        state.support = SUPPORT;
        state.messages = [
            question('m1'), question('m2'), question('m3', { content: 'Order AZM-o1' }),
            question('staff', { senderId: OWNER }), question('deleted', { deletedAt: AT }),
            question('expired', { expiresAt: new Date(0) }), question('edit', { editedAt: AT }),
            question('link', { messageType: 'LINK' }),
        ];
        prisma.$queryRaw.mockResolvedValueOnce([
            purchase('m2', 'o2'), purchase('m1'), purchase('staff'), purchase('deleted'), purchase('expired'),
            purchase('edit'), purchase('link'),
        ]);
        const res = await read({ businessId: 'bp-1', userId: 99, orderId: 'fake', conversationId: 'wrong' });
        expect(res.status).toBe(200);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        const [parts, ...scope] = prisma.$queryRaw.mock.calls[0];
        expect(scope).toEqual(['bp-1', CUSTOMER, SUPPORT.conversationId, ['m1', 'm2', 'm3']]);
        const sql = parts.join('?');
        for (const condition of [
            'o.id = c."orderId"', 'o."businessProfileId" = c."businessProfileId"', 'o."customerId" = c."customerId"',
            'c."offeredAt" <= c."consumedAt"', 'c."consumedAt" < c."expiresAt"', 'o."escrowId" IS NULL',
            "o.currency = 'GHS'", `o."paymentMode" = 'DIRECT'`, 'o."amountGhs" = c."offeredTotalGhs"',
            'o."discountAmount" = c."subtotalGhs" - c."offeredTotalGhs"',
        ]) expect(sql).toContain(condition);
        const [first, second, ...others] = res.body.messages;
        expect(first).toEqual({ id: 'm1', senderType: 'user', text: 'Could we agree a price?', createdAt: AT,
            cartOrder: { orderId: 'o1', orderRef: 'AZM-o1', businessProfileId: 'bp-1' } });
        expect(second.cartOrder).toEqual({ orderId: 'o2', orderRef: 'AZM-o2', businessProfileId: 'bp-1' });
        for (const m of others) expect(m).not.toHaveProperty('cartOrder');
        nothingWritten();
    });

    test.each([
        ['wrong business', r => { r.businessProfileId = 'other'; }],
        ['wrong customer', r => { r.customerId = 99; }],
        ['wrong conversation', r => { r.conversationId = 'other'; }],
        ['till receipt', r => { r.orderRef = 'POS-999'; }],
        ['changed product', r => { r.lines[0].productId = 'other'; }],
        ['changed size', r => { r.lines[1].variants.Size = 'S'; }],
        ['changed quantity', r => { r.lines[1].quantity = 1; }],
        ['inconsistent line total', r => { r.lines[1].lineTotalGhs = '50.00'; }],
        ['missing price', r => { r.lines[1].unitGhs = null; }],
        ['changed subtotal', r => { r.subtotalGhs = '59.99'; }],
        ['changed snapshot', r => { r.items[0].unitGhs = '20.00'; }],
        ['missing evidence', r => { r.items = null; }],
        ['broken snapshot', r => { r.items[1] = null; }],
    ])('a %s leaves the original message readable without an order link', async (_, change) => {
        state.support = SUPPORT;
        state.messages = [question('m1')];
        const receipt = purchase('m1');
        change(receipt);
        prisma.$queryRaw.mockResolvedValueOnce([receipt]);
        const res = await read();
        expect(res.status).toBe(200);
        expect(res.body.messages[0]).not.toHaveProperty('cartOrder');
    });

    test.each(['42P01', '42703'])('a pending cart migration (%s) does not interrupt chat', async code => {
        state.support = SUPPORT;
        state.messages = [question('m1')];
        prisma.$queryRaw.mockRejectedValueOnce({ code: 'P2010', meta: { code } });
        const res = await read();
        expect(res.status).toBe(200);
        expect(res.body.messages).toEqual([
            { id: 'm1', senderType: 'user', text: 'Could we agree a price?', createdAt: AT },
        ]);
    });

    test('the public storefront code follows the server profile, never the query or a suspended store', async () => {
        state.business.bizId = 'BIZ-BAY';
        const empty = await read({ businessId: 'bp-1', bizId: 'BIZ-WRONG' });
        expect(empty.body).toEqual({ success: true, bizId: 'BIZ-BAY', messages: [] });
        state.support = SUPPORT;
        expect((await read()).body.bizId).toBe('BIZ-BAY');
        state.business.isSuspended = true;
        expect((await read()).body).toEqual({ success: true, messages: [] });
    });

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
    const orderQuestion = (text = 'Order AZM-001: When can I collect?') =>
        request(app()).post('/api/direct-messages/my-thread').set('x-test-user', String(CUSTOMER))
            .send({ businessId: 'bp-1', userId: 9, text });

    test('a purchase opens its own support thread before acceptance without exposing private pickup details', async () => {
        prisma.businessOrder = { findFirst: jest.fn(async () => ({ businessProfile: { userId: OWNER } })) };
        const response = await orderQuestion();
        expect(response.status).toBe(200);
        expect(prisma.businessOrder.findFirst).toHaveBeenCalledWith({
            where: {
                orderRef: 'AZM-001', customerId: CUSTOMER, businessProfileId: 'bp-1', fulfilment: { not: null },
                businessProfile: { isSuspended: false, userId: { not: CUSTOMER } },
            },
            select: { businessProfile: { select: { userId: true } } },
        });
        expect(prisma.businessConversation.create.mock.calls[0][0].data).toMatchObject({
            participantAId: OWNER, participantBId: CUSTOMER, channel: 'CUSTOMER_SUPPORT', createdBy: CUSTOMER,
        });
        expect(response.body.message.text).toBe('Order AZM-001: When can I collect?');
        expect(emit).toHaveBeenCalledWith('user_' + OWNER, 'biz_new_message', expect.any(Object));
    });

    test('a foreign purchase cannot start a conversation', async () => {
        prisma.businessOrder = { findFirst: jest.fn(async () => null) };
        expect((await orderQuestion()).status).toBe(404);
        nothingWritten();
    });

    test.each(['Order POS-123: Hello', 'Order AZM-001: ', 'Order ???: Hello'])(
        'an invalid or till reference is never looked up: %s', async text => {
            prisma.businessOrder = { findFirst: jest.fn() };
            expect((await orderQuestion(text)).status).toBe(404);
            expect(prisma.businessOrder.findFirst).not.toHaveBeenCalled();
            nothingWritten();
        },
    );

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
