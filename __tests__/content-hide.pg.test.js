/**
 * Acting on a report (real PostgreSQL): what is hidden is gone from every page
 * that shows it, nothing is deleted, and it can be put back as it was.
 */
process.env.CLOUDINARY_CLOUD_NAME = 'azm-test';
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn(async () => {}) }));

const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const { createReport, readReport } = require('../services/contentReportService');
const { hideReported, putBack, withHidden, historyOf } = require('../services/contentHideService');
const StoryService = require('../services/storyService');
const { listReviews } = require('../services/businessReviewService');
const { updateProduct } = require('../services/businessProductService');
const { rowView, photoView, WITH } = require('../services/productWorkView');
const highlights = require('../services/storyHighlightService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('hiding what was reported (real PostgreSQL)', () => {
    const TAG = 'hide-user';
    const FILE = (name) => `https://res.cloudinary.com/azm-test/image/upload/v1/azaman/stories/${name}.jpg`;
    let db;
    let seq = 0;
    let told;
    let notices;
    let pages;
    let ctx;
    let staff;
    let writer;
    let reader;
    let shop;
    let chat;

    const cleanup = async () => {
        const people = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        const among = { in: people };
        await db.contentHide.deleteMany({ where: { targetUserId: among } });
        await db.contentReport.deleteMany({ where: { reporterId: among } });
        await db.auditLog.deleteMany({ where: { actorId: among } });
        await db.groupChat.deleteMany({ where: { createdById: among } });
        await db.directMessage.deleteMany({ where: { senderId: among } });
        await db.storyHighlight.deleteMany({ where: { userId: among } });
        await db.story.deleteMany({ where: { userId: among } });
        await db.businessReview.deleteMany({ where: { reviewerId: among } });
        await db.businessProfile.deleteMany({ where: { userId: among } });
        await db.friendship.deleteMany({ where: { requesterId: among } });
        await db.user.deleteMany({ where: { id: among } });
    };
    const person = (over = {}) => {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x', ...over } });
    };
    const report = async (targetType, targetId, by = reader) => (await createReport(db, by.id, { targetType, targetId, reason: 'HATE' })).report.id;
    const act = (reportId, over = {}) => hideReported(ctx, { reportId, actor: staff, holds: () => true, action: 'HIDE', reason: 'It insults people.', ...over });
    const back = (hideId, over = {}) => putBack(ctx, { hideId, actor: staff, holds: () => true, reason: 'We were wrong.', ...over });
    const code = (p) => p.then(() => null, (e) => e.code);

    // A database made by `prisma db push` has the columns but not the database's
    // own rule. A release installs it from the migration, so it is read from there.
    const RULE = 'ck_businessproduct_hidden_is_off';
    let addedRule = false;
    beforeAll(async () => {
        db = new PrismaClient();
        if ((await db.$queryRaw`SELECT 1 FROM pg_constraint WHERE conname=${RULE}`).length) return;
        const sql = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261229090000_content_hide', 'migration.sql'), 'utf8');
        await db.$executeRawUnsafe(sql.match(/ALTER TABLE "BusinessProduct" ADD CONSTRAINT[^;]*;/)[0]);
        addedRule = true;
    });
    beforeEach(async () => {
        await cleanup();
        told = [];
        notices = [];
        pages = [];
        const io = {
            to: (room) => ({ emit: (event, body) => told.push({ room, event, body }) }),
            in: (room) => ({ disconnectSockets: () => told.push({ room, event: 'disconnected' }) }),
        };
        ctx = { prisma: db, io, notifications: { sendNotification: async (n) => notices.push(n) }, refreshPage: async (id) => pages.push(id) };
        staff = await person({ role: 'ADMIN' });
        writer = await person({ displayName: 'Rude Name', bio: 'rude words' });
        reader = await person();
        chat = await db.friendship.create({ data: { requesterId: writer.id, addresseeId: reader.id, status: 'ACCEPTED' } });
        shop = await db.businessProfile.create({ data: { userId: writer.id, bizId: `BIZ-HIDE-${writer.id}`, businessName: 'Hide Shop', category: 'RETAIL' } });
    });
    afterAll(async () => {
        await cleanup();
        if (addedRule) await db.$executeRawUnsafe(`ALTER TABLE "BusinessProduct" DROP CONSTRAINT "${RULE}"`);
        await db.$disconnect();
    });

    it('a story leaves the feed and the highlights, and both come back', async () => {
        const story = await db.story.create({ data: { userId: writer.id, mediaUrl: FILE('a'), caption: 'rude', expiresAt: new Date(Date.now() + 3_600_000) } });
        const kept = await highlights.createHighlight(db, { userId: writer.id, title: 'Best', storyIds: [story.id] });
        const feed = async () => (await new StoryService(ctx.io, db).getFeed(reader.id)).flatMap((g) => g.stories.map((s) => s.id));
        const items = async () => (await highlights.getHighlight(db, { highlightId: kept.id, requesterId: reader.id })).items;
        expect(await feed()).toContain(story.id);
        expect(await items()).toMatchObject([{ mediaUrl: FILE('a'), mediaType: 'IMAGE', caption: 'rude' }]);

        const { hideId } = await act(await report('STORY', story.id));
        expect(await feed()).not.toContain(story.id);
        expect(await items()).toEqual([]);
        expect(told).toContainEqual({ room: `user_${reader.id}`, event: 'story_deleted', body: { storyId: story.id, authorId: writer.id } });
        expect(await code(createReport(db, reader.id, { targetType: 'STORY', targetId: story.id, reason: 'HATE' }))).toBe('TARGET_NOT_FOUND');

        await back(hideId);
        expect(await feed()).toContain(story.id);
        expect(await items()).toMatchObject([{ storyId: story.id, mediaUrl: FILE('a'), caption: 'rude' }]);
    });

    it('a story whose day is over cannot be put back, and stays marked as hidden', async () => {
        const story = await db.story.create({ data: { userId: writer.id, mediaUrl: FILE('b'), expiresAt: new Date(Date.now() + 3_600_000) } });
        const { hideId } = await act(await report('STORY', story.id));
        await db.story.update({ where: { id: story.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        expect(await code(back(hideId))).toBe('CONTENT_GONE');
        expect((await db.contentHide.findUnique({ where: { id: hideId } })).putBackAt).toBeNull();
    });

    it('a message is hidden for both, and stays deleted if its writer deleted it meanwhile', async () => {
        const send = () => db.directMessage.create({ data: { friendshipId: chat.id, senderId: writer.id, receiverId: reader.id, content: 'rude' } });
        const [one, two] = [await send(), await send()];
        const first = await act(await report('DIRECT_MESSAGE', one.id));
        const second = await act(await report('DIRECT_MESSAGE', two.id));
        expect((await db.directMessage.findUnique({ where: { id: one.id } })).deletedAt).not.toBeNull();
        expect(told.filter((t) => t.event === 'message_deleted')).toMatchObject([{ room: `friend_chat_${chat.id}`, body: { messageId: one.id, context: 'friend' } }, {}]);
        await back(first.hideId);
        expect(await db.directMessage.findUnique({ where: { id: one.id } })).toMatchObject({ deletedAt: null, content: 'rude' });
        await db.directMessage.update({ where: { id: two.id }, data: { deletedAt: new Date(Date.now() + 5) } });
        expect(await code(back(second.hideId))).toBe('CONTENT_GONE');
    });

    it('a review no longer counts in the rating, and counts again', async () => {
        const make = (reviewer, rating) => db.businessReview.create({ data: { businessProfileId: shop.id, reviewerId: reviewer.id, rating, comment: 'x', sourceType: 'ORDER' } });
        const bad = await make(reader, 1);
        await make(await person(), 5);
        const rated = async () => { const b = await db.businessProfile.findUnique({ where: { id: shop.id } }); return [Number(b.averageRating), b.reviewCount]; };
        const { hideId } = await act(await report('REVIEW', bad.id, writer));
        expect(await rated()).toEqual([5, 1]);
        expect((await listReviews(db, { businessProfileId: shop.id })).reviews.map((r) => r.id)).not.toContain(bad.id);
        expect(pages).toEqual([shop.id]);
        await back(hideId);
        expect(await rated()).toEqual([3, 2]);
    });

    it('a product leaves the shelf and its shop cannot put it back', async () => {
        const make = (isActive) => { seq += 1; return db.businessProduct.create({ data: { businessProfileId: shop.id, name: 'Fake shoe', slug: `${TAG}-${seq}`, priceUsdc: '1', isActive } }); };
        const product = await make(true);
        const { hideId } = await act(await report('PRODUCT', product.id));
        const shows = (isActive) => updateProduct(db, { productId: product.id, businessProfileId: shop.id, updates: { isActive } });
        expect(await code(shows(true))).toBe('HIDDEN_BY_AZAMAN');
        // The shop's own pages are told whose doing it is, so they do not offer a switch that is refused.
        const seen = async () => { const row = await db.businessProduct.findUnique({ where: { id: product.id }, include: WITH }); return [rowView(row), photoView(row)]; };
        for (const view of await seen()) expect(view).toMatchObject({ hidden: true, hiddenByAzaman: true });
        await updateProduct(db, { productId: product.id, businessProfileId: shop.id, updates: { name: 'Shoe' } });
        // Whichever page tries it, the database refuses too.
        await expect(db.businessProduct.update({ where: { id: product.id }, data: { isActive: true } })).rejects.toThrow(/ck_businessproduct_hidden_is_off/);
        await back(hideId);
        expect(await db.businessProduct.findUnique({ where: { id: product.id } })).toMatchObject({ isActive: true, hiddenAt: null, name: 'Shoe' });
        for (const view of await seen()) expect(view).toMatchObject({ hidden: false, hiddenByAzaman: false });
    });

    it('a person loses the picture and words, not what they write afterwards', async () => {
        const { hideId } = await act(await report('USER', writer.id));
        expect(await db.user.findUnique({ where: { id: writer.id } })).toMatchObject({ displayName: null, bio: null, username: writer.username });
        await db.user.update({ where: { id: writer.id }, data: { displayName: 'Kind Name' } });
        await back(hideId);
        expect(await db.user.findUnique({ where: { id: writer.id } })).toMatchObject({ displayName: 'Kind Name', bio: 'rude words' });
    });

    it('a group gets a plain name until it is put back', async () => {
        const group = await db.groupChat.create({ data: { name: 'Rude', description: 'rude', createdById: writer.id, members: { create: [{ userId: reader.id }, { userId: writer.id }] } } });
        const { hideId } = await act(await report('GROUP', group.id));
        expect(await db.groupChat.findUnique({ where: { id: group.id } })).toMatchObject({ name: 'Group', description: null });
        await back(hideId);
        expect(await db.groupChat.findUnique({ where: { id: group.id } })).toMatchObject({ name: 'Rude', description: 'rude' });
    });

    it('a business is suspended only by somebody who may do that', async () => {
        const id = await report('BUSINESS', shop.id);
        expect(await code(act(id, { holds: (right) => right !== 'business.manage' }))).toBe('RIGHT_REQUIRED');
        const { hideId } = await act(id);
        const suspended = async () => (await db.businessProfile.findUnique({ where: { id: shop.id } })).isSuspended;
        expect(await suspended()).toBe(true);
        expect(await code(back(hideId, { holds: () => false }))).toBe('RIGHT_REQUIRED');
        await back(hideId);
        expect(await suspended()).toBe(false);
    });

    it('one hiding answers every open report, is recorded, and tells only the writer, without naming who reported', async () => {
        const other = await person();
        await db.friendship.create({ data: { requesterId: writer.id, addresseeId: other.id, status: 'ACCEPTED' } });
        const story = await db.story.create({ data: { userId: writer.id, mediaUrl: FILE('c'), expiresAt: new Date(Date.now() + 3_600_000) } });
        const [a, b] = [await report('STORY', story.id), await report('STORY', story.id, other)];
        const { hideId } = await act(a, { action: 'HIDE_AND_WARN' });
        expect((await db.contentReport.findMany({ where: { id: { in: [a, b] } } })).map((r) => [r.status, r.openKey])).toEqual([['ACTIONED', null], ['ACTIONED', null]]);
        expect(await code(act(b))).toBe('ALREADY_HIDDEN');
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ userId: writer.id, title: 'We hid your story', actionPayload: { action: 'OPEN_SUPPORT' } });
        expect(notices[0].body).toBe('It insults people. If it happens again, your account can be closed. If you think this is a mistake, write to us.');
        expect(JSON.stringify(notices)).not.toContain(reader.username);

        const [row] = await db.auditLog.findMany({ where: { actorId: staff.id, action: 'HIDE_CONTENT' } });
        expect(row).toMatchObject({ targetType: 'STORY', targetId: String(story.id), metadata: { reportId: a, hideId, action: 'HIDE_AND_WARN', reportsFinished: 2 } });
        const [shown] = await withHidden(db, [await readReport(db, b)]);
        expect(shown.hidden).toMatchObject({ id: hideId, reason: 'It insults people.', hiddenBy: { id: staff.id } });
        expect(await historyOf(db, shown)).toMatchObject({ sameThing: 2, aboutPerson: 2, actedOn: 2, hides: [{ id: hideId }] });
        await back(hideId);
        expect(await code(back(hideId))).toBe('ALREADY_BACK');
    });

    it('a ban comes with it or not at all, and never falls on an administrator', async () => {
        const send = (senderId, receiverId) => db.directMessage.create({ data: { friendshipId: chat.id, senderId, receiverId, content: 'rude' } });
        const id = await report('DIRECT_MESSAGE', (await send(writer.id, reader.id)).id);
        expect(await code(act(id, { action: 'HIDE_AND_BAN' }))).toBe('INVALID_BAN');
        await act(id, { action: 'HIDE_AND_BAN', ban: 'BAN_1W' });
        const now = await db.user.findUnique({ where: { id: writer.id } });
        expect(now.banStatus).toBe('BANNED_1W');
        expect(now.banUntil.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3_600_000);
        expect(told.map((t) => t.event)).toEqual(expect.arrayContaining(['account_restricted', 'disconnected']));

        await db.user.update({ where: { id: writer.id }, data: { role: 'ADMIN', banStatus: 'ACTIVE' } });
        const mail = await send(writer.id, reader.id);
        expect(await code(act(await report('DIRECT_MESSAGE', mail.id), { action: 'HIDE_AND_BAN', ban: 'BAN_24H' }))).toBe('CANNOT_BAN_ADMIN');
        expect((await db.directMessage.findUnique({ where: { id: mail.id } })).deletedAt).toBeNull();
    });

    it('two people deciding at once hide it once', async () => {
        const story = await db.story.create({ data: { userId: writer.id, mediaUrl: FILE('d'), expiresAt: new Date(Date.now() + 3_600_000) } });
        const id = await report('STORY', story.id);
        const results = await Promise.all([code(act(id)), code(act(id))]);
        expect(results.filter((r) => r === null)).toHaveLength(1);
        expect(await db.contentHide.count({ where: { targetId: String(story.id), targetType: 'STORY' } })).toBe(1);
    });

    it('a reason is needed, because the person reads it', async () => {
        const id = await report('USER', writer.id);
        expect(await code(act(id, { reason: '  ' }))).toBe('REASON_REQUIRED');
        expect(await code(act(id, { action: 'DELETE' }))).toBe('INVALID_ACTION');
    });
});
