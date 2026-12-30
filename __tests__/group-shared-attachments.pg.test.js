'use strict';

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        if (!req.get('X-Test-User')) return res.sendStatus(401);
        req.user = { id: Number(req.get('X-Test-User')) };
        next();
    },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (_req, res) => res.sendStatus(403) }));

const express = require('express');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser } = require('./helpers/factories');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('group vault (PostgreSQL)', () => {
    const db = new PrismaClient();
    const app = express();
    const previousKey = process.env.ENCRYPTION_KEY;
    const stamp = new Date('2025-01-01T12:00:00.000Z');
    let owner; let reader; let outsider; let group; let elsewhere;
    const makeGroup = () => db.groupChat.create({ data: {
        name: 'Shared files', createdById: owner.id,
        members: { create: [{ userId: reader.id }, { userId: owner.id, role: 'ADMIN' }] },
    } });
    const path = (tab, chat = group) => '/api/group-chats/' + chat.id + '/' + tab;
    const get = (tab, query = {}, person = reader, chat = group) => request(app).get(path(tab, chat))
        .query(query).set('X-Test-User', String(person.id));
    const message = (type, props = {}) => ({
        type, senderId: owner.id, groupId: group.id, createdAt: stamp, mediaUrl: '/uploads/shared/item',
        content: 'Message', ...props,
    });
    const updateReader = data => db.groupMember.update({
        where: { groupId_userId: { groupId: group.id, userId: reader.id } }, data,
    });
    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
        [owner, reader, outsider] = await Promise.all([1, 2, 3].map(() => seedUser(db, { availableBalance: 0 })));
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
    });
    beforeEach(async () => {
        app.set('prisma', db);
        [group, elsewhere] = await Promise.all([makeGroup(), makeGroup()]);
    });
    afterAll(async () => {
        try {
            if (owner) {
                await db.groupChat.deleteMany({ where: { createdById: owner.id } });
                await db.user.deleteMany({ where: { id: { in: [owner.id, reader.id, outsider.id] } } });
            }
        } finally {
            if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
            else process.env.ENCRYPTION_KEY = previousKey;
            await db.$disconnect();
        }
    });

    test.each([['media', 'VIDEO'], ['docs-links', 'DOCUMENT']])('%s requires a current member on every page', async (tab, type) => {
        const expiresAt = new Date(Date.now() + 60000);
        const first = await db.groupMessage.create({ data: message(type, {
            createdAt: new Date(stamp.getTime() + 1000), expiresAt, editedContent: 'private', replyToText: 'private',
        }) });
        const second = await db.groupMessage.create({ data: message(type) });
        await db.groupMessage.createMany({ data: [
            message(type, { groupId: elsewhere.id }),
            message(type, { deletedAt: new Date() }),
            message(type, { expiresAt: new Date(0) }),
            message(type, { metadata: { e2ee: true } }),
            message(type, { senderId: null }),
            message(type, { mediaUrl: 'https://tracker.invalid/private' }),
            message('SUSU_EVENT'), message('IMAGE'),
        ] });
        const query = { limit: 1, ...(tab === 'media' && { type }) };
        await request(app).get(path(tab)).expect(401);
        await get(tab, query, outsider).expect(403);
        const res = await get(tab, query).expect('Cache-Control', 'no-store').expect(200);
        expect(res.body).toMatchObject({
            success: true, count: 1, hasMore: true,
            items: [{ groupId: group.id, source: 'GROUP', senderId: owner.id, type, id: first.id, expiresAt: expiresAt.toISOString() }],
        });
        expect(res.text).not.toContain('private');
        expect(res.body.items[0]).not.toHaveProperty('ticketId');
        expect(res.body.items[0]).not.toHaveProperty('friendshipId');
        const next = { ...query, cursor: res.body.nextCursor };
        await get(tab, next, owner).expect(400);
        await get(tab, next, reader, elsewhere).expect(400);
        await db.groupMessage.delete({ where: { id: first.id } });
        expect((await get(tab, next).expect(200)).body).toMatchObject({
            items: [{ id: second.id, expiresAt: null }], count: 1, hasMore: false, nextCursor: null,
        });
        const before = await updateReader({ removedAt: new Date() });
        await get(tab, next).expect('Cache-Control', 'no-store').expect(403);
        await get(tab, query).expect(403);
        await updateReader({ removedAt: null, joinedAt: new Date(before.joinedAt.getTime() + 1) });
        expect((await get(tab, next).expect(400)).body.code).toBe('INVALID_CURSOR');
        expect((await get(tab, query).expect(200)).body.items[0].id).toBe(second.id);
    });

    test('a member removed during the first read cannot take a file from the following query', async () => {
        await db.groupMessage.create({ data: message('IMAGE') });
        app.set('prisma', db.$extends({ query: { groupMember: {
            async findUnique({ args, query }) {
                const previous = await query(args);
                await updateReader({ removedAt: new Date() });
                return previous;
            },
        } } }));
        expect((await get('media').expect(200)).body.items).toEqual([]);
        await get('media').expect(403);
    });

    test('current links survive a sender departure, without old cards or removed words', async () => {
        const link = 'https://example.invalid/current';
        await db.groupMessage.create({ data: message('LINK', {
            content: link, editedAt: new Date(), editedContent: 'private',
            linkPreview: { url: 'https://example.invalid/previous', title: 'private' },
        }) });
        await db.groupMember.updateMany({ where: { groupId: group.id, userId: owner.id }, data: { removedAt: new Date() } });
        await get('docs-links', {}, owner).expect(403);
        const res = await get('docs-links').expect(200);
        expect(res.body).toMatchObject({ count: 1, items: [{ type: 'LINK', content: link, linkPreview: null }] });
        expect(res.text).not.toContain('private');
    });
});
