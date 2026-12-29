'use strict';

const { randomUUID, randomInt } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { sessionHandle } = require('../services/sessionHandle');
const { rotateRefreshToken } = require('../services/authTokenService');
const { recordDirectDelivery } = require('../services/chat/directDelivery');
const { getMessages } = require('../controllers/directMessageController');

const url = process.env.TEST_DATABASE_URL;
(url ? describe : describe.skip)('direct device receipts on PostgreSQL', () => {
    let db;
    const users = [];

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
    });

    afterAll(async () => {
        await db.user.deleteMany({ where: { id: { in: users } } });
        await db.$disconnect();
    });

    async function member() {
        const name = 'receipt' + randomUUID().replaceAll('-', '').slice(0, 10);
        const user = await db.user.create({ data: {
            username: name, email: name + '@example.test', password: 'x',
            azamanId: 'AZM-' + randomInt(100000000, 999999999),
        } });
        users.push(user.id);
        return user.id;
    }

    async function phone(userId) {
        const token = await db.refreshToken.create({ data: {
            id: randomUUID(), userId, expiresAt: new Date(Date.now() + 3600000),
        } });
        const session = sessionHandle(token.id);
        return { token, socket: { user: { id: userId }, data: { sid: session } } };
    }

    test('overlapping batches on two phones produce one sender tick per message and survive a lost event', async () => {
        const senderId = await member();
        const receiverId = await member();
        const { id: friendshipId } = await db.friendship.create({ data: {
            requesterId: senderId, addresseeId: receiverId, status: 'ACCEPTED',
        } });
        const a = await phone(receiverId);
        const b = await phone(receiverId);
        const own = await phone(senderId);
        const message = (content) => db.directMessage.create({ data: {
            friendshipId, senderId, receiverId, content, linkPreview: null,
        } });
        const ids = [(await message('First')).id, (await message('Second')).id];
        const emitted = [];
        const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
        const save = ({ socket }, messageIds) => recordDirectDelivery(db, io, socket, { friendshipId, messageIds });
        await Promise.all([save(a, ids), save(b, [...ids].reverse()), save(a, ids), save(own, ids)]);

        const receipts = () => db.directDeviceDelivery.findMany({ where: { messageId: { in: ids } } });
        const rows = await receipts();
        expect(rows).toHaveLength(4);
        expect(emitted).toHaveLength(2);
        for (const id of ids) {
            expect(rows.filter((r) => r.messageId === id).map((r) => r.deviceId).sort())
                .toEqual([a.socket.data.sid, b.socket.data.sid].sort());
            expect(emitted).toContainEqual({ room: 'user_' + senderId, event: 'message_delivered',
                data: { id, friendshipId, context: 'friend', status: 'delivered' } });
        }
        const history = async () => {
            const req = { app: { get: () => db }, user: { id: senderId }, params: { friendshipId }, query: {} };
            const res = { status(code) { expect(code).toBe(200); return this; }, json: (body) => body.messages };
            return getMessages(req, res);
        };
        const seen = await history();
        expect(seen.map((m) => m.status)).toEqual(['delivered', 'delivered']);
        expect(JSON.stringify(seen)).not.toMatch(/deliveries|deviceId|receivedAt/);
        await db.privacyChoice.create({ data: { userId: receiverId, readMarks: false } });
        expect((await history()).map((m) => m.status)).toEqual(['sent', 'sent']);
        const firstRefresh = await rotateRefreshToken(db, a.token.id);
        const secondRefresh = await rotateRefreshToken(db, firstRefresh.refreshToken);
        const renewed = { socket: { user: a.socket.user, data: { sid: sessionHandle(secondRefresh.refreshToken) } } };
        const third = await message('Third');
        await save(a, [third.id]);
        expect(await db.directDeviceDelivery.count({ where: { messageId: third.id } })).toBe(0);
        await save(renewed, [...ids, third.id]);
        expect(await receipts()).toHaveLength(4);
        expect(await db.directDeviceDelivery.findMany({ where: { messageId: third.id } }))
            .toMatchObject([{ userId: receiverId, deviceId: a.socket.data.sid }]);
        expect(emitted).toHaveLength(2);
        expect(await db.directMessage.count({ where: { friendshipId, isRead: false } })).toBe(3);
    });
});
