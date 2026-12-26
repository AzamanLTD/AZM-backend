// =============================================================================
// A business promotion (BusinessAdPost) and the story it appears as are
// created together or not at all.
//
// createAdPost wrote the ad post first and the story second, outside any
// transaction, and never linked them: a failed story write left an ad post
// with no story (and the caller saw a failure for a saved ad), the two rows
// shared no link (BusinessAdPost.storyId stayed empty), a failed follower
// alert turned a saved promotion into an error, and a business with no
// picture got a story whose picture came from an outside placeholder service
// that was sent the ad's title.
//
// Now: both rows are written in one transaction with one expiry and the ad
// carries storyId; the picture is the supplied https address or the business
// logo, and with neither the request is refused before anything is written;
// follower alerts run after commit and never fail the request.
//
// Removal mirrors it: the owner's deleteAdPost removes the ad and its linked
// story (by storyId, same business only) in one transaction, so the story
// leaves followers' feeds. Unlinked old ads and every other story stay; no
// story is ever matched by title; an already removed story is not an error.
//
// Prisma is an in-memory stand-in whose $transaction keeps writes only when
// the callback resolves, so a failure inside it proves the rollback.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const logger = require('../src/config/logger');
const AdPostService = require('../services/marketplace/adPostService');
const { AdPostError, STORY_DURATION_HOURS } = AdPostService;
const { createAdPost: createThroughAdapter } = require('../services/businessAdService');

const BIZ = 'biz-1';
const OWNER = 501;
const LOGO = 'https://res.cloudinary.com/azaman/image/upload/business/logos/logo.png';
const PHOTO = 'https://res.cloudinary.com/azaman/image/upload/marketing_ads/promo.jpg';

function fakePrisma({ logoUrl = LOGO, isSuspended = false, failStory = false, failAdPost = false, failStoryDelete = false, followers = [], stories = [], adPosts = [] } = {}) {
    const db = { story: stories.map((r) => ({ ...r })), businessAdPost: adPosts.map((r) => ({ ...r })) };
    let seq = 100;
    const business = { id: BIZ, userId: OWNER, businessName: 'Kofi Chop Bar', logoUrl, isSuspended, kybStatus: 'VERIFIED', createdAt: new Date('2026-01-01') };
    const pick = (row, select) => (row && select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row || null);
    const matches = (where = {}) => Object.entries(where).every(([k, v]) => business[k] === v);
    const rowMatches = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v);

    const tableOps = (store, { fail }) => ({
        story: {
            create: jest.fn(async ({ data }) => {
                if (fail.story) throw new Error('story insert failed');
                const row = { id: ++seq, ...data };
                store.story.push(row);
                return row;
            }),
            deleteMany: jest.fn(async ({ where }) => {
                if (fail.storyDelete) throw new Error('story delete failed');
                const keep = store.story.filter((r) => !rowMatches(r, where));
                const count = store.story.length - keep.length;
                store.story.splice(0, store.story.length, ...keep);
                return { count };
            }),
        },
        businessAdPost: {
            create: jest.fn(async ({ data }) => {
                if (fail.adPost) throw new Error('ad post insert failed');
                const row = { id: `ad-${++seq}`, status: 'ACTIVE', createdAt: new Date(), ...data };
                store.businessAdPost.push(row);
                return row;
            }),
            findUnique: jest.fn(async ({ where }) => {
                const row = store.businessAdPost.find((r) => rowMatches(r, where));
                return row ? { ...row } : null;
            }),
            findFirst: jest.fn(async ({ where: { storyId, expiresAt, ...same } }) => {
                const row = store.businessAdPost.find((r) => rowMatches(r, same)
                    && r.storyId != storyId.not && r.expiresAt > expiresAt.gt);
                return row ? { ...row } : null;
            }),
            delete: jest.fn(async ({ where }) => {
                const i = store.businessAdPost.findIndex((r) => rowMatches(r, where));
                if (i < 0) throw new Error('Record to delete does not exist.');
                const [row] = store.businessAdPost.splice(i, 1);
                return row;
            }),
        },
    });

    const fail = { story: failStory, adPost: failAdPost, storyDelete: failStoryDelete };
    const outside = tableOps(db, { fail });
    const prisma = {
        db,
        user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, role: 'USER', username: `u${where.id}`, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2025-01-01') })) },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        businessProfile: {
            findUnique: jest.fn(async ({ where, select } = {}) => (matches(where) ? pick(business, select) : null)),
            findFirst: jest.fn(async ({ where, select } = {}) => (matches(where) ? pick(business, select) : null)),
        },
        businessFollower: { findMany: jest.fn(async () => followers.map((customerId) => ({ customerId }))) },
        story: outside.story,
        businessAdPost: outside.businessAdPost,
        $transaction: jest.fn(async (fn) => {
            // Work on a copy of every table; it replaces the tables only
            // when the callback resolves, so a failure inside proves the
            // rollback of creates and deletes alike.
            const work = { story: db.story.map((r) => ({ ...r })), businessAdPost: db.businessAdPost.map((r) => ({ ...r })) };
            const result = await fn(tableOps(work, { fail }));
            db.story.splice(0, db.story.length, ...work.story);
            db.businessAdPost.splice(0, db.businessAdPost.length, ...work.businessAdPost);
            return result;
        }),
    };
    return prisma;
}

const input = (over = {}) => ({ businessProfileId: BIZ, type: 'PROMOTION', title: 'Half price jollof', body: 'Today only', ctaLabel: 'Order now', ctaTarget: '/menu', ...over });

describe('AdPostService.createAdPost', () => {
    test('writes the story and the ad post in one transaction, linked, with one 24-hour expiry', async () => {
        const prisma = fakePrisma();
        const before = Date.now();
        const ad = await new AdPostService(prisma).createAdPost(input({ mediaUrl: PHOTO }));

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        // Nothing is written outside the transaction.
        expect(prisma.story.create).not.toHaveBeenCalled();
        expect(prisma.businessAdPost.create).not.toHaveBeenCalled();

        expect(prisma.db.story).toHaveLength(1);
        expect(prisma.db.businessAdPost).toHaveLength(1);
        const [story] = prisma.db.story;
        expect(ad.storyId).toBe(story.id);
        expect(story.businessProfileId).toBe(BIZ);
        expect(story.userId).toBe(OWNER);
        expect(story.mediaUrl).toBe(PHOTO);
        expect(ad.mediaUrl).toBe(PHOTO);
        expect(ad.expiresAt).toEqual(story.expiresAt);
        const hours = (ad.expiresAt.getTime() - before) / 3600000;
        expect(STORY_DURATION_HOURS).toBe(24);
        expect(hours).toBeGreaterThan(23.99);
        expect(hours).toBeLessThanOrEqual(24.01);
        // CTA values pass through unchanged.
        expect(ad.ctaLabel).toBe('Order now');
        expect(ad.ctaTarget).toBe('/menu');
        expect(ad.templateType).toBe('PROMOTION');
    });

    test('the same ad asked for twice while it is up is the one that is up', async () => {
        const prisma = fakePrisma();
        const service = new AdPostService(prisma);
        const first = await service.createAdPost(input({ mediaUrl: PHOTO }));
        const again = await service.createAdPost(input({ mediaUrl: PHOTO }));
        expect(again.id).toBe(first.id);
        expect(prisma.db.story).toHaveLength(1);
        // Other words, another button, or the same after the day is over: a new one.
        await service.createAdPost(input({ mediaUrl: PHOTO, title: 'Half price waakye' }));
        await service.createAdPost(input({ mediaUrl: PHOTO, ctaLabel: 'See the menu' }));
        prisma.db.businessAdPost[0].expiresAt = new Date(Date.now() - 1000);
        await service.createAdPost(input({ mediaUrl: PHOTO }));
        expect(prisma.db.businessAdPost).toHaveLength(4);
        expect(prisma.db.story).toHaveLength(4);
    });

    test('without a supplied picture, the business logo is used', async () => {
        const prisma = fakePrisma();
        const ad = await new AdPostService(prisma).createAdPost(input());
        expect(ad.mediaUrl).toBe(LOGO);
        expect(prisma.db.story[0].mediaUrl).toBe(LOGO);
    });

    test.each([
        ['no logo', null],
        ['an empty logo', '   '],
        ['a logo that is not https', 'http://example.com/logo.png'],
        ['a relative logo', '/uploads/logo.png'],
    ])('with no picture and %s, it refuses before writing anything', async (_label, logoUrl) => {
        const prisma = fakePrisma({ logoUrl });
        const err = await new AdPostService(prisma).createAdPost(input()).catch((e) => e);
        expect(err).toBeInstanceOf(AdPostError);
        expect(err.code).toBe('AD_POST_IMAGE_REQUIRED');
        expect(err.status).toBe(400);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.db.story).toEqual([]);
        expect(prisma.db.businessAdPost).toEqual([]);
    });

    test.each([
        ['http', 'http://res.cloudinary.com/x.jpg'],
        ['javascript', 'javascript:alert(1)'],
        ['credentials in the address', 'https://user:pass@res.cloudinary.com/x.jpg'],
        ['not an address', 'promo.jpg'],
    ])('a supplied picture that is %s is refused, not swapped for the logo', async (_label, mediaUrl) => {
        const prisma = fakePrisma();
        const err = await new AdPostService(prisma).createAdPost(input({ mediaUrl })).catch((e) => e);
        expect(err.code).toBe('AD_POST_IMAGE_INVALID');
        expect(err.status).toBe(400);
        expect(prisma.db.businessAdPost).toEqual([]);
    });

    test('no outside placeholder service is ever named, and the title never leaves in a picture address', async () => {
        const prisma = fakePrisma();
        await new AdPostService(prisma).createAdPost(input());
        for (const row of [...prisma.db.story, ...prisma.db.businessAdPost]) {
            expect(row.mediaUrl).not.toMatch(/placehold/i);
            expect(row.mediaUrl).not.toContain(encodeURIComponent('Half price jollof'));
        }
        const fs = require('fs');
        const source = fs.readFileSync(require.resolve('../services/marketplace/adPostService'), 'utf8');
        expect(source).not.toMatch(/placehold/i);
    });

    test('a failed story write keeps no ad post', async () => {
        const prisma = fakePrisma({ failStory: true });
        await expect(new AdPostService(prisma).createAdPost(input())).rejects.toThrow('story insert failed');
        expect(prisma.db.story).toEqual([]);
        expect(prisma.db.businessAdPost).toEqual([]);
    });

    test('a failed ad post write keeps no story (rollback)', async () => {
        const prisma = fakePrisma({ failAdPost: true });
        await expect(new AdPostService(prisma).createAdPost(input())).rejects.toThrow('ad post insert failed');
        expect(prisma.db.story).toEqual([]);
        expect(prisma.db.businessAdPost).toEqual([]);
    });

    test('followers are alerted after the promotion is saved', async () => {
        const emitted = [];
        const io = { to: jest.fn((room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) })) };
        const prisma = fakePrisma({ followers: [7, 8] });
        const ad = await new AdPostService(prisma, io).createAdPost(input());
        expect(emitted.map((e) => e.room)).toEqual(['user_7', 'user_8']);
        expect(emitted[0]).toEqual({ room: 'user_7', event: 'new_business_ad', payload: { adPostId: ad.id, businessProfileId: BIZ, title: 'Half price jollof', type: 'PROMOTION' } });
    });

    test('a failed follower alert does not turn a saved promotion into a failure', async () => {
        const io = { to: jest.fn(() => { throw new Error('socket down'); }) };
        const prisma = fakePrisma({ followers: [7] });
        const ad = await new AdPostService(prisma, io).createAdPost(input());
        expect(ad.id).toBeDefined();
        expect(prisma.db.businessAdPost).toHaveLength(1);
        expect(prisma.db.story).toHaveLength(1);
        expect(logger.warn).toHaveBeenCalled();
    });

    test('a failed follower lookup does not either', async () => {
        const prisma = fakePrisma();
        prisma.businessFollower.findMany.mockRejectedValueOnce(new Error('db blip'));
        const ad = await new AdPostService(prisma, { to: jest.fn() }).createAdPost(input());
        expect(ad.storyId).toBe(prisma.db.story[0].id);
    });

    test('missing title or body, unknown or suspended business are refused with codes and nothing is written', async () => {
        const cases = [
            [fakePrisma(), input({ title: '  ' }), 'AD_POST_TITLE_REQUIRED', 400],
            [fakePrisma(), input({ body: undefined }), 'AD_POST_BODY_REQUIRED', 400],
            [fakePrisma(), input({ title: 'x'.repeat(201) }), 'AD_POST_TITLE_TOO_LONG', 400],
            [fakePrisma(), input({ businessProfileId: 'nope' }), 'AD_POST_BUSINESS_NOT_FOUND', 404],
            [fakePrisma({ isSuspended: true }), input(), 'AD_POST_BUSINESS_SUSPENDED', 403],
        ];
        for (const [prisma, args, code, status] of cases) {
            const err = await new AdPostService(prisma).createAdPost(args).catch((e) => e);
            expect([err.code, err.status]).toEqual([code, status]);
            expect(prisma.$transaction).not.toHaveBeenCalled();
        }
    });

    test('the adapter the route uses (businessAdService) goes through the same path', async () => {
        const prisma = fakePrisma();
        const ad = await createThroughAdapter(prisma, { businessProfileId: BIZ, userId: OWNER, templateType: 'EVENT', title: 'Live band', bodyText: 'Friday', mediaUrl: PHOTO });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(ad.storyId).toBe(prisma.db.story[0].id);
        expect(ad.templateType).toBe('EVENT');
    });
});

// Rows as they stand before a removal: a linked ad and its story, the same
// business's ordinary story and an old unlinked ad whose story shares its
// title, and another business's story.
const OTHER_BIZ = 'biz-2';
const LATER = new Date(Date.now() + 3600000);
const seeded = (over = {}) => ({
    stories: [
        { id: 1, userId: OWNER, businessProfileId: BIZ, mediaUrl: PHOTO, caption: 'Half price jollof — Today only', expiresAt: LATER },
        { id: 2, userId: OWNER, businessProfileId: BIZ, mediaUrl: PHOTO, caption: 'Our new kitchen', expiresAt: LATER },
        { id: 3, userId: OWNER, businessProfileId: BIZ, mediaUrl: PHOTO, caption: 'Old promo — Last week', expiresAt: LATER },
        { id: 4, userId: 777, businessProfileId: OTHER_BIZ, mediaUrl: PHOTO, caption: 'Half price jollof — Today only', expiresAt: LATER },
    ],
    adPosts: [
        { id: 'ad-linked', businessProfileId: BIZ, templateType: 'PROMOTION', title: 'Half price jollof', storyId: 1, expiresAt: LATER },
        { id: 'ad-old', businessProfileId: BIZ, templateType: 'PROMOTION', title: 'Old promo', storyId: null, expiresAt: LATER },
        { id: 'ad-other', businessProfileId: OTHER_BIZ, templateType: 'PROMOTION', title: 'Half price jollof', storyId: 4, expiresAt: LATER },
    ],
    ...over,
});
const storyIds = (prisma) => prisma.db.story.map((r) => r.id).sort();
const adIds = (prisma) => prisma.db.businessAdPost.map((r) => r.id).sort();

describe('AdPostService.deleteAdPost', () => {
    test('moderation removes the same linked story as an owner removal', async () => {
        const prisma = fakePrisma(seeded());
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await require('../controllers/businessAdminController').deleteAdPost({
            app: { get: () => prisma }, params: { id: 'ad-linked' },
        }, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(adIds(prisma)).toEqual(['ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([2, 3, 4]);
    });

    test('removing a linked ad removes its story in the same transaction, and nothing else', async () => {
        const prisma = fakePrisma(seeded());
        const result = await new AdPostService(prisma).deleteAdPost('ad-linked', BIZ);
        expect(result).toEqual({ success: true });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        // Nothing is deleted outside the transaction.
        expect(prisma.businessAdPost.delete).not.toHaveBeenCalled();
        expect(prisma.story.deleteMany).not.toHaveBeenCalled();
        expect(adIds(prisma)).toEqual(['ad-old', 'ad-other']);
        // The business's other stories and the other business's story stay.
        expect(storyIds(prisma)).toEqual([2, 3, 4]);
    });

    test('an ad created here and then removed leaves no story in the feed', async () => {
        const prisma = fakePrisma();
        const svc = new AdPostService(prisma);
        const ad = await svc.createAdPost(input({ mediaUrl: PHOTO }));
        expect(prisma.db.story).toHaveLength(1);
        await svc.deleteAdPost(ad.id, BIZ);
        expect(prisma.db.businessAdPost).toEqual([]);
        expect(prisma.db.story).toEqual([]);
    });

    test('an old unlinked ad is removed alone: no story is matched by title or caption', async () => {
        const prisma = fakePrisma(seeded());
        await new AdPostService(prisma).deleteAdPost('ad-old', BIZ);
        expect(adIds(prisma)).toEqual(['ad-linked', 'ad-other']);
        expect(storyIds(prisma)).toEqual([1, 2, 3, 4]);
    });

    test('a linked story that is already gone is not an error', async () => {
        const base = seeded();
        const prisma = fakePrisma({ ...base, stories: base.stories.filter((r) => r.id !== 1) });
        await expect(new AdPostService(prisma).deleteAdPost('ad-linked', BIZ)).resolves.toEqual({ success: true });
        expect(adIds(prisma)).toEqual(['ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([2, 3, 4]);
    });

    test('a link to another business\'s story never removes that story', async () => {
        const base = seeded();
        const adPosts = base.adPosts.map((r) => (r.id === 'ad-linked' ? { ...r, storyId: 4 } : r));
        const prisma = fakePrisma({ ...base, adPosts });
        await new AdPostService(prisma).deleteAdPost('ad-linked', BIZ);
        expect(adIds(prisma)).toEqual(['ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([1, 2, 3, 4]);
    });

    test('another business cannot remove the ad or its story', async () => {
        const prisma = fakePrisma(seeded());
        await expect(new AdPostService(prisma).deleteAdPost('ad-linked', OTHER_BIZ)).rejects.toThrow('Not authorized to delete this ad post.');
        expect(adIds(prisma)).toEqual(['ad-linked', 'ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([1, 2, 3, 4]);
    });

    test('an unknown ad is refused and nothing is removed', async () => {
        const prisma = fakePrisma(seeded());
        await expect(new AdPostService(prisma).deleteAdPost('ad-missing', BIZ)).rejects.toThrow('Ad post not found.');
        expect(adIds(prisma)).toEqual(['ad-linked', 'ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([1, 2, 3, 4]);
    });

    test('a failed story delete keeps the ad too (rollback)', async () => {
        const prisma = fakePrisma({ ...seeded(), failStoryDelete: true });
        await expect(new AdPostService(prisma).deleteAdPost('ad-linked', BIZ)).rejects.toThrow('story delete failed');
        expect(adIds(prisma)).toEqual(['ad-linked', 'ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([1, 2, 3, 4]);
    });
});

describe('POST /api/ad-posts', () => {
    function app(opts) {
        const prisma = fakePrisma(opts);
        const a = express();
        a.set('prisma', prisma);
        a.use(express.json());
        a.use((req, res, next) => { req.prisma = prisma; next(); });
        a.use('/api/ad-posts', require('../routes/adPostRoutes'));
        return { a, prisma };
    }
    const token = `Bearer ${jwt.sign({ id: OWNER, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;
    const post = (a, body) => request(a).post('/api/ad-posts').set('Authorization', token).send({ title: 'Half price', bodyText: 'Today only', ...body });

    test('201 with the saved ad post, linked to its story', async () => {
        const { a, prisma } = app();
        const res = await post(a, { mediaUrl: PHOTO });
        expect(res.status).toBe(201);
        expect(res.body.id).toBeDefined();
        expect(res.body.storyId).toBe(prisma.db.story[0].id);
        expect(res.body.mediaUrl).toBe(PHOTO);
    });

    test('400 AD_POST_IMAGE_REQUIRED when there is no picture and no logo', async () => {
        const { a, prisma } = app({ logoUrl: null });
        const res = await post(a, {});
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ success: false, code: 'AD_POST_IMAGE_REQUIRED', message: 'Add a picture to the ad, or add a business logo first.' });
        expect(prisma.db.businessAdPost).toEqual([]);
    });

    test('a failed write is a 500 with nothing saved, and the internal message stays on the server', async () => {
        const { a, prisma } = app({ failAdPost: true });
        const res = await post(a, {});
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, code: 'AD_POST_FAILED', message: 'The ad could not be posted. Nothing was saved.' });
        expect(prisma.db.story).toEqual([]);
        expect(prisma.db.businessAdPost).toEqual([]);
    });
});

describe('DELETE /api/ad-posts/:id', () => {
    function app(opts) {
        const prisma = fakePrisma(opts);
        const a = express();
        a.set('prisma', prisma);
        a.use(express.json());
        a.use((req, res, next) => { req.prisma = prisma; next(); });
        a.use('/api/ad-posts', require('../routes/adPostRoutes'));
        return { a, prisma };
    }
    const bearer = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`;

    test('the owner removes the ad and its story leaves the feed', async () => {
        const { a, prisma } = app(seeded());
        const res = await request(a).delete('/api/ad-posts/ad-linked').set('Authorization', bearer(OWNER));
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true });
        expect(adIds(prisma)).toEqual(['ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([2, 3, 4]);
    });

    test('a caller with no business removes nothing', async () => {
        const { a, prisma } = app(seeded());
        const res = await request(a).delete('/api/ad-posts/ad-linked').set('Authorization', bearer(999));
        expect(res.status).toBe(403);
        expect(adIds(prisma)).toEqual(['ad-linked', 'ad-old', 'ad-other']);
        expect(storyIds(prisma)).toEqual([1, 2, 3, 4]);
    });
});
