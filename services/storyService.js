const logger = require('../src/config/logger');
const userBlocks = require('./userBlockService');
const privacy = require('./privacyChoices');
const { shareLink } = require('../src/config/shareLinks');
const { deleteFromCloudinary } = require('./cloudinaryService');
const { storyMediaType, uploadedStoryFile } = require('./storyMedia');
const { addTeamBadges } = require('./teamBadgeService');
const { StoryError, storyIdOf } = require('./storyError');
const { offersForStories, offerFields, offerRows } = require('./marketplace/storyItems');
const { withPlace } = require('./storyDailyLimit');
const { CLOSE_FRIENDS, meantFor, maySeeStory, mutedAuthors } = require('./storyAudience');

const MAX_VIEWERS = 200;
const EXPIRE_BATCH = 200;

// Apps know an author by a number, and 0 or less is nobody they could open,
// block or call. Each business gets one of its own from its id, so two of them
// in one feed are still told apart.
const nobodyFor = (businessProfileId) => {
    let n = 7;
    for (const char of String(businessProfileId)) n = (n * 31 + char.charCodeAt(0)) % 2147483646;
    return -(n + 1);
};

class ProductStoryError extends Error {
    constructor(message) {
        super(message);
        this.code = 'PRODUCT_STORY_UNAVAILABLE';
    }
}

class StoryService {
    constructor(io, prisma, azmSpendService, uploadStorage) {
        this.io = io;
        this.prisma = prisma;
        this.azmSpendService = azmSpendService;
        this.uploadStorage = uploadStorage;
    }
 
    async create({ authorId, mediaUrl, mediaType, thumbnailUrl, caption, linkedBizId, durationSeconds, offers, event, audience = null }) {
        const write = (db) => db.story.create({
            data: {
                userId: authorId, mediaUrl, 
                // Removed mediaType from schema, keeping it simple as we omitted it in Prisma
                caption: caption || null,
                businessProfileId: linkedBizId || null,
                expiresAt: event?.eventEndsAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000),
                ...(event && { eventStartsAt: event.eventStartsAt, eventEndsAt: event.eventEndsAt }),
                ...(event?.eventCapacity && { eventCapacity: event.eventCapacity }),
                ...(event?.eventLocation && { eventLocation: event.eventLocation }),
                ...(audience ? { audience } : {}),
                ...(offers ? { offers: { create: offerRows(offers) } } : {}),
            },
            include: { user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
        });
        // A shop sells from only so many stories a day.
        const story = offers ? await withPlace(this.prisma, linkedBizId, write) : await write(this.prisma);
 
        // Real-time fanout: notify friends so their story rail updates live.
        // A business's story is public; a personal one is hidden in a block and
        // told only to the friends the author shows it to.
        const friendIds = await this._getFriendIds(authorId);
        for (const fid of linkedBizId ? friendIds : await this._mayBeTold(authorId, friendIds, audience)) {
            this.io?.to(`user_${fid}`).emit('new_story', {
                storyId: story.id, authorId: linkedBizId ? null : authorId, createdAt: story.createdAt,
            });
        }
        return story;
    }
 
    // Share a PUBLIC marketplace product to the sharer's OWN personal story.
    //
    // Reuses the single story authority (create → Story row + friend fanout).
    // The story stays PERSONAL: businessProfileId is never set, so the feed
    // never mis-attributes it to the shop (no business impersonation — the
    // viewer only gets an "open product" deep link). The product reference
    // travels as a canonical azaman.tech link appended to the caption, which the
    // feed already carries; no Story column and no DDL are added.
    //
    // The product must be publicly shareable, mirroring the public shelf gate
    // (storefront route + services/productStockDisplay.shelfVisibleWhere):
    //   - its business exists and is not suspended,
    //   - the product is active and available,
    //   - it is not a tracked item at zero stock the owner set to HIDE,
    //   - it has at least one public https photo (stories are visual).
    async createFromProduct({ authorId, productId, caption, audience = null }) {
        if (!productId || typeof productId !== 'string') {
            throw new ProductStoryError('A product is required to share.');
        }
        const product = await this.prisma.businessProduct.findUnique({
            where: { id: productId },
            select: {
                id: true,
                isActive: true,
                isAvailable: true,
                stockQty: true,
                outOfStockDisplay: true,
                imageUrls: true,
                businessProfile: {
                    select: { id: true, bizId: true, isSuspended: true, isPausedByOwner: true },
                },
            },
        });

        const biz = product && product.businessProfile;
        const notShareable = 'This product cannot be shared right now.';
        if (!product || !biz || !biz.bizId || biz.isSuspended || biz.isPausedByOwner) throw new ProductStoryError(notShareable);
        if (product.isActive !== true || product.isAvailable === false) throw new ProductStoryError(notShareable);
        // Tracked product the owner hides at zero stock (shelfVisibleWhere).
        const hiddenAtZero =
            product.outOfStockDisplay === 'HIDE' &&
            typeof product.stockQty === 'number' &&
            product.stockQty <= 0;
        if (hiddenAtZero) throw new ProductStoryError(notShareable);

        const images = Array.isArray(product.imageUrls) ? product.imageUrls : [];
        const mediaUrl = images.find(value => {
            if (typeof value !== 'string') return false;
            try {
                const url = new URL(value);
                return url.protocol === 'https:' && url.hostname && !url.username && !url.password;
            } catch {
                return false;
            }
        });
        if (!mediaUrl) throw new ProductStoryError('This product has no public photo to share.');

        const link =
            shareLink(`/business/${encodeURIComponent(biz.bizId)}`) +
            `?product=${encodeURIComponent(product.id)}`;
        const note = typeof caption === 'string' ? caption.trim().slice(0, 500) : '';
        const composedCaption = note ? `${note}\n${link}` : link;

        return this.create({
            authorId,
            mediaUrl,
            mediaType: 'IMAGE',
            caption: composedCaption,
            linkedBizId: null, // personal story: never attribute it to the shop
            audience,
        });
    }

    // The story is already stored when this runs, so a failed lookup must not
    // fail it: nobody is told live, and the feed asks the same again.
    async _mayBeTold(authorId, friendIds, audience) {
        try {
            const hidden = await userBlocks.hiddenUserIds(this.prisma, authorId);
            return (await privacy.storyAudience(this.prisma, authorId, friendIds, { closeOnly: audience === CLOSE_FRIENDS })).filter((id) => !hidden.has(id));
        } catch (err) {
            logger.error({ err }, '[storyService] audience lookup failed; new_story is not announced');
            return [];
        }
    }

    async _getFriendIds(userId) {
        const friendships = await this.prisma.friendship.findMany({
            where: { status: 'ACCEPTED', OR: [{ requesterId: userId }, { addresseeId: userId }] },
            select: { requesterId: true, addresseeId: true },
        });
        return friendships.map(f => f.requesterId === userId ? f.addresseeId : f.requesterId);
    }
 
    // Fetch active (non-expired) stories from friends, grouped by author,
    // sorted with Telegram's proven tiered-priority approach:
    //   1. has an UNSEEN story        (always floats to top)
    //   2. is BOOSTED (azm spent > 0) (paid visibility, but only within the
    //                                   unseen/seen tier it already belongs to)
    //   3. most recent story first
    async getFeed(viewerId) {
        const allFriendIds = await this._getFriendIds(viewerId);
        // Neither side of a block sees the other's personal stories, and a
        // friend may keep theirs from the viewer. A story a friend posted for a
        // business is that business's and stays.
        const hidden = new Set([
            ...await userBlocks.hiddenUserIds(this.prisma, viewerId),
            ...await privacy.authorsHidingStories(this.prisma, viewerId, allFriendIds),
        ]);
        const friendIds = allFriendIds.filter((id) => !hidden.has(id));
        const hiddenFriendIds = allFriendIds.filter((id) => hidden.has(id));
        friendIds.push(viewerId);

        // MARKETPLACE V2 FIX: Also include stories from businesses the viewer follows
        const followedBusinessIds = await this.prisma.businessFollower.findMany({
            where: { customerId: viewerId },
            select: { businessProfileId: true },
        });
        const bizIds = followedBusinessIds.map(f => f.businessProfileId);

        const whereClause = {
            expiresAt: { gt: new Date() },
            hiddenAt: null,
            OR: [
                { userId: { in: friendIds } },
                ...(hiddenFriendIds.length > 0 ? [{ userId: { in: hiddenFriendIds }, businessProfileId: { not: null } }] : []),
                ...(bizIds.length > 0 ? [{ businessProfileId: { in: bizIds } }] : []),
            ],
        };

        const found = await this.prisma.story.findMany({
            where: whereClause,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            include: {
                user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                businessProfile: { select: { id: true, businessName: true, isTesting: true, logoUrl: true } },
                views: { where: { viewerId }, select: { id: true } },
            },
        });
 
        const [stories, muted] = await Promise.all([meantFor(this.prisma, viewerId, found), mutedAuthors(this.prisma, viewerId)]);
        const selling = await offersForStories(this.prisma, stories);

        // A story posted for a business is that business's, whoever posted it:
        // which worker did is told to nobody but that worker, who finds it with
        // their own stories and can delete it there.
        const byAuthor = new Map();
        for (const s of stories) {
            const author = s.businessProfileId && s.userId !== viewerId ? nobodyFor(s.businessProfileId) : s.userId;
            if (!byAuthor.has(author)) byAuthor.set(author, []);
            byAuthor.get(author).push(s);
        }
 
        const groups = [...byAuthor.entries()].map(([authorId, items]) => {
            const isBusiness = !!items[0].businessProfileId;
            const { user, businessProfile } = items[0];
            return {
                authorId,
                author: authorId < 0
                    ? { id: null, username: businessProfile?.businessName ?? null, profilePictureUrl: businessProfile?.logoUrl ?? null }
                    : user,
                isBusiness,
                business: items[0].businessProfile,
                hasUnseen: items.some(i => i.views.length === 0),
                isBoosted: items.some(i => i.boostAzmSpent > 0),
                // The viewer's own choice, about a friend only.
                muted: !isBusiness && muted.has(authorId),
            latestAt: items[0].createdAt,
            stories: items.map(i => ({
                id: i.id, mediaUrl: i.mediaUrl, mediaType: storyMediaType(i.mediaUrl), caption: i.caption,
                linkedBizId: i.businessProfileId,
                ...(i.eventStartsAt && { eventStartsAt: i.eventStartsAt, eventEndsAt: i.eventEndsAt, eventLocation: i.eventLocation }),
                boosted: i.boostAzmSpent > 0, seen: i.views.length > 0, createdAt: i.createdAt, expiresAt: i.expiresAt,
                // Said by the server, so an app shows a reply field only where
                // POST /api/stories/:id/reply exists and would take one.
                canReply: i.userId !== viewerId && !i.businessProfileId,
                audience: i.audience ?? null,
                // What the story sells, as it is now, and who sells it.
                ...offerFields(selling, i.id),
            })),
        };});
 
        // Tiered comparator -- same shape as Telegram's peerStoriesComparator.
        groups.sort((a, b) => {
            if (a.authorId === viewerId) return -1; // your own story ring always first
            if (b.authorId === viewerId) return 1;
            if (a.muted !== b.muted) return a.muted ? 1 : -1;
            if (a.hasUnseen !== b.hasUnseen) return a.hasUnseen ? -1 : 1;
            if (a.isBoosted !== b.isBoosted) return a.isBoosted ? -1 : 1;
            return new Date(b.latestAt) - new Date(a.latestAt);
        });
 
        return groups;
    }
 
    async markViewed(storyId, viewerId) {
        const story = await this.prisma.story.findUnique({ where: { id: parseInt(storyId) }, select: { userId: true, businessProfileId: true, audience: true } });
        // A story opened just before it went or was hidden: the view is neither kept nor told.
        if (!story) return;
        if (!story.businessProfileId && (await userBlocks.isBlockedBetween(this.prisma, viewerId, story.userId)
            || !(await maySeeStory(this.prisma, viewerId, story)))) return;
        await this.prisma.storyView.upsert({
            where: { storyId_viewerId: { storyId: parseInt(storyId), viewerId } },
            update: {},
            create: { storyId: parseInt(storyId), viewerId },
        });
        this.io?.to(`user_${story.userId}`).emit('story_viewed', { storyId, viewerId });
    }
 
    // Boost re-uses the EXISTING AZM ledger -- never invent a second balance.
    async boost(storyId, userId, amount) {
        const story = await this.prisma.story.findUnique({ where: { id: parseInt(storyId) } });
        if (!story) throw new Error('Story not found');
        if (story.userId !== userId) throw new Error('Only the author can boost their own story');
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid boost amount');
 
        await this.azmSpendService.debit({
            userId, amount, reason: 'STORY_BOOST', refId: storyId,
        });
        return this.prisma.story.update({
            where: { id: parseInt(storyId) },
            data: { boostAzmSpent: { increment: amount } },
        });
    }
 
    // Its author's story, or a story of a business they own. The business is
    // the one the story names now: a manager's personal posts never become
    // property of their employer. Null when the story is no longer there.
    async _ownStory(id, userId) {
        const story = await this.prisma.story.findUnique({
            where: { id },
            select: {
                id: true, userId: true, mediaUrl: true, businessProfileId: true,
                eventStartsAt: true, eventEndsAt: true,
                businessProfile: { select: { userId: true } },
            },
        });
        if (!story) return null;
        if (!Number.isInteger(userId) || (story.userId !== userId && story.businessProfile?.userId !== userId)) {
            throw new StoryError(403, 'NOT_YOUR_STORY', 'You can only do this with your own story.');
        }
        return story;
    }

    /**
     * Deletes a story for everyone: its views, reactions and figures go with it
     * (the database cascades them), and so do the copies kept in highlights,
     * which otherwise outlive a story that expired by itself. Deleting one that
     * is already gone answers { alreadyGone: true }: a lost answer or a second
     * tap is not an error.
     */
    async remove(storyId, userId) {
        const id = storyIdOf(storyId);
        const story = await this._ownStory(id, userId);
        if (!story) return { alreadyGone: true };

        // Scheduled posters have guest commitments. A plain deletion would
        // cascade through the RSVP list without sending change notices. Only
        // the venue schedule can cancel a future listing. Once open, the
        // expiry job archives attendance before releasing the guest list.
        if (story.eventStartsAt || story.eventEndsAt) {
            throw new StoryError(409, 'EVENT_SCHEDULE_REQUIRED',
                'Manage this listing in Stay events. Only upcoming events can be cancelled.');
        }

        const removed = await this.prisma.$transaction(async (tx) => {
            await tx.storyHighlightItem.deleteMany({ where: { storyId: id } });
            return tx.story.deleteMany({ where: { id } });
        });
        // The story is gone whatever happens below.
        await this.announceRemoval(story);
        void this._deleteStoryFile(story); // the answer does not wait for storage
        return { alreadyGone: removed.count === 0 };
    }

    // Everyone who could be looking at it drops it from their feed.
    async announceRemoval(story) {
        if (!this.io) return;
        try {
            const followers = story.businessProfileId
                ? await this.prisma.businessFollower.findMany({
                    where: { businessProfileId: story.businessProfileId }, select: { customerId: true },
                })
                : [];
            const people = new Set([story.userId, ...await this._getFriendIds(story.userId), ...followers.map((f) => f.customerId)]);
            for (const id of people) {
                this.io.to(`user_${id}`).emit('story_deleted', {
                    storyId: story.id, authorId: story.businessProfileId && id !== story.userId ? null : story.userId,
                });
            }
        } catch (err) {
            logger.error({ err }, '[storyService] story_deleted was not announced');
        }
    }

    /** Removes a file that was uploaded for a story that was then refused. */
    async discardUpload(mediaUrl) {
        await this._deleteStoryFile({ id: null, mediaUrl });
    }

    // The uploaded file goes too, unless something else still shows it or a
    // report about the story keeps it as evidence.
    async _deleteStoryFile(story) {
        const file = uploadedStoryFile(story.mediaUrl);
        if (!file) return;
        try {
            const mediaUrl = story.mediaUrl;
            const [otherStory, highlight, report] = await Promise.all([
                this.prisma.story.findFirst({ where: { mediaUrl }, select: { id: true } }),
                this.prisma.storyHighlightItem.findFirst({ where: { mediaUrl }, select: { id: true } }),
                this.prisma.contentReport.findFirst({
                    where: { targetType: { in: ['STORY', 'BUSINESS_STORY'] }, targetId: String(story.id) }, select: { id: true },
                }),
            ]);
            if (otherStory || highlight || report) return;
            await deleteFromCloudinary(file.publicId, file.resourceType);
        } catch (err) {
            logger.error({ err }, '[storyService] the file of a deleted story was kept');
        }
    }

    /**
     * Who has seen a story, newest first, for its owner only. The owner's own
     * look does not count, and neither side of a block is shown the other.
     */
    async viewers(storyId, userId) {
        const id = storyIdOf(storyId);
        const story = await this._ownStory(id, userId);
        if (!story) throw new StoryError(404, 'STORY_GONE', 'This story is no longer available.');

        const hidden = await userBlocks.hiddenUserIds(this.prisma, userId);
        const where = { storyId: id, viewerId: { notIn: [...new Set([story.userId, userId, ...hidden])] } };
        const [total, views, reactions] = await Promise.all([
            this.prisma.storyView.count({ where }),
            this.prisma.storyView.findMany({
                where,
                orderBy: { viewedAt: 'desc' },
                take: MAX_VIEWERS,
                select: { viewerId: true, viewedAt: true, viewer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
            }),
            this.prisma.storyReaction.findMany({ where: { storyId: id }, select: { userId: true, emoji: true } }),
        ]);
        await addTeamBadges(this.prisma, views.map((v) => v.viewer));
        const reactionOf = new Map(reactions.map((r) => [r.userId, r.emoji]));
        return {
            total,
            viewers: views.map((v) => ({ ...v.viewer, viewedAt: v.viewedAt, reaction: reactionOf.get(v.viewerId) || null })),
        };
    }
 
    // Cron target -- run every 15 min. The file goes with its story, under the
    // same rules as when the author deletes it. Returns { count }.
    async expireOldStories() {
        const over = { expiresAt: { lt: new Date() } };
        let count = 0;
        for (;;) {
            const batch = await this.prisma.story.findMany({
                where: over, select: { id: true, mediaUrl: true, eventEndsAt: true }, orderBy: { id: 'asc' }, take: EXPIRE_BATCH,
            });
            if (batch.length === 0) return { count };
            const ordinary = batch.filter(s => !s.eventEndsAt);
            const events = batch.filter(s => s.eventEndsAt);
            let removed = 0;
            if (ordinary.length) {
                removed += (await this.prisma.story.deleteMany({ where: { ...over, id: { in: ordinary.map(s => s.id) } } })).count;
                for (const story of ordinary) await this._deleteStoryFile(story);
            }
            if (events.length) {
                removed += (await require('./stayEventEntry').expire(this.prisma, events, over)).count;
                for (const story of events) await this._deleteStoryFile(story);
            }
            count += removed;
            // Nothing went although some were found: leave them to the next run.
            if (removed === 0) return { count };
        }
    }
}
 
module.exports = StoryService;
