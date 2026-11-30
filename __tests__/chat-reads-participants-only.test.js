// =============================================================================
// Chat reads answer only the people in the chat.
//
// GET /api/chat/:tradeId returned a trade's whole chat (payment details,
// payment-proof screenshots) to any signed-in user; trade ids are sequential.
// Now only the trade's buyer, its vendor or an admin is answered; anyone else
// gets 404 "Trade not found." and no message is read.
//
// The same sweep over the other message reads found:
//   - POST /api/messages/search searched a group given as conversationId
//     without checking membership, so anyone who knew a group id could read
//     its messages; and removed members (removedAt set) still searched their
//     old groups;
//   - GET /api/messages/starred and POST /api/messages/forward treated removed
//     members as members;
//   - POST /api/friends/chat/messages/:id/react let anyone react to any
//     direct message and returned its reactions.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const chat = require('../controllers/chatController');
const actions = require('../controllers/messageActionController');
const dms = require('../controllers/directMessageController');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const BUYER = 11;
const VENDOR = 12;
const STRANGER = 99;

const respond = () => {
    const out = { status: 200, body: null };
    out.res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    return out;
};

describe('GET /api/chat/:tradeId', () => {
    // storedRole: User.role in the database; assigned: the specialized admin
    // role in AdminRoleAssignment (null = legacy full admin).
    const prisma = ({ storedRole = 'USER', assigned = null } = {}) => schemaCheckedPrisma({
        trade: { findUnique: async () => ({ userId: BUYER, vendorId: VENDOR }) },
        conversation: { findUnique: async () => ({ id: 'conv-7' }) },
        message: { findMany: async () => [{ id: 'm1', content: 'Paid to 0244 111 222', messageType: 'IMAGE' }] },
        user: { findUnique: async () => ({ role: storedRole, isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') }) },
        adminRoleAssignment: { findUnique: async ({ where }) => (assigned ? { userId: where.userId, role: assigned, assignedAt: new Date('2026-02-01') } : null) },
    });

    test('a user who is not on the trade gets 404 and no message is read', async () => {
        const db = prisma();
        const out = respond();
        await chat.getChatHistory({ app: { get: () => db }, params: { tradeId: '7' }, query: {}, user: { id: STRANGER, role: 'USER' } }, out.res);
        expect(out.status).toBe(404);
        expect(db.calls.some((c) => c.model === 'message')).toBe(false);
        expect(JSON.stringify(out.body)).not.toContain('0244');
    });

    test.each([['buyer', BUYER, 'USER'], ['vendor', VENDOR, 'VENDOR']])('the %s reads the chat', async (_w, id, role) => {
        const db = prisma();
        const out = respond();
        await chat.getChatHistory({ app: { get: () => db }, params: { tradeId: '7' }, query: {}, user: { id, role } }, out.res);
        expect(out.status).toBe(200);
        expect(out.body.messages).toHaveLength(1);
    });

    // Every specialized admin's token says ADMIN, so the admin exception is
    // decided from the role resolved from the database: it must hold
    // messages.view or disputes.view.
    test.each([['SUPPORT_ADMIN'], ['READ_ONLY_ADMIN'], ['SUPER_ADMIN'], [null]])('an admin whose role is %s (null = legacy full admin) reads the chat', async (assigned) => {
        const db = prisma({ storedRole: 'ADMIN', assigned });
        const out = respond();
        await chat.getChatHistory({ app: { get: () => db }, params: { tradeId: '7' }, query: {}, user: { id: 1, role: 'ADMIN' } }, out.res);
        expect(out.status).toBe(200);
        expect(out.body.messages).toHaveLength(1);
    });

    test.each([['FINANCE_ADMIN'], ['COMPLIANCE_ADMIN']])('a %s (token says ADMIN) gets 404 and no message is read', async (assigned) => {
        const db = prisma({ storedRole: 'ADMIN', assigned });
        const out = respond();
        await chat.getChatHistory({ app: { get: () => db }, params: { tradeId: '7' }, query: {}, user: { id: 1, role: 'ADMIN' } }, out.res);
        expect(out.status).toBe(404);
        expect(db.calls.some((c) => c.model === 'message')).toBe(false);
    });

    test('a token claiming ADMIN or SUPER_ADMIN for an account that is not an admin gets 404', async () => {
        for (const role of ['ADMIN', 'SUPER_ADMIN']) {
            const db = prisma({ storedRole: 'USER' });
            const out = respond();
            await chat.getChatHistory({ app: { get: () => db }, params: { tradeId: '7' }, query: {}, user: { id: STRANGER, role } }, out.res);
            expect(out.status).toBe(404);
            expect(db.calls.some((c) => c.model === 'message')).toBe(false);
        }
    });
});

describe('POST /api/messages/search in a group', () => {
    const db = (memberOf) => schemaCheckedPrisma({
        groupMember: { findMany: async ({ where }) => (where.removedAt === null ? memberOf.map((groupId) => ({ groupId })) : [...memberOf, 'g-old'].map((groupId) => ({ groupId }))) },
        groupMessage: { findMany: async ({ where }) => (where.groupId.in.length ? [{ id: 'gm1', groupId: where.groupId.in[0], content: 'secret plan', createdAt: new Date(), sender: { username: 'x' } }] : []) },
        user: { findUnique: async () => null },
    });

    test('a group the caller is not in is not searched, even when named', async () => {
        const prisma = db([]);
        const out = respond();
        await actions.searchMessages({ app: { get: () => prisma }, body: { query: 'e', context: 'group', conversationId: 'g-secret' }, user: { id: STRANGER } }, out.res);
        expect(JSON.stringify(out.body)).not.toContain('secret plan');
        const searched = prisma.calls.filter((c) => c.model === 'groupMessage');
        expect(searched.every((c) => c.args.where.groupId.in.length === 0)).toBe(true);
    });

    test('membership is read without removed members', async () => {
        const prisma = db(['g1']);
        const out = respond();
        await actions.searchMessages({ app: { get: () => prisma }, body: { query: 'e', context: 'group' }, user: { id: BUYER } }, out.res);
        const membership = prisma.calls.find((c) => c.model === 'groupMember').args.where;
        expect(membership).toEqual({ userId: BUYER, removedAt: null });
    });
});

describe('POST /api/friends/chat/messages/:id/react', () => {
    test('someone outside the chat cannot react and is not shown the reactions', async () => {
        const prisma = schemaCheckedPrisma({ directMessage: { findUnique: async () => ({ id: 'dm1', senderId: BUYER, receiverId: VENDOR, reactions: { '👍': [BUYER] } }) } });
        const out = respond();
        await dms.reactToMessage({ app: { get: () => prisma }, params: { id: 'dm1' }, body: { emoji: '👍' }, user: { id: STRANGER } }, out.res);
        expect(out.status).toBe(404);
        expect(prisma.calls.some((c) => c.method === 'update')).toBe(false);
    });
});
