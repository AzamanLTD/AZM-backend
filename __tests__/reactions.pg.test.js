/**
 * Reacting to a message, on real PostgreSQL: two people in the same second both
 * count, only the eight signs are kept, and a message that is gone takes none.
 */
const { peopleWorld } = require('./helpers/peopleWorld');
const messageActs = require('../services/chat/messageActs');
const dms = require('../controllers/directMessageController');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('reactions (real PostgreSQL)', () => {
    const w = peopleWorld('reactions');
    let ama;
    let kofi;
    let chat;
    beforeAll(w.start);
    afterAll(w.stop);
    beforeEach(async () => {
        await w.clean();
        [ama, kofi] = [await w.user('ama'), await w.user('kofi')];
        chat = await w.db.friendship.create({ data: { requesterId: ama.id, addresseeId: kofi.id, status: 'ACCEPTED' } });
    });
    const message = (more = {}) => w.db.directMessage.create({ data: { friendshipId: chat.id, senderId: ama.id, receiverId: kofi.id, content: 'Hello', ...more } });
    const now = async (msg) => (await w.db.directMessage.findUnique({ where: { id: msg.id } })).reactions || {};
    const overHttp = async (who, msg, emoji) => {
        const out = { status: 200 };
        const res = { status(code) { out.status = code; return res; }, json(body) { out.body = body; return res; } };
        await dms.reactToMessage({ app: { get: (name) => (name === 'prisma' ? w.db : undefined) }, params: { id: msg.id }, body: { emoji }, user: { id: who.id } }, res);
        return out;
    };

    test('two people in the same second both count', async () => {
        const msg = await message();
        const told = [];
        const io = { to: () => ({ emit: (_event, body) => told.push(body.reactions) }) };
        await Promise.all([ama, kofi].map((who) => messageActs.react({ prisma: w.db, io }, who.id, { messageId: msg.id, emoji: '🔥', context: 'friend' })));
        expect((await now(msg))['🔥'].sort()).toEqual([ama.id, kofi.id].sort());
        expect(told.map((r) => r['🔥'].length).sort()).toEqual([1, 2]);
    });

    test('the address does the same as the live connection, and nothing else', async () => {
        const msg = await message();
        expect(await overHttp(kofi, msg, '🔥')).toEqual({ status: 200, body: { success: true, reactions: { '🔥': [kofi.id] } } });
        expect((await overHttp(kofi, msg, '🔥')).body.reactions).toEqual({});
        for (const emoji of ['any text', '__proto__', '', undefined, { a: 1 }]) expect((await overHttp(kofi, msg, emoji)).status).toBe(400);
        expect(await now(msg)).toEqual({});
    });

    test('a message that was deleted takes no reaction', async () => {
        const msg = await message({ deletedAt: new Date() });
        expect((await overHttp(kofi, msg, '🔥')).status).toBe(404);
        expect(await now(msg)).toEqual({});
    });
});
