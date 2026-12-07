'use strict';

// =============================================================================
// Merchant experience: which vertical experience the app opens a store into
// (restaurant menu book and order tray, retail shelf, hotel stay, ...).
//
// The vertical is a BusinessCategory value, the same list the business's
// `category` and `offeredCategories` use. The app used to infer it from the
// category alone. Now:
//
//   • source 'merchant': the business chose it (businessMeta.experienceVertical),
//     and it is still the business's primary category or one of its declared
//     offeredCategories;
//   • source 'category': no choice was made (or the choice is no longer one of
//     the business's categories), so the vertical is the business's category.
//
// The choice is limited to the business's own categories so a store cannot
// open into an experience it has declared nothing for (a restaurant into a
// hotel stay with no rooms). A choice that stops matching (the owner later
// removes that offering) reads as 'category' again rather than as a stale
// merchant choice; it is not deleted, and it applies again if the offering
// comes back.
//
// `options` carries only settings that already exist on the business, by
// name, never inferred:
//   • escrowProtectionAvailable — businessMeta.escrowProtection.enabled !== false
//     (the same rule as the profile's escrowProtectionAvailable);
//   • pausedByOwner — BusinessProfile.isPausedByOwner (new orders and bookings
//     are refused while true).
// There are no restaurant service-mode settings (dine-in / takeaway /
// delivery) in the data, so none are published.
//
// The choice is written by one statement that merges the key into
// businessMeta, guarded by the business's categories in the same statement,
// so a concurrent write to another businessMeta key is not lost and a
// concurrent category change cannot slip an undeclared vertical in.
// =============================================================================

const { Prisma } = require('@prisma/client');
const { VALID_CATEGORIES } = require('../businessService');

const META_KEY = 'experienceVertical';
const SOURCES = Object.freeze({ MERCHANT: 'merchant', CATEGORY: 'category' });

class MerchantExperienceError extends Error {
    constructor(message, status = 400, code = 'EXPERIENCE_VERTICAL_INVALID') {
        super(message);
        this.name = 'MerchantExperienceError';
        this.status = status;
        this.code = code;
    }
}

const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/** The categories a business may open into: its primary category and its declared offerings. */
function declaredVerticals(profile) {
    const out = [];
    if (profile && VALID_CATEGORIES.has(profile.category)) out.push(profile.category);
    for (const c of (profile && Array.isArray(profile.offeredCategories) ? profile.offeredCategories : [])) {
        if (VALID_CATEGORIES.has(c) && !out.includes(c)) out.push(c);
    }
    return out;
}

/** The whitelisted settings, read from what the business already stores. */
function experienceOptions(profile) {
    const meta = plainObject(profile && profile.businessMeta) || {};
    const escrow = plainObject(meta.escrowProtection);
    return {
        escrowProtectionAvailable: !(escrow && escrow.enabled === false),
        pausedByOwner: typeof (profile && profile.isPausedByOwner) === 'boolean' ? profile.isPausedByOwner : null,
    };
}

/**
 * { vertical, source, options } for a business row (needs category,
 * offeredCategories, businessMeta, isPausedByOwner). A row whose category is
 * not a known value has no vertical: vertical and source are null.
 */
function resolveExperience(profile) {
    const options = experienceOptions(profile);
    const meta = plainObject(profile && profile.businessMeta) || {};
    const chosen = meta[META_KEY];
    if (typeof chosen === 'string' && declaredVerticals(profile).includes(chosen)) {
        return { vertical: chosen, source: SOURCES.MERCHANT, options };
    }
    if (profile && VALID_CATEGORIES.has(profile.category)) {
        return { vertical: profile.category, source: SOURCES.CATEGORY, options };
    }
    return { vertical: null, source: null, options };
}

/**
 * Read the owner's request: { vertical: <BusinessCategory> } to choose, or
 * { vertical: null } to go back to the category. Anything else is refused.
 */
function parseVerticalRequest(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.prototype.hasOwnProperty.call(body, 'vertical')) {
        throw new MerchantExperienceError('Send { vertical: <category> } or { vertical: null }.');
    }
    const unknown = Object.keys(body).filter((k) => k !== 'vertical');
    if (unknown.length) throw new MerchantExperienceError(`Unknown field: ${unknown.slice(0, 3).join(', ')}.`);
    const { vertical } = body;
    if (vertical === null) return null;
    if (typeof vertical !== 'string' || !VALID_CATEGORIES.has(vertical)) {
        throw new MerchantExperienceError(`vertical must be one of: ${[...VALID_CATEGORIES].join(', ')}, or null.`);
    }
    return vertical;
}

const PROFILE_SELECT = { id: true, category: true, offeredCategories: true, businessMeta: true, isPausedByOwner: true };

async function explainMiss(prisma, businessProfileId, vertical) {
    const row = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: PROFILE_SELECT });
    if (!row) throw new MerchantExperienceError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
    if (row.businessMeta !== null && !plainObject(row.businessMeta)) {
        throw new MerchantExperienceError("This business's settings are in a shape that cannot be changed here.", 409, 'BUSINESS_META_NOT_OBJECT');
    }
    if (vertical !== null && !declaredVerticals(row).includes(vertical)) {
        throw new MerchantExperienceError(
            `${vertical} is not one of this business's categories (${declaredVerticals(row).join(', ') || 'none'}). Add it as an offering first.`,
            400,
            'EXPERIENCE_VERTICAL_NOT_OFFERED',
        );
    }
    return row;
}

/**
 * Choose the vertical (or clear the choice with null). Returns the resolved
 * experience after the write.
 */
async function saveExperienceVertical(prisma, businessProfileId, vertical) {
    let changed;
    if (vertical === null) {
        changed = await prisma.$executeRaw(Prisma.sql`
            UPDATE "BusinessProfile"
               SET "businessMeta" = "businessMeta" - ${META_KEY}::text,
                   "updatedAt" = NOW()
             WHERE "id" = ${businessProfileId}
               AND jsonb_typeof("businessMeta") = 'object'`);
        // No businessMeta object at all: there was no choice to clear.
    } else {
        changed = await prisma.$executeRaw(Prisma.sql`
            UPDATE "BusinessProfile"
               SET "businessMeta" = COALESCE(NULLIF("businessMeta", 'null'::jsonb), '{}'::jsonb) || jsonb_build_object(${META_KEY}::text, ${vertical}::text),
                   "updatedAt" = NOW()
             WHERE "id" = ${businessProfileId}
               AND ("businessMeta" IS NULL OR jsonb_typeof("businessMeta") IN ('object', 'null'))
               AND ("category"::text = ${vertical}::text OR ${vertical}::text = ANY("offeredCategories"::text[]))`);
    }
    if (changed !== 1) {
        await explainMiss(prisma, businessProfileId, vertical);
    }
    const row = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: PROFILE_SELECT });
    if (!row) throw new MerchantExperienceError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
    return resolveExperience(row);
}

module.exports = {
    META_KEY,
    SOURCES,
    PROFILE_SELECT,
    MerchantExperienceError,
    declaredVerticals,
    experienceOptions,
    resolveExperience,
    parseVerticalRequest,
    saveExperienceVertical,
};
