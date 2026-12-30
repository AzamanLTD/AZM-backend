/**
 * Blocking and reporting on real PostgreSQL, through the real routers (only
 * sign-in is stood in for, and the push sender is recorded instead of sent).
 *
 * WHAT THIS PROVES
 *   • POST and DELETE /api/blocks may be repeated, also at the same moment,
 *     and leave one row or none;
 *   • with a block either way, a direct message, a friend request and a
 *     request for money are refused both ways with the same words, and nothing
 *     is written; people search finds neither; the friendship and the messages
 *     stay, and unblocking restores all of it;
 *   • two reports of one message at the same moment leave one row, answered
 *     201 and 200; a reporter who cannot see the message gets 404;
 *   • a staff decision and its audit row are written together, and reopening a
 *     report that has a newer unfinished one is refused;
 *   • deleting a person removes their blocks and keeps the reports without them.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__UB_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__UB_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[user-blocks-and-reports] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('blocking and reporting (real PostgreSQL)', () => {
    const { listReports, reviewReport } = require('../services/contentReportService');
    const USER = 'blockrep-user';
    const REFUSED = { success: false, code: 'CANNOT_CONTACT', message: 'You cannot send this to them.' };
    let db;
    let app;
    let seq = 0;

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/friends', require('../routes/friendRoutes'));
        app.post('/api/payment-requests', require('../middleware/authMiddleware').protect, require('../controllers/paymentRequestController').create);
        app.use('/api/blocks', require('../routes/blockRoutes'));
        app.use('/api/reports', require('../routes/contentReportRoutes'));
    });

    async function cleanup() {
        global.__UB_USER__ = null;
        const ids = (await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } })).map((u) => u.id);
        if (ids.length) {
            const mine = { in: ids };
            await db.contentReport.deleteMany({ where: { targetId: { in: (await db.directMessage.findMany({ where: { senderId: mine }, select: { id: true } })).map((m) => m.id) } } });
            await db.contentReport.deleteMany({ where: { OR: [{ reporterId: mine }, { targetUserId: mine }] } });
            await db.auditLog.deleteMany({ where: { actorId: mine, actorName: { startsWith: USER } } });
            await db.notification.deleteMany({ where: { userId: mine } });
            await db.directMessage.deleteMany({ where: { OR: [{ senderId: mine }, { receiverId: mine }] } });
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: mine }, { addresseeId: mine }] } });
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`, email: `blockrep-${tag}${stamp}@t.test`, password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }
    // The user is read when the request is handled, so each call signs in and waits.
    const as = async (user, method, path, body) => {
        global.__UB_USER__ = { id: user.id, username: user.username };
        return request(app)[method](path).send(body);
    };

    async function friends() {
        const ama = await seedUser('ama');
        const kojo = await seedUser('kojo');
        const friendship = await db.friendship.create({ data: { requesterId: ama.id, addresseeId: kojo.id, status: 'ACCEPTED' } });
        const message = await db.directMessage.create({
            data: { friendshipId: friendship.id, senderId: kojo.id, receiverId: ama.id, content: 'send me your PIN', messageType: 'TEXT' },
        });
        return { ama, kojo, friendship, message };
    }

    test('blocking and unblocking may be repeated, also at the same moment', async () => {
        const { ama, kojo } = await friends();
        global.__UB_USER__ = { id: ama.id, username: ama.username };
        const blocks = await Promise.all([1, 2, 3].map(() => request(app).post('/api/blocks').send({ userId: kojo.id })));
        expect(blocks.map((r) => [r.status, r.body])).toEqual(Array(3).fill([200, { success: true, blocked: true }]));
        expect(await db.userBlock.count({ where: { blockerId: ama.id, blockedId: kojo.id } })).toBe(1);

        const { body } = await as(ama, 'get', '/api/blocks');
        expect(body.blocks).toEqual([{ user: { id: kojo.id, username: kojo.username, displayName: null, profilePictureUrl: null, teamBadge: null }, blockedAt: expect.any(String) }]);
        expect((await as(kojo, 'get', '/api/blocks')).body.blocks).toEqual([]);

        for (let i = 0; i < 2; i += 1) {
            const res = await as(ama, 'delete', `/api/blocks/${kojo.id}`);
            expect([res.status, res.body]).toEqual([200, { success: true, blocked: false }]);
        }
        expect(await db.userBlock.count({ where: { blockerId: ama.id } })).toBe(0);
        expect((await as(ama, 'post', '/api/blocks', { userId: ama.id })).status).toBe(400);
    });

    test('contact is refused both ways, nothing between them is lost, and unblocking restores it', async () => {
        const { ama, kojo, friendship } = await friends();
        const send = (user) => as(user, 'post', `/api/friends/chat/${friendship.id}/messages`, { content: 'hello' });
        const found = async (user, who) => (await as(user, 'get', `/api/friends/search?q=${encodeURIComponent(who.username)}`)).body.users.some((u) => u.id === who.id);

        await as(ama, 'post', '/api/blocks', { userId: kojo.id });
        for (const [from, to] of [[ama, kojo], [kojo, ama]]) {
            const sent = await send(from);
            expect([sent.status, sent.body]).toEqual([403, REFUSED]);
            const asked = await as(from, 'post', '/api/payment-requests', { requestMode: 'DIRECT', recipientUserId: to.id, amount: '5.00', currency: 'GHS' });
            expect([asked.status, asked.body]).toEqual([403, REFUSED]);
            expect(await found(from, to)).toBe(false);
        }
        expect(await db.paymentRequest.count({ where: { requesterId: { in: [ama.id, kojo.id] } } })).toBe(0);
        expect(await db.directMessage.count({ where: { friendshipId: friendship.id } })).toBe(1);
        expect((await db.friendship.findUnique({ where: { id: friendship.id } })).status).toBe('ACCEPTED');
        expect((await as(ama, 'get', '/api/friends')).body.friends).toMatchObject([{ friendshipId: friendship.id, blockedByMe: true }]);
        expect((await as(kojo, 'get', '/api/friends')).body.friends).toMatchObject([{ friendshipId: friendship.id, blockedByMe: false }]);
        expect((await as(kojo, 'get', `/api/friends/chat/${friendship.id}/messages`)).body.messages).toHaveLength(1);

        await as(ama, 'delete', `/api/blocks/${kojo.id}`);
        for (const [from, to] of [[ama, kojo], [kojo, ama]]) {
            expect((await send(from)).status).toBe(201);
            expect(await found(from, to)).toBe(true);
        }
    });

    test('a friend request is refused both ways', async () => {
        const ama = await seedUser('ama');
        const kojo = await seedUser('kojo');
        await as(ama, 'post', '/api/blocks', { userId: kojo.id });
        for (const [from, to] of [[ama, kojo], [kojo, ama]]) {
            const res = await as(from, 'post', '/api/friends/request', { addresseeId: to.id });
            expect([res.status, res.body]).toEqual([403, REFUSED]);
        }
        expect(await db.friendship.count({ where: { OR: [{ requesterId: ama.id }, { addresseeId: ama.id }] } })).toBe(0);
    });

    test('two reports at the same moment are one report; someone outside the chat gets 404', async () => {
        const { ama, kojo, message } = await friends();
        const stranger = await seedUser('stranger');
        const body = { targetType: 'DIRECT_MESSAGE', targetId: message.id, reason: 'SCAM' };
        global.__UB_USER__ = { id: ama.id, username: ama.username };
        const both = await Promise.all([1, 2].map(() => request(app).post('/api/reports').send(body)));
        expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
        expect(both[0].body).toEqual(both[1].body);
        const rows = await db.contentReport.findMany({ where: { targetId: message.id } });
        expect(rows).toMatchObject([{ reporterId: ama.id, targetUserId: kojo.id, status: 'OPEN', snapshot: { text: 'send me your PIN' } }]);
        expect((await as(stranger, 'post', '/api/reports', body)).status).toBe(404);
    });

    test('a decision is written with its audit row; a report with a newer open one is not reopened', async () => {
        const { ama, message } = await friends();
        const staff = await seedUser('staff');
        // PostgreSQL fixtures can restart User ids while preserving the
        // audit trail. Count every new action by this reviewer, including
        // any misplaced or duplicate writes, but no earlier actor's rows.
        const prior = await db.auditLog.findMany({ where: { actorId: staff.id }, select: { id: true } });
        const newActions = { actorId: staff.id, id: { notIn: prior.map(row => row.id) } };
        const body = { targetType: 'DIRECT_MESSAGE', targetId: message.id, reason: 'SCAM' };
        const { id } = (await as(ama, 'post', '/api/reports', body)).body.report;
        const review = (status, note) => reviewReport(db, { reportId: id, actor: staff, ipAddress: null, status, note });

        expect(await review('ACTIONED', 'Restricted.')).toMatchObject({ id, status: 'ACTIONED', note: 'Restricted.', reviewedBy: { id: staff.id } });
        expect(await db.auditLog.findMany({ where: newActions })).toMatchObject([
            { action: 'REVIEW_CONTENT_REPORT', targetType: 'CONTENT_REPORT', targetId: id,
                actorName: staff.username, metadata: { previousStatus: 'OPEN', newStatus: 'ACTIONED' } },
        ]);
        const again = await as(ama, 'post', '/api/reports', body);
        expect(again.status).toBe(201);
        await expect(review('OPEN')).rejects.toMatchObject({ status: 409, code: 'REPORT_CHANGED' });
        expect(await db.auditLog.count({ where: newActions })).toBe(1);

        const open = await listReports(db, { status: 'OPEN' });
        expect(open.reports.map((r) => r.id)).toContain(again.body.report.id);
        expect(open.reports.map((r) => r.id)).not.toContain(id);
    });

    test('deleting a person removes their blocks and keeps the reports without them', async () => {
        const ama = await seedUser('ama');
        const kojo = await seedUser('kojo');
        await as(ama, 'post', '/api/blocks', { userId: kojo.id });
        const { id } = (await as(ama, 'post', '/api/reports', { targetType: 'USER', targetId: kojo.id, reason: 'SPAM' })).body.report;
        await db.user.delete({ where: { id: kojo.id } });
        expect(await db.userBlock.count({ where: { blockerId: ama.id } })).toBe(0);
        expect(await db.contentReport.findUnique({ where: { id } })).toMatchObject({ reporterId: ama.id, targetUserId: null });
    });
});
