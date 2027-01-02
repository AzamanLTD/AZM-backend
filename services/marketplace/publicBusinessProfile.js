// services/marketplace/publicBusinessProfile.js
// =============================================================================
// What anyone may read about a business: GET /api/business/:bizId, and each
// result of GET /api/business/search.
//
// The profile row carries money (totalVolume, stakeBalance), verification
// detail (kybStatus, suspendReason, moolrePaymentId) and the owner's account
// (user id, Azaman id, KYC state). None of that is public. This module names
// the public fields, and a field that is not named here is never sent, so a
// column added to the table later stays private until someone adds it here.
//
// Trade volume and money figures are not shown on any public profile (owner
// decision, 14 Dec 2026).
// =============================================================================
'use strict';

const { publicStayVenue } = require('../validation/stayVenue');
const { withTestingTruth } = require('../testingBusiness');

/** The public part of a business's extra settings (showcase photos, no-show policy). */
function toPublicBusinessMeta(meta, category) {
    if (!meta || typeof meta !== 'object') return null;
    const publicMeta = {};
    if (category === 'HOSPITALITY') {
        const venue = publicStayVenue(meta.stayVenue);
        if (venue) publicMeta.stayVenue = venue;
    }
    if (Array.isArray(meta.showcaseUrls)) {
        publicMeta.showcaseUrls = meta.showcaseUrls.filter((url) => typeof url === 'string').slice(0, 20);
    }
    if (meta.rideLivery && typeof meta.rideLivery === 'object' && typeof meta.rideLivery.name === 'string' && meta.rideLivery.name.length) {
        publicMeta.rideLivery = { name: meta.rideLivery.name };
    }
    if (meta.penaltyPolicy && typeof meta.penaltyPolicy === 'object') {
        const penaltyPct = Number(meta.penaltyPolicy.penaltyPct);
        const gracePeriodMins = Number(meta.penaltyPolicy.gracePeriodMins);
        if (Number.isFinite(penaltyPct) || Number.isFinite(gracePeriodMins)) {
            publicMeta.penaltyPolicy = {
                ...(Number.isFinite(penaltyPct) ? { penaltyPct } : {}),
                ...(Number.isFinite(gracePeriodMins) ? { gracePeriodMins } : {}),
            };
        }
    }
    return Object.keys(publicMeta).length ? publicMeta : null;
}

// Plain columns copied as they are when the row has them.
const PUBLIC_FIELDS = [
    // One of Azaman's own testing businesses: shown with a "Testing" tag.
    'isTesting',
    'id', 'bizId', 'businessName', 'category', 'subcategory', 'offeredCategories',
    'description', 'website', 'logoUrl', 'coverPhotoUrl', 'adAccentColor', 'brandAccentColor', 'brandNeutralColor',
    'priceRange', 'amenities', 'cuisineTypes',
    // Contact details the owner publishes on the storefront.
    'phoneNumber', 'contactEmail', 'address', 'country',
    // Verification as a yes/no, and the owner's own pause switch.
    'isVerified', 'isPausedByOwner',
    // Counts and the average, never money.
    'totalEscrows', 'completedEscrows', 'averageRating', 'reviewCount',
    // Member since.
    'createdAt',
    // Already reduced to booleans / a public outcome by the read helpers.
    'featured', 'selfServiceDineIn', 'acceptsReservations', 'storyState',
];

/**
 * @param {object|null} row  a business profile (with its `user`) after
 *   withPublicFeatured / withPublicDineInSwitches / attachStoryState
 * @returns {object|null} only the public fields. The owner appears by
 *   username and photo, as on any profile, with no id and no KYC state.
 */
function toPublicBusinessProfile(row) {
    if (!row || typeof row !== 'object') return row;
    row = withTestingTruth(row);
    const out = {};
    for (const key of PUBLIC_FIELDS) {
        if (row[key] !== undefined) out[key] = row[key];
    }
    out.businessMeta = toPublicBusinessMeta(row.businessMeta, row.category);
    if (row.user && typeof row.user === 'object') {
        out.user = { username: row.user.username, profilePictureUrl: row.user.profilePictureUrl };
    }
    return out;
}

/**
 * One result of the public search: the public profile with the facts the
 * search adds for its card. The email address is left out: it is shown on the
 * store's own page, and a list of every store's address is only of use to
 * someone collecting them. The phone number stays, because a ride operator's
 * card has a call button.
 *
 * @param {object|null} row  a result of businessService.searchBusinesses
 */
function toPublicBusinessCard(row) {
    if (!row || typeof row !== 'object') return row;
    const { contactEmail, ...out } = toPublicBusinessProfile(row);
    if (row.minProductPrice !== undefined) out.minProductPrice = row.minProductPrice;
    if (row.cardFacts !== undefined) out.cardFacts = row.cardFacts;
    return out;
}

module.exports = { toPublicBusinessProfile, toPublicBusinessCard, toPublicBusinessMeta, PUBLIC_FIELDS };
