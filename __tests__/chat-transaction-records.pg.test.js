'use strict';

const { PrismaClient } = require('@prisma/client');
const { seedUser } = require('./helpers/factories');
const direct = require('../controllers/directMessageController');
const group = require('../controllers/groupChatController');
const acts = require('../services/chat/messageActs');
const Worker = require('../workers/disappearingMessageWorker');
const records = require('../services/chat/transactionRecords');

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite('Shared transaction records', () => {
    const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
    let a, b, other, friendshipId, groupId, dm, gm;
    const io = { to: jest.fn() };

    async function call(handler, user, params, query = { view: 'transactions' }) {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ app: { get: () => db }, user, params, query }, res);
        return { status: res.status.mock.calls[0]?.[0] ?? 200, data: res.json.mock.calls[0]?.[0] };
    }

    beforeAll(async () => {
        [a,b,other] = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
        friendshipId = (await db.friendship.create({ data: {
            requesterId: a.id, addresseeId: b.id, status: 'ACCEPTED',
        } })).id;
        groupId = (await db.groupChat.create({ data: { name: 'Records', createdById: a.id } })).id;
        await db.groupMember.createMany({ data: [
            { groupId, userId: a.id, role: 'ADMIN' }, { groupId, userId: b.id },
        ] });
        const common = { friendshipId, senderId: a.id, receiverId: b.id, content: 'Test' };
        await db.directMessage.create({ data: common });
        dm = await db.directMessage.create({ data: { ...common, messageType: 'TRANSFER_REQUEST' } });
        await db.groupMessage.create({ data: { groupId, senderId: b.id, type: 'TEXT', content: 'Hello' } });
        gm = await db.groupMessage.create({ data: { groupId, senderId: b.id, type: 'SUSU_EVENT' } });
    });
    afterAll(async () => { await db.$disconnect(); });

    test('a member can find records without loading ordinary messages or changing the normal feed', async () => {
        const out = await call(direct.getMessages, b, { friendshipId });
        expect(out.status).toBe(200);
        expect(out.data).toMatchObject({ view: 'transactions', total: 1, hasMore: false, messages: [{ id: dm.id }] });
        const all = await call(direct.getMessages, b, { friendshipId }, {});
        expect(all.data.messages).toHaveLength(2);
        expect(all.data.view).toBeUndefined();
        const shared = await call(group.getGroupMessagesPaginated, a, { groupId });
        expect(shared.data).toMatchObject({ view: 'transactions', messages: [{ id: gm.id }] });
    });

    test('outsiders cannot read direct or group records', async () => {
        expect((await call(direct.getMessages, other, { friendshipId })).status).toBe(403);
        expect((await call(group.getGroupMessagesPaginated, other, { groupId })).status).toBe(403);
    });

    test('a former member loses access to both the feed and the financial history', async () => {
        const member = await db.groupMember.create({ data: { groupId, userId: other.id } });
        const before = await call(group.getGroupMessagesPaginated, other, { groupId });
        expect(before.data).toMatchObject({ view: 'transactions', messages: [{ id: gm.id }] });
        await db.groupMember.update({ where: { id: member.id }, data: { removedAt: new Date() } });
        for (const query of [{}, { view: 'transactions' }]) {
            const denied = await call(group.getGroupMessagesPaginated, other, { groupId }, query);
            expect(denied.status).toBe(403);
            expect(denied.data).not.toHaveProperty('messages');
        }
    });

    test('neither a sender nor a group admin can erase a financial record', async () => {
        expect((await call(direct.deleteMessage, a, { id: dm.id })).status).toBe(409);
        for (const [context, msg] of [['friend', dm], ['group', gm]]) {
            expect(await acts.remove({ prisma: db, io }, a.id, { context, messageId: msg.id }))
                .toMatchObject({ ok: false, reason: 'transaction_record' });
        }
        expect(io.to).not.toHaveBeenCalled();
        expect((await db.directMessage.findUnique({ where: { id: dm.id } })).deletedAt).toBeNull();
        expect((await db.groupMessage.findUnique({ where: { id: gm.id } })).deletedAt).toBeNull();
    });

    test('expiry removes ordinary rows while retaining financial records even with a stale timer', async () => {
        const timer = { expiresAt: new Date(Date.now() + 86400000), disappearAfterSeconds: 86400 };
        await db.directMessage.updateMany({ where: { friendshipId }, data: timer });
        await db.groupMessage.updateMany({ where: { groupId }, data: timer });
        const personalFeed = await call(direct.getMessages, b, { friendshipId }, {});
        const groupFeed = await call(group.getGroupMessagesPaginated, a, { groupId }, {});
        expect(personalFeed.data.messages).toContainEqual(expect.objectContaining({ messageType: 'TEXT', ...timer }));
        expect(groupFeed.data.messages).toContainEqual(expect.objectContaining({ type: 'TEXT', ...timer }));

        const data = { ...timer, expiresAt: new Date(Date.now() - 60000) };
        await db.directMessage.updateMany({ where: { friendshipId }, data });
        await db.groupMessage.updateMany({ where: { groupId }, data });
        // Exercise the worker's actual expiration predicates only on our fixtures.
        await new Worker({
            message: { findMany: async () => [] },
            directMessage: { deleteMany: ({ where }) => db.directMessage.deleteMany({ where: { ...where, friendshipId } }) },
            groupMessage: { deleteMany: ({ where }) => db.groupMessage.deleteMany({ where: { ...where, groupId } }) },
        })._tick();
        expect(await db.directMessage.findMany({ where: { friendshipId } })).toMatchObject([{ id: dm.id, ...data }]);
        expect(await db.groupMessage.findMany({ where: { groupId } })).toMatchObject([{ id: gm.id, ...data }]);

        for (const query of [{}, { view: 'transactions' }]) {
            const personal = await call(direct.getMessages, b, { friendshipId }, query);
            const shared = await call(group.getGroupMessagesPaginated, a, { groupId }, query);
            const durable = { expiresAt: null, disappearAfterSeconds: null };
            expect(personal.data).toMatchObject({
                ...query, success: true, total: 1, hasMore: false,
                messages: [{ id: dm.id, messageType: 'TRANSFER_REQUEST', ...durable }],
            });
            expect(shared.data).toMatchObject({
                ...query, success: true, nextCursor: null,
                messages: [{ id: gm.id, type: 'SUSU_EVENT', ...durable }],
            });
        }
    });

    test('a label in ordinary text cannot pin a message', () => {
        expect(records.isRecord({ type: 'TEXT', content: 'TRANSFER_SENT' })).toBe(false);
        for (const type of records.group) expect(records.isRecord({ type })).toBe(true);
    });
});
