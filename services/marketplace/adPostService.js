// services/marketplace/adPostService.js
// =============================================================================
// AZAMAN — BUSINESS AD POST SERVICE (2026-07-03)
// Structured ad posts (not free-text). Businesses create promotions that
// appear in their followers' story feeds. Each post has a type, CTA, and
// optional media. Posts expire after 24h (like stories).
//
// WRITE PATH: createAdPost() → creates the Story and the BusinessAdPost in
//   one transaction (the ad post carries storyId), with one shared expiry,
//   so the story feed read path picks it up. Follower alerts are best effort
//   after commit.
// READ PATH: storyService.getFeed() now includes stories from followed
//   businesses (see Section 51 of the implementation guide).
// =============================================================================

const logger = require('../../src/config/logger');

const STORY_DURATION_HOURS = 24;

// A client-correctable refusal: the route answers it with `status` and
// `code`, and nothing has been written when it is thrown.
class AdPostError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'AdPostError';
        this.code = code;
        this.status = status;
    }
}

// The story a promotion rides on needs a real picture. Only a public https
// address is used (the same rule as product stories in storyService): no
// credentials in the address, no other scheme.
function publicHttpsUrl(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
        return trimmed;
    } catch {
        return null;
    }
}

class AdPostService {
    constructor(prisma, io, storyService) {
        this.prisma = prisma;
        this.io = io;
        this.storyService = storyService;
    }

    /**
     * Create a structured ad post and the Story it appears as in followers'
     * feeds, together: both rows are written in one transaction, the ad post
     * is linked to its story (BusinessAdPost.storyId), and both share one
     * expiry. If either write fails, neither is kept.
     *
     * The picture is the one the business supplied (mediaUrl) or, without
     * one, the business logo. Either must be a public https address; with
     * neither, the request is refused (AD_POST_IMAGE_REQUIRED) before
     * anything is written. A supplied mediaUrl that is not a public https
     * address is refused (AD_POST_IMAGE_INVALID) rather than replaced.
     *
     * The same words with the same picture, while they are still up, are the
     * ad that is up: a phone that lost the answer may ask again and followers
     * see one story, not two.
     *
     * Follower alerts are sent only after the transaction commits, and a
     * failure there is logged, never thrown: the promotion is already saved.
     */
    async createAdPost({ businessProfileId, type, title, body, mediaUrl, ctaLabel, ctaTarget }) {
        if (!businessProfileId) throw new AdPostError('AD_POST_BUSINESS_REQUIRED', 'businessProfileId is required.');
        const cleanTitle = typeof title === 'string' ? title.trim() : '';
        const cleanBody = typeof body === 'string' ? body.trim() : '';
        if (!cleanTitle) throw new AdPostError('AD_POST_TITLE_REQUIRED', 'title is required.');
        if (!cleanBody) throw new AdPostError('AD_POST_BODY_REQUIRED', 'body is required.');
        if (cleanTitle.length > 200) throw new AdPostError('AD_POST_TITLE_TOO_LONG', 'title must be 200 characters or fewer.');
        if (cleanBody.length > 2000) throw new AdPostError('AD_POST_BODY_TOO_LONG', 'body must be 2000 characters or fewer.');

        const business = await this.prisma.businessProfile.findUnique({
            where: { id: businessProfileId },
            select: { userId: true, businessName: true, logoUrl: true, isSuspended: true },
        });
        if (!business) throw new AdPostError('AD_POST_BUSINESS_NOT_FOUND', 'Business not found.', 404);
        if (business.isSuspended) throw new AdPostError('AD_POST_BUSINESS_SUSPENDED', 'Cannot post ads while suspended.', 403);

        const supplied = mediaUrl !== undefined && mediaUrl !== null && String(mediaUrl).trim() !== '';
        let picture;
        if (supplied) {
            picture = publicHttpsUrl(mediaUrl);
            if (!picture) {
                throw new AdPostError('AD_POST_IMAGE_INVALID', 'The ad picture must be a public https address. Upload the picture again.');
            }
        } else {
            picture = publicHttpsUrl(business.logoUrl);
            if (!picture) {
                throw new AdPostError('AD_POST_IMAGE_REQUIRED', 'Add a picture to the ad, or add a business logo first.');
            }
        }

        const running = await this.prisma.businessAdPost.findFirst({
            where: {
                businessProfileId, title: cleanTitle, bodyText: cleanBody, mediaUrl: picture,
                ctaLabel: ctaLabel || null, ctaTarget: ctaTarget || null,
                storyId: { not: null }, expiresAt: { gt: new Date() },
            },
            orderBy: { createdAt: 'desc' },
        });
        if (running) return running;

        // One expiry for both rows, so the ad and its story leave together.
        const expiresAt = new Date(Date.now() + STORY_DURATION_HOURS * 60 * 60 * 1000);

        const adPost = await this.prisma.$transaction(async (tx) => {
            const story = await tx.story.create({
                data: {
                    userId: business.userId,
                    mediaUrl: picture,
                    caption: `${cleanTitle} — ${cleanBody}${ctaLabel ? ' | ' + ctaLabel : ''}`,
                    businessProfileId,
                    expiresAt,
                },
            });
            return tx.businessAdPost.create({
                data: {
                    businessProfileId,
                    templateType: type || 'GENERAL',
                    title: cleanTitle,
                    bodyText: cleanBody,
                    mediaUrl: picture,
                    ctaLabel: ctaLabel || null,
                    ctaTarget: ctaTarget || null,
                    storyId: story.id,
                    expiresAt,
                },
            });
        });

        // Notify followers in real time. Best effort: the promotion is saved.
        try {
            if (this.io) {
                const followers = await this.prisma.businessFollower.findMany({
                    where: { businessProfileId },
                    select: { customerId: true },
                });
                for (const f of followers) {
                    this.io.to(`user_${f.customerId}`).emit('new_business_ad', {
                        adPostId: adPost.id,
                        businessProfileId,
                        title: adPost.title,
                        type: adPost.templateType,
                    });
                }
            }
        } catch (err) {
            logger.warn({ err, adPostId: adPost.id, businessProfileId }, 'Ad post saved; follower alert failed');
        }

        return adPost;
    }

    /**
     * Get active (non-expired) ad posts for a business.
     */
    async getActiveAdPosts(businessProfileId) {
        return this.prisma.businessAdPost.findMany({
            where: {
                businessProfileId,
                expiresAt: { gt: new Date() },
            },
            orderBy: { createdAt: 'desc' },
        });
    }

    /**
     * Get ad posts for a user's feed (from followed businesses).
     */
    async getFeedAdPosts(userId, followedBusinessIds) {
        if (!followedBusinessIds || followedBusinessIds.length === 0) return [];
        return this.prisma.businessAdPost.findMany({
            where: {
                businessProfileId: { in: followedBusinessIds },
                expiresAt: { gt: new Date() },
            },
            include: {
                businessProfile: {
                    select: { id: true, businessName: true, isTesting: true, logoUrl: true },
                },
            },
            orderBy: { createdAt: 'desc' },
        });
    }

    /**
     * Sweep expired (non-deleted) ad posts. Reads already filter by
     * expiresAt at query time so this has no correctness impact -- it just
     * prevents unbounded table growth. Returns the count removed so the
     * caller/worker can log it.
     */
    async expireOldAds() {
        const result = await this.prisma.businessAdPost.deleteMany({
            where: { expiresAt: { lte: new Date() } },
        });
        return { expired: result.count };
    }

    /**
     * Delete an ad post of this business, together with the story it
     * appears as, so a removed promotion also leaves followers' feeds.
     *
     * The read, the ownership check and both deletes run in one transaction:
     * if either delete fails, neither is kept. Only the story linked by
     * BusinessAdPost.storyId is removed, and only while it still belongs to
     * the same business; it is never looked up by title or caption, so the
     * business's other stories, and old ad posts that were never linked,
     * keep their stories. A linked story that is already gone (removed by
     * its author or swept on expiry) is not an error.
     */
    async deleteAdPost(adPostId, businessProfileId) {
        await this.prisma.$transaction(async (tx) => {
            const post = await tx.businessAdPost.findUnique({
                where: { id: adPostId },
            });
            if (!post) throw new AdPostError('AD_POST_NOT_FOUND', 'Ad post not found.', 404);
            if (post.businessProfileId !== businessProfileId) {
                throw new AdPostError('AD_POST_NOT_YOURS', 'Not authorized to delete this ad post.', 403);
            }
            await tx.businessAdPost.delete({ where: { id: adPostId } });
            if (post.storyId !== null && post.storyId !== undefined) {
                await tx.story.deleteMany({
                    where: { id: post.storyId, businessProfileId },
                });
            }
        });
        return { success: true };
    }
}

module.exports = AdPostService;
module.exports.AdPostError = AdPostError;
module.exports.STORY_DURATION_HOURS = STORY_DURATION_HOURS;
