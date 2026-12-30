'use strict';

const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedFriendship } = require('./helpers/factories');
const { getMedia, getDocsAndLinks } = require('../controllers/chatProfileController');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('shared chat attachments (PostgreSQL)', () => {
    const db = new PrismaClient();
    const app = express();
    const people = [];
    let me; let friend; let other; let chat; let ticket;
    const stamp = new Date('2026-01-15T08:00:00.000Z');
    const address = '/uploads/test/attachment';
    const get = (tab, query = {}, user = me, id = chat.id) => request(app)
        .get('/friends/' + id + '/' + tab).query(query).set('X-Test-User', String(user.id));
    const direct = (type, props = {}) => ({
        friendshipId: chat.id, senderId: friend.id, receiverId: me.id, messageType: type,
        content: 'Attachment', mediaUrl: address, createdAt: stamp, ...props,
    });
    const viaTicket = (type, props = {}) => ({
        ticketId: ticket.id, senderId: me.id, type, content: 'Attachment',
        mediaUrl: address, createdAt: stamp, ...props,
    });
    const makeTicket = (counterpartyId = friend.id) => db.ticket.create({ data: {
        friendshipId: chat.id, creatorId: me.id, counterpartyId, name: 'Test order',
        type: 'BUY', targetAmount: '10.00', targetCurrency: 'GHS', status: 'CLOSED',
    } });

    const previousKey = process.env.ENCRYPTION_KEY;
    beforeAll(() => {
        process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
        // The consent guard only permits new encrypted TEXT messages.
        // Simulate a historical attachment envelope on read. PostgreSQL
        // still performs the real scope, projection, ordering and paging.
        app.set('prisma', db.$extends({ query: { directMessage: {
            async findMany({ args, query }) {
                const rows = await query(args);
                return rows.map(row => row.metadata?.legacyEnvelope
                    ? { ...row, metadata: { e2ee: row.metadata.legacyEnvelope } }
                    : row);
            },
        } } }));
        app.use((req, _res, next) => { req.user = { id: Number(req.headers['x-test-user']) }; next(); });
        app.get('/friends/:friendshipId/media', getMedia);
        app.get('/friends/:friendshipId/docs-links', getDocsAndLinks);
    });
    beforeEach(async () => {
        [me, friend, other] = await Promise.all([1, 2, 3].map(() => seedUser(db, { availableBalance: 0 })));
        people.push(me.id, friend.id, other.id);
        chat = await seedFriendship(db, me.id, friend.id);
        ticket = await makeTicket();
    });
    afterAll(async () => {
        try {
            await db.user.deleteMany({ where: { id: { in: people } } });
        } finally {
            if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
            else process.env.ENCRYPTION_KEY = previousKey;
            await db.$disconnect();
        }
    });

    test.each([['media', 'IMAGE'], ['docs-links', 'DOCUMENT']])('%s respects message lifetime and both participant pairs', async (tab, type) => {
        const expiresAt = new Date(Date.now() + 60000);
        const wrong = await makeTicket(other.id);
        const dm = await db.directMessage.create({ data: direct(type, {
            expiresAt, metadata: { hidden: 'private' }, editedContent: 'private', replyToText: 'private',
        }) });
        const order = await db.ticketMessage.create({ data: viaTicket(type) });
        const envelope = { secret: 'private' };
        const bad = [
            { deletedAt: new Date() },
            { mediaUrl: 'https://tracker.invalid/picture' }, { senderId: other.id },
        ];
        await db.directMessage.createMany({ data: [
            direct(type, { metadata: { legacyEnvelope: envelope } }),
            ...bad.map(row => direct(type, row)), direct(type, { receiverId: other.id }),
            direct(type, { expiresAt: new Date(0) }),
        ] });
        await db.ticketMessage.createMany({ data: [
            viaTicket(type, { metadata: { e2ee: envelope } }),
            ...bad.map(row => viaTicket(type, row)), viaTicket(type, { ticketId: wrong.id }),
        ] });
        for (const viewer of [me, friend]) {
            const res = await get(tab, {}, viewer).expect(200).expect('Cache-Control', 'no-store');
            expect(res.body).toMatchObject({
                success: true, count: 2, hasMore: false, nextCursor: null,
                items: [
                    { id: dm.id, source: 'DIRECT', expiresAt: expiresAt.toISOString(), mediaUrl: address },
                    { id: order.id, source: 'TICKET', expiresAt: null, ticketId: ticket.id, mediaUrl: address },
                ],
            });
            expect(res.text).not.toContain('private');
        }
        await get(tab, {}, other).expect(403);
        // A contact block preserves shared history, unlike a revoked friendship.
        await db.userBlock.create({ data: { blockerId: me.id, blockedId: friend.id } });
        expect((await get(tab, {}, friend).expect(200)).body.count).toBe(2);
        for (const status of ['BLOCKED', 'REJECTED', 'PENDING']) {
            await db.friendship.update({ where: { id: chat.id }, data: { status } });
            await get(tab).expect(403).expect('Cache-Control', 'no-store');
        }
    });

    test('links use current words and only the public labels of the matching card', async () => {
        const url = 'https://azaman.tech/now';
        const stale = 'https://example.invalid/private';
        const preview = { url, title: 'Store', siteName: 'Azaman', image: stale, phone: 'private' };
        await db.directMessage.createMany({ data: [
            direct('LINK', { content: 'See ' + url, linkPreview: preview }),
            direct('LINK', { content: 'No more link', editedAt: new Date(), mediaUrl: stale, linkPreview: preview }),
            direct('LINK', { content: 'https://private@example.invalid', mediaUrl: null }),
            direct('LINK', { content: 'https://example.invalid/' + 'é'.repeat(400), mediaUrl: null }),
            direct('LINK', { content: 'javascript:alert(1)', mediaUrl: null }),
        ] });
        await db.ticketMessage.createMany({ data: [
            viaTicket('LINK', { content: '', mediaUrl: url + '/offer', linkPreview: preview }),
            viaTicket('LINK', { content: url + '/changed', editedAt: new Date(), mediaUrl: stale, linkPreview: preview }),
            viaTicket('LINK', { content: stale, deletedAt: new Date() }),
        ] });
        const res = await get('docs-links').expect(200);
        expect(res.body.items).toHaveLength(3);
        expect(res.body.items).toEqual(expect.arrayContaining([
            expect.objectContaining({ content: url, linkPreview: { url, title: 'Store', siteName: 'Azaman' } }),
            expect.objectContaining({ content: url + '/offer', linkPreview: null }),
            expect.objectContaining({ content: url + '/changed', linkPreview: null }),
        ]));
        expect(res.text).not.toContain('private');
    });

    test.each([['media', 'VIDEO'], ['docs-links', 'DOCUMENT']])('%s keysets span both tables, gaps and removed cursor rows', async (tab, type) => {
        const id = randomUUID();
        const ids = ['c', 'b', 'a'].map(letter => id + letter);
        const query = { limit: 1, ...(tab === 'media' && { type }) };
        const newer = new Date(stamp.getTime() + 200);
        await db.directMessage.createMany({ data: [
            ...ids.map(key => direct(type, { id: key })),
            ...Array.from({ length: 28 }, () => direct(type, { mediaUrl: null, createdAt: newer })),
            direct('IMAGE', { createdAt: newer }),
        ] });
        await db.ticketMessage.createMany({ data: [
            ...ids.map(key => viaTicket(type, { id: key })),
            viaTicket(type, { id: id + 'late', createdAt: newer }),
            viaTicket(type, { id: id + 'early', createdAt: new Date(stamp.getTime() - 200) }),
        ] });
        const seen = [];
        for (let page = 0; page < 8; page++) {
            const { body } = await get(tab, query).expect(200);
            expect(body.count).toBe(1);
            const item = body.items[0];
            seen.push([item.source, item.id]);
            if (page === 1) {
                await db.directMessage.delete({ where: { id: item.id } });
                await db.directMessage.create({ data: direct(type, { createdAt: new Date() }) });
            }
            expect(body.hasMore).toBe(page < 7);
            if (page === 7) expect(body.nextCursor).toBeNull();
            else expect(body.nextCursor).toMatch(/^[\w-]+$/);
            query.cursor = body.nextCursor;
        }
        expect(seen).toEqual([
            ['TICKET', id + 'late'], ...ids.map(key => ['DIRECT', key]),
            ...ids.map(key => ['TICKET', key]), ['TICKET', id + 'early'],
        ]);
    });

    test('fully filtered pages stay bounded and advance without disclosing a hidden message id', async () => {
        const prefix = randomUUID();
        await db.directMessage.createMany({ data: [
            ...Array.from({ length: 64 }, (_, n) => direct('DOCUMENT', {
                id: prefix + n, metadata: { legacyEnvelope: true }, createdAt: stamp,
            })),
            direct('DOCUMENT', { content: 'Directions', createdAt: new Date(stamp.getTime() - 1) }),
        ] });
        const query = { limit: 1 };
        for (let i = 0; i < 2; i++) {
            const { body } = await get('docs-links', query).expect(200);
            expect(body).toMatchObject({ items: [], count: 0, hasMore: true });
            expect(body.nextCursor).toMatch(/^[\w-]{1,1024}$/);
            expect(body.nextCursor).not.toBe(query.cursor);
            expect(Buffer.from(body.nextCursor, 'base64url').toString('utf8')).not.toContain(prefix);
            query.cursor = body.nextCursor;
        }
        const { body } = await get('docs-links', query).expect(200);
        expect(body).toMatchObject({ items: [{ content: 'Directions' }], hasMore: false, nextCursor: null });
    });

    test('a continuation cannot change chats, tabs, or the media type filter', async () => {
        const elsewhere = await seedFriendship(db, me.id, other.id);
        await db.directMessage.createMany({ data: [direct('IMAGE'), direct('IMAGE')] });
        const { body } = await get('media', { type: 'IMAGE', limit: 1 }).expect(200);
        for (const response of [
            get('media', { type: 'IMAGE', cursor: body.nextCursor }, me, elsewhere.id),
            get('docs-links', { cursor: body.nextCursor }),
            get('media', { type: 'VIDEO', cursor: body.nextCursor }),
            get('media', { type: 'IMAGE', cursor: body.nextCursor.slice(0, -5) }),
            get('media', { cursor: 'broken' }),
            get('media', { cursor: 'x'.repeat(1025) }),
        ]) {
            expect((await response.expect(400)).body.code).toBe('INVALID_CURSOR');
        }
    });
});
