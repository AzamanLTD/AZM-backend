'use strict';

// =============================================================================
// Featured businesses: the marketplace banner flag.
//
// The app's marketplace grid draws some businesses as full-width banners. It
// used to guess which (the highest-rated rows of the loaded page). An Azaman
// admin now decides: BusinessProfile.isFeatured, optionally until
// BusinessProfile.featuredUntil.
//
// THE READ RULE, the only one: a business is featured while isFeatured is
// true AND featuredUntil is null (no end) or later than now. Public reads
// publish only the outcome, `featured: true|false`, and leave the two stored
// columns out, so no client can read isFeatured on its own and keep showing a
// banner whose time has passed.
//
// Nothing expires the flag in the database: an expired row keeps
// isFeatured = true and simply reads as not featured. Clearing it is an admin
// action (or setting it again with a new end).
//
// One of Azaman's own testing businesses is never featured, whatever is stored.
// =============================================================================

const { audit } = require('../../utils/audit');

class FeaturedBusinessError extends Error {
    constructor(message, status, code) {
        super(message);
        this.name = 'FeaturedBusinessError';
        this.status = status;
        this.code = code;
    }
}

/** Whether a business row is featured at `now`. A row without the columns is not. */
function isFeaturedNow(profile, now = new Date()) {
    if (!profile || profile.isFeatured !== true || profile.isTesting === true) return false;
    if (profile.featuredUntil === null || profile.featuredUntil === undefined) return true;
    const until = new Date(profile.featuredUntil);
    if (Number.isNaN(until.getTime())) return false;
    return until.getTime() > now.getTime();
}

/**
 * The public view of a business row: `featured` from the read rule, and the
 * stored isFeatured / featuredUntil columns left out. Any other field is kept.
 */
function withPublicFeatured(profile, now = new Date()) {
    if (!profile || typeof profile !== 'object') return profile;
    const { isFeatured, featuredUntil, ...rest } = profile;
    return { ...rest, featured: isFeaturedNow(profile, now) };
}

/**
 * Read an admin's request body: { featured: boolean, featuredUntil?: ISO
 * date-time | null }. Turning it off ignores featuredUntil and clears it.
 * Turning it on with an end that has already passed is refused: it would
 * store a flag that never shows.
 */
function parseFeaturedRequest(body, now = new Date()) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new FeaturedBusinessError('Send { featured: true|false }.', 400, 'VALIDATION_ERROR');
    }
    if (typeof body.featured !== 'boolean') {
        throw new FeaturedBusinessError('featured must be true or false.', 400, 'VALIDATION_ERROR');
    }
    if (!body.featured) return { isFeatured: false, featuredUntil: null };

    const raw = body.featuredUntil;
    if (raw === undefined || raw === null) return { isFeatured: true, featuredUntil: null };
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
        throw new FeaturedBusinessError('featuredUntil must be an ISO date-time (e.g. 2026-12-31T23:59:00Z) or null.', 400, 'VALIDATION_ERROR');
    }
    const until = new Date(raw);
    if (Number.isNaN(until.getTime())) {
        throw new FeaturedBusinessError('featuredUntil is not a valid date-time.', 400, 'VALIDATION_ERROR');
    }
    if (until.getTime() <= now.getTime()) {
        throw new FeaturedBusinessError('featuredUntil has already passed.', 400, 'FEATURED_UNTIL_PAST');
    }
    return { isFeatured: true, featuredUntil: until };
}

/**
 * Set or clear a business's featured flag, with its audit row in the same
 * transaction: if the audit row cannot be written, nothing changes.
 */
async function setBusinessFeatured(prisma, { bizId, isFeatured, featuredUntil, actor, ipAddress, now = new Date() }) {
    return prisma.$transaction(async (tx) => {
        const before = await tx.businessProfile.findUnique({
            where: { bizId },
            select: { id: true, bizId: true, isFeatured: true, featuredUntil: true, isTesting: true },
        });
        if (!before) throw new FeaturedBusinessError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
        if (isFeatured && before.isTesting) {
            throw new FeaturedBusinessError('A testing business is never featured in the marketplace.', 409, 'TESTING_BUSINESS_NOT_FEATURED');
        }

        const after = await tx.businessProfile.update({
            where: { id: before.id },
            data: { isFeatured, featuredUntil },
            select: { id: true, bizId: true, businessName: true, isFeatured: true, featuredUntil: true },
        });

        await audit(tx, {
            actorId: actor && actor.id,
            actorName: actor && actor.username,
            action: isFeatured ? 'BUSINESS_FEATURED' : 'BUSINESS_UNFEATURED',
            targetType: 'BUSINESS_PROFILE',
            targetId: before.id,
            metadata: {
                bizId: before.bizId,
                before: { isFeatured: before.isFeatured, featuredUntil: before.featuredUntil },
                after: { isFeatured: after.isFeatured, featuredUntil: after.featuredUntil },
            },
            ipAddress: ipAddress || null,
        }, { throwOnError: true });

        return { ...after, featured: isFeaturedNow(after, now) };
    });
}

module.exports = {
    FeaturedBusinessError,
    isFeaturedNow,
    withPublicFeatured,
    parseFeaturedRequest,
    setBusinessFeatured,
};
