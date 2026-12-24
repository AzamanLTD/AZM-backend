// =============================================================================
// A passenger's questions to a coach operator
// (POST /api/direct-messages/trip-question, then my-thread and the portal's
// send), through the real routes and service with a mocked database.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({
    resolveBusinessContext: jest.fn(),
    resolvePermissions: jest.fn(async () => ['customers.messages']),
    requirePermission: () => (req, res, next) => next(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        const id = Number(req.headers['x-test-user']);
        if (!id) return res.status(401).json({ success: false });
        req.user = { id };
        return next();
    },
    adminOnly: (req, res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, res, next) => next() }));

const express = require('express');
const request = require('supertest');
const { resolveBusinessContext } = require('../middleware/requirePermission');

const OWNER = 7;
const CLERK = 31;
const RIDER = 42;
const AT = '2026-12-20T10:00:00.000Z';
const HOUR = 3600_000;
const LEAVES = new Date(Date.UTC(2099, 11, 24, 14, 30));
const SUPPORT = { id: 'bc-1', conversationId: 'conv-1', channel: 'CUSTOMER_SUPPORT', participantAId: OWNER, participantBId: RIDER };

let state;
let prisma;

beforeEach(() => {
    jest.clearAllMocks();
    resolveBusinessContext.mockImplementation(async (_db, user) => ([OWNER, CLERK].includes(user.id)
        ? { businessProfileId: 'bp-1', isBusinessOwner: user.id === OWNER } : null));
    state = {
        trip: {
            origin: 'Accra', destination: 'Kumasi', departureAt: LEAVES, status: 'SCHEDULED',
            businessProfile: { userId: OWNER, isSuspended: false },
        },
        runsTrips: true, booking: null, support: null, legacy: null, blocks: [],
    };
    prisma = {
        transitTrip: {
            findFirst: jest.fn(async ({ where }) => {
                if (where.id) return where.id === 't-1' && where.businessProfileId === 'bp-1' ? state.trip : null;
                return state.runsTrips ? state.trip : null;
            }),
        },
        transitBooking: { findFirst: jest.fn(async ({ where }) => (where.customerId === RIDER && where.tripId === 't-1' ? state.booking : null)) },
        userBlock: {
            findMany: jest.fn(async ({ where }) => state.blocks.filter((b) => where.OR.some((c) => Object.entries(c).every(([k, v]) => b[k] === v)))),
        },
        businessConversation: {
            findFirst: jest.fn(async ({ where }) => (where.channel === 'CUSTOMER_SUPPORT' ? state.support : state.legacy)),
            create: jest.fn(async ({ data }) => ({ id: 'bc-new', ...data })),
            update: jest.fn(async () => ({})),
        },
        conversation: { create: jest.fn(async () => ({ id: 'conv-new' })) },
        user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id })) },
        message: { create: jest.fn(async ({ data }) => ({ id: 'm-1', createdAt: AT, ...data })) },
        $queryRawUnsafe: jest.fn(async () => [{ id: 'bp-1' }]),
    };
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
});

const post = (path, body, user) => {
    const a = express();
    a.use(express.json());
    a.set('prisma', prisma);
    a.use('/api/direct-messages', require('../routes/businessDirectMessageRoutes'));
    return request(a).post(`/api/direct-messages/${path}`).set('x-test-user', String(user)).send(body);
};
const ask = (body = {}, user = RIDER) => post('trip-question', { businessId: 'bp-1', tripId: 't-1', text: ' Where do you stop? ', ...body }, user);
const reply = () => post('my-thread', { businessId: 'bp-1', text: 'Thanks' }, RIDER);
const answer = (user = CLERK) => post('send', { businessId: 'bp-1', userId: RIDER, text: 'At Nkawkaw' }, user);
const nothingWritten = () => {
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(prisma.businessConversation.create).not.toHaveBeenCalled();
};

test('a trip on sale opens the support thread with the operator, naming the trip', async () => {
    const res = await ask({ userId: 99 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
        success: true,
        message: { id: 'm-1', text: 'About Accra to Kumasi, 24 Dec, 14:30: Where do you stop?', senderType: 'user', createdAt: AT },
    });
    expect(prisma.businessConversation.create.mock.calls[0][0].data).toEqual({
        businessProfileId: 'bp-1', conversationId: 'conv-new', participantAId: OWNER, participantBId: RIDER,
        createdBy: RIDER, channel: 'CUSTOMER_SUPPORT',
    });
});

test('a second question goes into the same thread', async () => {
    state.support = SUPPORT;
    expect((await ask()).status).toBe(200);
    expect(prisma.businessConversation.create).not.toHaveBeenCalled();
    expect(prisma.message.create.mock.calls[0][0].data).toMatchObject({ conversationId: 'conv-1', senderId: RIDER });
});

test.each([
    ['has left', () => { state.trip.departureAt = new Date(Date.now() - HOUR); }],
    ['was cancelled', () => { state.trip.status = 'CANCELLED'; }],
])('a trip that %s is for the people who booked it', async (_name, arrange) => {
    arrange();
    const refused = await ask();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('TRIP_CLOSED');
    nothingWritten();
    state.booking = { id: 'b-1' };
    expect((await ask()).status).toBe(200);
});

test.each([
    ['a trip of another operator', 404, { businessId: 'bp-2' }, RIDER, () => {}],
    ['a suspended operator', 404, {}, RIDER, () => { state.trip.businessProfile.isSuspended = true; }],
    ['one\'s own coach', 403, {}, OWNER, () => {}],
    ['an older conversation', 409, {}, RIDER, () => { state.legacy = { id: 'old' }; }],
    ['no text', 400, { text: ' ' }, RIDER, () => {}],
    ['a trip id that is not text', 400, { tripId: { not: '' } }, RIDER, () => {}],
    ['a very long text', 400, { text: 'x'.repeat(4001) }, RIDER, () => {}],
])('%s is refused (%i) and nothing is written', async (_name, status, body, user, arrange) => {
    arrange();
    expect((await ask(body, user)).status).toBe(status);
    nothingWritten();
});

test.each([
    ['the passenger blocked the owner', { blockerId: RIDER, blockedId: OWNER }],
    ['the owner blocked the passenger', { blockerId: OWNER, blockedId: RIDER }],
])('when %s neither can write, also in a thread opened before', async (_name, block) => {
    state.blocks = [block];
    state.support = { ...SUPPORT, lastMessagePreview: 'Hello' };
    for (const send of [ask, reply, answer, () => answer(OWNER), () => post('send', { businessId: 'bp-1', userId: RIDER, text: 'x' }, RIDER)]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await send();
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('CANNOT_CONTACT');
    }
    nothingWritten();
});

test('the operator\'s other way to write into the thread refuses too', async () => {
    const a = express();
    a.use(express.json());
    a.set('prisma', prisma);
    a.use((req, _res, next) => { req.user = { id: OWNER }; req.businessProfileId = 'bp-1'; next(); });
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    prisma.businessProfile = { findFirst: async () => ({ id: 'bp-1', userId: OWNER }), findUnique: async () => ({ id: 'bp-1', userId: OWNER }) };
    state.support = SUPPORT;
    prisma.businessConversation.findFirst = jest.fn(async () => SUPPORT);
    const send = () => request(a).post('/api/business-os/messages/conv-1/send').set('x-test-user', String(OWNER)).send({ content: 'Hello' });
    state.blocks = [{ blockerId: RIDER, blockedId: OWNER }];
    const res = await send();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CANNOT_CONTACT');
    nothingWritten();
    state.blocks = [];
    expect((await send()).status).toBeLessThan(300);
    expect(prisma.message.create).toHaveBeenCalledTimes(1);
});

test('a passenger who blocked one member of staff still hears from the others', async () => {
    state.blocks = [{ blockerId: RIDER, blockedId: CLERK }];
    state.support = { ...SUPPORT, lastMessagePreview: 'Hello' };
    expect((await answer()).status).toBe(403);
    expect((await answer(OWNER)).status).toBe(200);
    expect((await ask()).status).toBe(200);
});

test('businesses that run no trips keep their conversations as they were', async () => {
    state.runsTrips = false;
    state.blocks = [{ blockerId: OWNER, blockedId: RIDER }];
    state.support = { ...SUPPORT, lastMessagePreview: 'Hello' };
    expect((await reply()).status).toBe(200);
    expect((await answer()).status).toBe(200);
});
