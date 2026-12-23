// GET /friends/chat/:friendshipId/messages names the other friend, so the
// thread header shows their photo. The app read result.friend, which the
// route never sent, so every friend chat header fell back to initials.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { getMessages } = require('../controllers/directMessageController');

const AMA = 1;
const KOJO = 2;

function db({ userFails = false } = {}) {
    return {
        friendship: { findUnique: jest.fn(async () => ({ requesterId: AMA, addresseeId: KOJO, status: 'ACCEPTED' })) },
        directMessage: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
        messageStar: { findMany: jest.fn(async () => []) },
        user: {
            findUnique: jest.fn(async ({ where }) => {
                if (userFails) throw new Error('down');
                return { id: where.id, username: 'kojo', displayName: 'Kojo', profilePictureUrl: 'https://res.cloudinary.com/x/kojo.jpg', azamanId: 'AZM-123456789' };
            }),
        },
    };
}

async function call(prisma, userId) {
    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await getMessages({ app: { get: (k) => ({ prisma }[k]) }, params: { friendshipId: 'f1' }, query: {}, user: { id: userId } }, res);
    return res;
}

test('the response names the other friend with their photo', async () => {
    const prisma = db();
    const res = await call(prisma, AMA);
    expect(res.code).toBe(200);
    expect(res.body.friend).toEqual(expect.objectContaining({ id: KOJO, profilePictureUrl: 'https://res.cloudinary.com/x/kojo.jpg' }));
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: KOJO } }));
});

test('a failed profile read still opens the thread, with no friend', async () => {
    const res = await call(db({ userFails: true }), KOJO);
    expect(res.code).toBe(200);
    expect(res.body.friend).toBeNull();
    expect(res.body.messages).toEqual([]);
});
