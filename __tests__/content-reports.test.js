// =============================================================================
// Reporting a person or something they posted, and staff deciding a report.
//
// The real routes and services run over an in-memory store that knows the
// columns and unique keys of schema.prisma. The migration itself runs, exactly
// as written, on an in-memory PostgreSQL engine at the end.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-content-reports';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), username: `user${req.get('x-user')}`, role: 'ADMIN' }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createStore, SCHEMA } = require('../test-support/storeRewardsPrismaStub');
const { STATEMENTS } = require('../services/accountDeletion/erasurePlan');

const AMA = 1;
const KOJO = 2; // Ama's friend
const STRANGER = 3;
const OWNER = 4;
const SUPPORT = 91;
const READ_ONLY = 92;
const FINANCE = 93;
const PAST = new Date(Date.now() - 60_000);
const LATER = new Date(Date.now() + 3_600_000);
const ROLES = { [SUPPORT]: 'SUPPORT_ADMIN', [READ_ONLY]: 'READ_ONLY_ADMIN', [FINANCE]: 'FINANCE_ADMIN' };

function world({ blocks = [] } = {}) {
    const person = (id) => ({
        id, username: `user${id}`, displayName: null, profilePictureUrl: null, bio: null, isDeleted: false,
        role: ROLES[id] ? 'ADMIN' : 'USER', banStatus: 'ACTIVE', createdAt: PAST,
    });
    const message = { content: 'send me your PIN', messageType: 'TEXT', deletedAt: null, expiresAt: null, createdAt: PAST };
    const post = { ...message, groupId: 'g', senderId: KOJO, type: 'TEXT' };
    const story = { mediaUrl: 'https://media.example/s.jpg', caption: 'look', createdAt: PAST, expiresAt: LATER };
    const business = { userId: OWNER, businessName: 'Kente House', description: null, logoUrl: null, isSuspended: false };
    const db = createStore({
        user: [AMA, KOJO, STRANGER, OWNER, SUPPORT, READ_ONLY, FINANCE].map(person).concat({ ...person(9), isDeleted: true }),
        adminRoleAssignment: Object.entries(ROLES).map(([userId, role]) => ({ id: `r${userId}`, userId: Number(userId), role, assignedAt: new Date() })),
        friendship: [{ id: 'f', requesterId: AMA, addresseeId: KOJO, status: 'ACCEPTED' }],
        userBlock: blocks.map(([blockerId, blockedId], i) => ({ id: `b${i}`, blockerId, blockedId, createdAt: PAST })),
        directMessage: [
            { ...message, id: 'dm', friendshipId: 'f', senderId: KOJO, receiverId: AMA },
            { ...message, id: 'dm-own', friendshipId: 'f', senderId: AMA, receiverId: KOJO },
            { ...message, id: 'dm-deleted', friendshipId: 'f', senderId: KOJO, receiverId: AMA, deletedAt: PAST },
            { ...message, id: 'dm-expired', friendshipId: 'f', senderId: KOJO, receiverId: AMA, expiresAt: PAST },
        ],
        groupChat: [{ id: 'g', name: 'Class of 08', description: null, avatarUrl: null, createdById: KOJO }],
        groupMember: [
            { id: 'm1', groupId: 'g', userId: AMA, removedAt: null }, { id: 'm2', groupId: 'g', userId: KOJO, removedAt: null },
            { id: 'm3', groupId: 'g', userId: OWNER, removedAt: PAST },
        ],
        groupMessage: [{ ...post, id: 'gm' }, { ...post, id: 'gm-deleted', deletedAt: PAST }],
        story: [
            { ...story, id: 10, userId: KOJO, businessProfileId: null }, { ...story, id: 11, userId: OWNER, businessProfileId: 'shop' },
            { ...story, id: 12, userId: KOJO, businessProfileId: null, expiresAt: PAST }, { ...story, id: 13, userId: OWNER, businessProfileId: 'closed' },
        ],
        businessProfile: [{ ...business, id: 'shop', bizId: 'BIZ-000000001' }, { ...business, id: 'closed', bizId: 'BIZ-000000002', isSuspended: true }],
        businessReview: ['shop', 'closed'].map((id) => ({ id: `rv-${id}`, businessProfileId: id, reviewerId: KOJO, rating: 1, comment: 'rude words', photoUrls: null, createdAt: PAST })),
    });
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.use('/api/reports', require('../routes/contentReportRoutes'));
    app.use('/api/admin', require('../routes/adminRoutes'));
    const as = (user, method, url, body) => request(app)[method](url).set('x-user', String(user)).send(body);
    const report = (user, targetType, targetId, extra = {}) => as(user, 'post', '/api/reports', { targetType, targetId, reason: 'SCAM', ...extra });
    return { db, as, report, rows: db.tables.contentReport };
}

const VISIBLE = [
    ['USER', KOJO, KOJO, { username: 'user2' }],
    ['DIRECT_MESSAGE', 'dm', KOJO, { text: 'send me your PIN', type: 'TEXT', friendshipId: 'f' }],
    ['GROUP_MESSAGE', 'gm', KOJO, { text: 'send me your PIN', groupId: 'g' }],
    ['GROUP', 'g', KOJO, { name: 'Class of 08' }],
    ['STORY', 10, KOJO, { text: 'look', mediaUrl: 'https://media.example/s.jpg' }],
    ['BUSINESS_STORY', 11, OWNER, { text: 'look', businessName: 'Kente House' }],
    ['BUSINESS', 'shop', OWNER, { businessName: 'Kente House' }],
    ['REVIEW', 'rv-shop', KOJO, { text: 'rude words', rating: 1, businessName: 'Kente House' }],
];

describe('reporting', () => {
    test.each(VISIBLE)('%s: kept with who is behind it and a copy of what was seen', async (targetType, targetId, targetUserId, snapshot) => {
        const w = world();
        const res = await w.report(AMA, targetType, targetId, { details: '  They asked for my PIN.  ' });
        expect(res.status).toBe(201);
        expect(res.body).toEqual({ success: true, report: { id: w.rows[0].id, status: 'OPEN' } });
        expect(w.rows).toHaveLength(1);
        expect(w.rows[0]).toMatchObject({
            reporterId: AMA, targetType, targetId: String(targetId), targetUserId, reason: 'SCAM', details: 'They asked for my PIN.', status: 'OPEN',
        });
        expect(w.rows[0].snapshot).toMatchObject(snapshot);
    });

    // A thing that was never there answers exactly as one the reporter cannot see.
    const NOT_VISIBLE = [
        ['a deleted account', AMA, 'USER', 9], ['nobody', AMA, 'USER', 999],
        ['someone else\'s direct message', STRANGER, 'DIRECT_MESSAGE', 'dm'], ['a deleted message', AMA, 'DIRECT_MESSAGE', 'dm-deleted'],
        ['a message past its time', AMA, 'DIRECT_MESSAGE', 'dm-expired'], ['no message', AMA, 'DIRECT_MESSAGE', 'nope'],
        ['a message in a group they are not in', STRANGER, 'GROUP_MESSAGE', 'gm'], ['a message in a group they were removed from', OWNER, 'GROUP_MESSAGE', 'gm'],
        ['a deleted group message', AMA, 'GROUP_MESSAGE', 'gm-deleted'],
        ['a group they are not in', STRANGER, 'GROUP', 'g'], ['a group they were removed from', OWNER, 'GROUP', 'g'],
        ['a stranger\'s story', STRANGER, 'STORY', 10], ['a finished story', AMA, 'STORY', 12],
        ['a business story named as a personal one', AMA, 'STORY', 11], ['a personal story named as a business one', AMA, 'BUSINESS_STORY', 10],
        ['a closed business\'s story', AMA, 'BUSINESS_STORY', 13], ['a closed business', AMA, 'BUSINESS', 'closed'],
        ['a review of a closed business', AMA, 'REVIEW', 'rv-closed'],
    ];
    test.each(NOT_VISIBLE)('%s answers 404 and keeps nothing', async (_what, user, targetType, targetId) => {
        const w = world();
        const res = await w.report(user, targetType, targetId);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ success: false, code: 'TARGET_NOT_FOUND', message: 'This is no longer available.' });
        expect(w.rows).toEqual([]);
    });

    test('someone who blocked first can still report; an author\'s block hides their story', async () => {
        const mine = world({ blocks: [[AMA, KOJO]] });
        for (const [type, id] of [['USER', KOJO], ['DIRECT_MESSAGE', 'dm'], ['STORY', 10]]) expect((await mine.report(AMA, type, id)).status).toBe(201);
        const theirs = world({ blocks: [[KOJO, AMA]] });
        for (const [type, id] of [['USER', KOJO], ['DIRECT_MESSAGE', 'dm']]) expect((await theirs.report(AMA, type, id)).status).toBe(201);
        expect((await theirs.report(AMA, 'STORY', 10)).status).toBe(404);
    });

    test('a business is one target whether named by its id or its BIZ number', async () => {
        const w = world();
        const first = await w.report(AMA, 'BUSINESS', 'BIZ-000000001');
        const again = await w.report(AMA, 'BUSINESS', 'shop');
        expect([first.status, again.status]).toEqual([201, 200]);
        expect(again.body.report.id).toBe(first.body.report.id);
        expect(w.rows).toHaveLength(1);
    });

    test.each([
        ['yourself', 'USER', AMA], ['your own message', 'DIRECT_MESSAGE', 'dm-own'],
    ])('reporting %s answers 400', async (_what, type, id) => {
        const w = world();
        const res = await w.report(AMA, type, id);
        expect([res.status, res.body.code]).toEqual([400, 'CANNOT_REPORT_SELF']);
        expect(w.rows).toEqual([]);
    });

    test.each([
        [{ targetType: 'TRADE' }, 'INVALID_TARGET'], [{ targetType: 'constructor' }, 'INVALID_TARGET'], [{ targetType: undefined }, 'INVALID_TARGET'],
        [{ targetId: undefined }, 'INVALID_TARGET'], [{ targetId: 'abc' }, 'INVALID_TARGET'], [{ targetId: 99999999999 }, 'INVALID_TARGET'],
        [{ targetId: { not: 0 } }, 'INVALID_TARGET'], [{ targetType: 'GROUP', targetId: 'x'.repeat(101) }, 'INVALID_TARGET'],
        [{ reason: 'BORING' }, 'INVALID_REASON'], [{ reason: undefined }, 'INVALID_REASON'],
        [{ details: 'x'.repeat(501) }, 'INVALID_DETAILS'], [{ details: { a: 1 } }, 'INVALID_DETAILS'],
    ])('%p answers 400 %s', async (change, code) => {
        const w = world();
        const res = await w.as(AMA, 'post', '/api/reports', { targetType: 'USER', targetId: KOJO, reason: 'SPAM', ...change });
        expect([res.status, res.body.code]).toEqual([400, code]);
        expect(w.rows).toEqual([]);
    });

    test('details of exactly 500 characters are kept; blank ones read as none', async () => {
        const w = world();
        expect((await w.report(AMA, 'USER', KOJO, { details: 'x'.repeat(500) })).status).toBe(201);
        await w.report(AMA, 'GROUP', 'g', { details: '   ' });
        expect(w.rows.map((r) => r.details && r.details.length)).toEqual([500, null]);
    });
});

describe('one unfinished report per person per thing', () => {
    test('two at the same moment make one report, and both are told about it', async () => {
        const w = world();
        const both = await Promise.all([w.report(AMA, 'DIRECT_MESSAGE', 'dm'), w.report(AMA, 'DIRECT_MESSAGE', 'dm')]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
        expect(both[0].body).toEqual(both[1].body);
        expect(w.rows).toHaveLength(1);
    });

    test('the loser of the insert answers with the winner\'s report', async () => {
        const w = world();
        const { findUnique } = w.db.contentReport;
        // Both requests look before either has written.
        w.db.contentReport.findUnique = async (args) => { w.db.contentReport.findUnique = findUnique; await w.report(AMA, 'USER', KOJO); return args && null; };
        const res = await w.report(AMA, 'USER', KOJO);
        expect(res.status).toBe(200);
        expect(res.body.report).toEqual({ id: w.rows[0].id, status: 'OPEN' });
        expect(w.rows).toHaveLength(1);
    });

    test('another person or another thing is another report', async () => {
        const w = world();
        for (const args of [[AMA, 'USER', KOJO], [STRANGER, 'USER', KOJO], [AMA, 'GROUP', 'g']]) expect((await w.report(...args)).status).toBe(201);
        expect(w.rows).toHaveLength(3);
    });

    test('while staff look at it a repeat answers with it; once finished it can be reported again', async () => {
        const w = world();
        const { id } = (await w.report(AMA, 'USER', KOJO)).body.report;
        await w.as(SUPPORT, 'patch', `/api/admin/reports/${id}`, { status: 'REVIEWING' });
        const repeat = await w.report(AMA, 'USER', KOJO);
        expect([repeat.status, repeat.body.report]).toEqual([200, { id, status: 'REVIEWING' }]);
        await w.as(SUPPORT, 'patch', `/api/admin/reports/${id}`, { status: 'DISMISSED' });
        const again = await w.report(AMA, 'USER', KOJO);
        expect(again.status).toBe(201);
        expect(again.body.report.id).not.toBe(id);

        const reopened = await w.as(SUPPORT, 'patch', `/api/admin/reports/${id}`, { status: 'OPEN' });
        expect([reopened.status, reopened.body.code]).toEqual([409, 'REPORT_CHANGED']);
        expect(w.rows.find((r) => r.id === id).status).toBe('DISMISSED');
    });
});

describe('staff', () => {
    async function withReport() {
        const w = world();
        const { id } = (await w.report(AMA, 'DIRECT_MESSAGE', 'dm', { details: 'help' })).body.report;
        return { ...w, id, change: (user, body, on = id) => w.as(user, 'patch', `/api/admin/reports/${on}`, body) };
    }

    test('reading takes messages.view and deciding takes users.ban, from the live role', async () => {
        const w = await withReport();
        for (const [user, allowed] of [[SUPPORT, 200], [READ_ONLY, 403], [FINANCE, 403], [AMA, 403]]) {
            expect((await w.as(user, 'get', '/api/admin/reports')).status).toBe(allowed);
            expect((await w.change(user, { status: 'REVIEWING' })).status).toBe(allowed);
        }
        expect(w.db.tables.auditLog.every((a) => a.actorId === SUPPORT)).toBe(true);
    });

    test('the list shows what was reported, by whom and about whom', async () => {
        const w = await withReport();
        const { body } = await w.as(SUPPORT, 'get', '/api/admin/reports?status=OPEN');
        expect(body).toMatchObject({ success: true, nextCursor: null });
        expect(body.reports).toHaveLength(1);
        expect(body.reports[0]).toMatchObject({
            id: w.id, targetType: 'DIRECT_MESSAGE', targetId: 'dm', reason: 'SCAM', details: 'help', status: 'OPEN', note: null,
            snapshot: { text: 'send me your PIN' }, reporter: { id: AMA, username: 'user1' }, targetUser: { id: KOJO }, reviewedBy: null,
        });
        expect(body.reports[0]).not.toHaveProperty('openKey');
        expect((await w.as(SUPPORT, 'get', '/api/admin/reports?status=ACTIONED')).body.reports).toEqual([]);
        // Reading private messages leaves a trace of its own.
        expect(w.db.tables.auditLog[0]).toMatchObject({ actorId: SUPPORT, action: 'VIEW_CONTENT_REPORTS', metadata: { status: 'OPEN', reportIds: [w.id] } });
    });

    test('pages of 50, newest first, with no row lost between two of the same moment', async () => {
        const w = world();
        for (let i = 0; i < 120; i += 1) {
            w.rows.push({
                id: `r${String(i).padStart(3, '0')}`, reporterId: AMA, targetType: 'USER', targetId: '2', targetUserId: KOJO, reason: 'SPAM',
                details: null, snapshot: null, status: 'OPEN', openKey: `k${i}`, note: null, reviewedById: null, reviewedAt: null,
                createdAt: new Date(PAST.getTime() + Math.floor(i / 7)), updatedAt: PAST,
            });
        }
        const seen = [];
        const sizes = [];
        for (let cursor = ''; cursor !== null;) {
            const { body } = await w.as(SUPPORT, 'get', `/api/admin/reports?cursor=${encodeURIComponent(cursor)}`);
            sizes.push(body.reports.length);
            seen.push(...body.reports.map((r) => r.id));
            cursor = body.nextCursor;
        }
        expect(sizes).toEqual([50, 50, 20]);
        expect(seen).toEqual(w.rows.map((r) => r.id).reverse());
    });

    test.each([['status=NEW', 'INVALID_STATUS'], ['cursor=zzz', 'INVALID_CURSOR']])('?%s answers 400', async (query, code) => {
        const res = await world().as(SUPPORT, 'get', `/api/admin/reports?${query}`);
        expect([res.status, res.body.code]).toEqual([400, code]);
    });

    test('a decision is kept with who made it, and its audit row', async () => {
        const w = await withReport();
        const res = await w.change(SUPPORT, { status: 'ACTIONED', note: ' Account restricted. ' });
        expect(res.status).toBe(200);
        expect(res.body.report).toMatchObject({ id: w.id, status: 'ACTIONED', note: 'Account restricted.', reviewedBy: { id: SUPPORT } });
        expect(w.rows[0]).toMatchObject({ openKey: null, reviewedById: SUPPORT });
        expect(w.rows[0].reviewedAt).toBeInstanceOf(Date);
        expect(w.db.tables.auditLog).toHaveLength(1);
        expect(w.db.tables.auditLog[0]).toMatchObject({
            actorId: SUPPORT, action: 'REVIEW_CONTENT_REPORT', targetType: 'CONTENT_REPORT', targetId: w.id,
            metadata: { previousStatus: 'OPEN', newStatus: 'ACTIONED', noteChanged: true, reportedType: 'DIRECT_MESSAGE', reportedId: 'dm' },
        });
        await w.change(SUPPORT, { status: 'ACTIONED' });
        expect(w.rows[0].note).toBe('Account restricted.');
        await w.change(SUPPORT, { status: 'ACTIONED', note: '' });
        expect(w.rows[0].note).toBeNull();
    });

    test('no audit row, no decision', async () => {
        const w = await withReport();
        w.db.auditLog.create = async () => { throw new Error('disk full'); };
        const { $transaction } = w.db;
        w.db.$transaction = (fn) => $transaction((tx) => fn({ ...tx, auditLog: w.db.auditLog }));
        expect((await w.change(SUPPORT, { status: 'ACTIONED' })).status).toBe(500);
        expect(w.rows[0]).toMatchObject({ status: 'OPEN', reviewedById: null });
    });

    test('of two decisions on the same state, the second is told to look again', async () => {
        const w = await withReport();
        const { $transaction } = w.db;
        w.db.$transaction = (fn) => $transaction((tx) => fn({
            ...tx, contentReport: { ...tx.contentReport, findUnique: async (a) => ({ ...(await tx.contentReport.findUnique(a)), status: 'REVIEWING' }) },
        }));
        const res = await w.change(SUPPORT, { status: 'DISMISSED' });
        expect([res.status, res.body.code]).toEqual([409, 'REPORT_CHANGED']);
        expect(w.rows[0].status).toBe('OPEN');
        expect(w.db.tables.auditLog).toEqual([]);
    });

    test.each([
        [{ status: 'DONE' }, 400, 'INVALID_STATUS'], [{ note: 'x' }, 400, 'INVALID_STATUS'],
        [{ status: 'ACTIONED', note: 'x'.repeat(1001) }, 400, 'INVALID_NOTE'], [{ status: 'ACTIONED', note: 5 }, 400, 'INVALID_NOTE'],
    ])('%p answers %i %s', async (body, status, code) => {
        const w = await withReport();
        const res = await w.change(SUPPORT, body);
        expect([res.status, res.body.code]).toEqual([status, code]);
        expect(w.rows[0].status).toBe('OPEN');
    });

    test('an unknown report answers 404', async () => {
        const w = await withReport();
        expect((await w.change(SUPPORT, { status: 'ACTIONED' }, 'nope')).status).toBe(404);
    });
});

describe('erasing an account', () => {
    const erase = async (db, userId) => {
        for (const s of STATEMENTS.filter((x) => /^(contentReport|userBlock)\./.test(x.id))) {
            const where = s.where(userId);
            await (s.data ? db[s.model].updateMany({ where, data: s.data(new Date()) }) : db[s.model].deleteMany({ where }));
        }
    };

    test('removes their blocks both ways; the reports stay without them', async () => {
        const w = world({ blocks: [[KOJO, AMA], [STRANGER, KOJO], [AMA, STRANGER]] });
        await w.report(AMA, 'DIRECT_MESSAGE', 'dm', { details: 'about Kojo' });
        await w.report(KOJO, 'USER', AMA, { details: 'by Kojo' });
        await erase(w.db, KOJO);
        expect(w.db.tables.userBlock).toMatchObject([{ blockerId: AMA, blockedId: STRANGER }]);
        const [about, by] = w.rows;
        expect(about).toMatchObject({ reporterId: AMA, targetUserId: null, targetId: 'dm', details: 'about Kojo', status: 'OPEN' });
        expect(JSON.stringify(about.snapshot) || '').not.toContain('PIN');
        expect(by).toMatchObject({ reporterId: null, details: null, openKey: null, targetUserId: AMA, status: 'OPEN' });
    });
});

describe('the migration on a PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    beforeAll(() => {
        const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/block-and-report-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    }, 90000);

    test.each(['UserBlock', 'ContentReport'])('%s has the columns of its Prisma model', (name) => {
        const model = Object.entries(SCHEMA[name].fields).filter(([, f]) => !f.relation);
        expect(seen.columns[name]).toEqual(model.map(([column, f]) => ({ name: column, nullable: f.optional ? 'YES' : 'NO' })));
    });

    test('blocks: one row each way, never oneself, gone with either person', () => {
        expect(seen.blocks).toEqual({ first: 'accepted', back: 'accepted', again: '23505', self: '23514', nobody: '23503' });
        expect(seen.blocksAfterPersonDeleted).toBe(0);
    });

    test('reports: one unfinished one per key, no key on a finished one, kept when a person goes', () => {
        expect(seen.reports).toEqual({ first: 'accepted', sameKey: '23505', noKey: 'accepted', noKeyAgain: 'accepted', closedWithKey: '23514', badType: '22P02', longDetails: '22001' });
        expect(seen.reportsAfterPersonDeleted).toEqual([{ reporterId: null, targetUserId: 2 }, { reporterId: null, targetUserId: null }, { reporterId: 2, targetUserId: null }]);
    });

    test('running it on a database that already has other data changes none of it', () => {
        expect(seen.usersKept).toBe(true);
    });
});
