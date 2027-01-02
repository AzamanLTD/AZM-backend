// services/businessService.js
// =============================================================================
// AZAMAN — Business Accounts Service (2026-06-14)
//
// Pure I/O service. Manages BusinessProfile registration, lookup, search, and
// updates. Registration mints a searchable BIZ-XXXXXXXXX id. There is NO role
// flip — business ownership is determined purely by the existence of a
// BusinessProfile record, so a user can be both a regular user and an owner.
// =============================================================================

const crypto = require('crypto');
const { stayVenue } = require('./validation/stayVenue');
const { findOwnedBusiness } = require('./ownedBusiness');
const categoryAvailability = require('./businessCategoryAvailability');
const { attachCardFacts } = require('./businessCardFactsService');
const { THING, checkName } = require('./names/nameGuard');

const VALID_CATEGORIES = new Set([
    'FREELANCE_SERVICES', 'RETAIL', 'FOOD_BEVERAGE', 'TECHNOLOGY', 'REAL_ESTATE',
    'EDUCATION', 'HEALTH_WELLNESS', 'ENTERTAINMENT', 'LOGISTICS',
    'FINANCIAL_SERVICES', 'OTHER', 'HOSPITALITY', // Workstream D: Prisma-enum parity (see businessSchemas.js note)
    'FUEL' // the Fuel vertical; storable only once the enum value exists (businessCategoryAvailability.js)
]);

// Fields a business owner may self-edit after registration.
const UPDATABLE_FIELDS = new Set([
    'businessName', 'description', 'website', 'logoUrl', 'phoneNumber',
    'contactEmail', 'address', 'country', 'category', 'coverPhotoUrl',
    'adAccentColor', 'brandAccentColor', 'brandNeutralColor',
    'offerEscrowProtection', 'offeredCategories',
    // Table QR dine-in (2026-12-07): owner opt-ins, booleans only.
    'selfServiceDineIn', 'acceptsReservations',
    // Ride livery (2026-12-21): the short name printed on a generic vehicle.
    // Stored inside businessMeta (no new column); see the handler below.
    'rideLiveryName', 'stayVenue'
]);

// Ride livery name — the short text an operator's vehicles carry when the app
// paints a generic silhouette (no operator photo). Kept short because it is
// printed on a vehicle body; businessName is the fallback when it is unset.
const MAX_RIDE_LIVERY_NAME = 24;

// Owner switches stored as their own BusinessProfile columns. Only a real
// boolean is accepted: "true", 1 or null would otherwise be coerced or
// refused by the database with a 500.
const BOOLEAN_SWITCHES = new Set(['selfServiceDineIn', 'acceptsReservations']);

// WORKSTREAM D — maximum ADDITIONAL offerings a profile may declare. The
// marketplace card renders a handful of icons; 8 is a hard, truthful cap.
const MAX_OFFERED_CATEGORIES = 8;

// WORKSTREAM D — STRICT contract for the additional-offerings list.
//   • unknown categories are REJECTED (never silently filtered — this
//     field is OUR contract and a silent drop would mask a client bug);
//   • duplicate entries are deduped, first declaration order kept;
//   • the empty list is a valid state (no additional offerings);
//   • the PRIMARY category is never allowed inside the list: this field
//     means ADDITIONAL offerings, not a second place to repeat the
// Typed validation error for the register/update paths. Controllers use
// `err.statusCode` / `err.name` to map these DELIBERATELY to HTTP 400 — a
// plain message-regex classifier silently misses new validation messages
// (exactly how the primary/offering overlap error leaked out as a 500).
class ProfileValidationError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'ProfileValidationError';
        this.statusCode = 400;
        if (code) this.code = code;
    }
}

// A store's name, or the name on its vehicles, must not read as Azaman's own.
// The name it already has stays usable. `userId` is the owner, so that
// Azaman's own business may carry the name.
async function _assertNameAllowed(prisma, { name, userId, stored }) {
    const refusal = await checkName(prisma, { name, kind: THING, userId, stored });
    if (refusal) throw new ProfileValidationError(refusal.message, refusal.code);
}

// A category the code knows but the database cannot store yet (FUEL before its
// enum value is installed) is refused here with a clear 400, never sent to
// Postgres where it would fail as a 500. See businessCategoryAvailability.js.
async function _assertStorable(prisma, categories) {
    const missing = await categoryAvailability.unavailableCategories(prisma, categories.filter(Boolean));
    if (missing.length) {
        throw new ProfileValidationError(categoryAvailability.unavailableMessage(missing[0]), 'CATEGORY_NOT_AVAILABLE');
    }
}

//     primary. The caller passes the FINAL intended primary category
//     once known (final-profile validation, not key-order validation).
function _validateOfferedCategories(value, primaryCategory) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        throw new ProfileValidationError('offeredCategories must be an array of category names.');
    }
    if (value.length > MAX_OFFERED_CATEGORIES) {
        throw new ProfileValidationError(`offeredCategories must contain at most ${MAX_OFFERED_CATEGORIES} categories.`);
    }
    const deduped = [];
    for (const entry of value) {
        if (!VALID_CATEGORIES.has(entry)) {
            throw new ProfileValidationError(`offeredCategories contains an unknown category: ${entry}`);
        }
        if (!deduped.includes(entry)) deduped.push(entry);
    }
    if (primaryCategory && deduped.includes(primaryCategory)) {
        throw new ProfileValidationError(
            `offeredCategories must not repeat the primary category (${primaryCategory}); it lists only ADDITIONAL offerings.`);
    }
    return deduped;
}

// Ad appearance customization (2026-07-06): must be a 6-digit hex color
// with leading '#', or null/empty string to clear the override and fall
// back to the category-default tint.
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const BRAND_COLOUR_FIELDS = new Set(['brandAccentColor', 'brandNeutralColor']);

/**
 * Generate a BIZ-XXXXXXXXX id (literal prefix + 9 digits, first digit never
 * 0). crypto.randomInt is unbiased and unpredictable, so business IDs cannot
 * be guessed in sequence; the unique index on bizId is the final guard.
 */
const _generateBizId = () =>
    'BIZ-' + String(crypto.randomInt(100000000, 1000000000));

/** True when a Prisma create failed on the bizId unique index. */
const _isBizIdClash = (err) =>
    !!err && err.code === 'P2002' &&
    [].concat((err.meta && err.meta.target) || []).some((t) => String(t).includes('bizId'));

/**
 * Retail payment-protection capability is stored inside the existing
 * businessMeta JSON so this additive feature does not require a destructive
 * schema migration. Only the explicit boolean at this namespaced location is
 * authoritative; all other businessMeta content is preserved.
 */
// Escrow-protected wallet checkout is on for every store unless the owner
// turned it off: it is the only way an order can be paid in the app (a
// DIRECT order has no payment step). The buyer's money is held until the
// order is handed over, then released to the store.
// Never on in a testing business: no money moves there (services/testingBusiness).
const _escrowProtectionAvailable = (profile) =>
    profile?.isTesting !== true && profile?.businessMeta?.escrowProtection?.enabled !== false;

// A business profile held by an Azaman admin account is not a store: customers
// see the businesses Azaman runs only as testing ones, with their tag. (This
// replaced a list of names kept out of the marketplace.)
const ADMIN_OWN_PROFILE = Object.freeze({ isTesting: false, user: { is: { role: 'ADMIN' } } });

// The short Ride livery name, read back from businessMeta as a plain top-level
// field so the portal and the profile responses do not have to dig through the
// JSON. Unset reads as null (never an invented value, never businessName).
const _rideLiveryName = (profile) => {
    const name = profile?.businessMeta?.rideLivery?.name;
    return typeof name === 'string' && name.length ? name : null;
};

const _withEscrowProtectionCapability = (profile) => {
    if (!profile) return profile;
    return {
        ...profile,
        escrowProtectionAvailable: _escrowProtectionAvailable(profile),
        rideLiveryName: _rideLiveryName(profile)
    };
};

// =============================================================================
// 1. REGISTER BUSINESS — create the BusinessProfile (no role change).
// =============================================================================
const registerBusiness = async (prisma, {
    userId, businessName, category, description, website, logoUrl, coverPhotoUrl,
    phoneNumber, contactEmail, address, country, offeredCategories
}) => {
    if (!userId) throw new Error('userId is required.');

    // 1. If the user already owns a business profile, return it (idempotent).
    const existing = await findOwnedBusiness(prisma, userId);
    if (existing) {
        return { businessProfile: _withEscrowProtectionCapability(existing), bizId: existing.bizId, alreadyRegistered: true };
    }

    const cleanName = String(businessName || '').trim();
    if (cleanName.length < 2 || cleanName.length > 100) {
        throw new ProfileValidationError('businessName must be 2–100 chars.');
    }
    await _assertNameAllowed(prisma, { name: cleanName, userId });
    const cat = category && VALID_CATEGORIES.has(category) ? category : 'OTHER';

    // 2. Pick a bizId that is free right now. Two registrations can still
    //    draw the same free id at once, so step 3 retries on the unique index.
    const pickBizId = async () => {
        for (let attempt = 0; attempt < 8; attempt++) {
            const candidate = _generateBizId();
            const clash = await prisma.businessProfile.findUnique({ where: { bizId: candidate } });
            if (!clash) return candidate;
        }
        throw new Error('Could not generate a unique business ID. Please retry.');
    };
    let bizId = await pickBizId();

    // 3. Create the BusinessProfile. No role flip — business ownership is
    //    determined solely by the existence of this record.
    // WORKSTREAM D — STRICT: unknown categories REJECT the whole
    // registration (never a silent drop); deduped; never repeats the
    // effective primary category; [] is a valid no-offerings state.
    const offered = _validateOfferedCategories(offeredCategories, cat);
    await _assertStorable(prisma, [cat, ...offered]);
    const createData = () => ({
            userId,
            bizId,
            businessName: cleanName,
            category: cat,
            offeredCategories: [...new Set(offered)],
            description: description ? String(description).slice(0, 500) : null,
            website: website ? String(website).slice(0, 255) : null,
            logoUrl: logoUrl || null,
            coverPhotoUrl: coverPhotoUrl || null,
            phoneNumber: phoneNumber ? String(phoneNumber).slice(0, 20) : null,
            contactEmail: contactEmail ? String(contactEmail).slice(0, 100) : null,
            address: address ? String(address).slice(0, 255) : null,
            country: country ? String(country).slice(0, 2) : null
    });
    let businessProfile = null;
    for (let attempt = 0; attempt < 3 && !businessProfile; attempt++) {
        try {
            businessProfile = await prisma.businessProfile.create({ data: createData() });
        } catch (err) {
            if (!_isBizIdClash(err) || attempt === 2) throw err;
            bizId = await pickBizId();
        }
    }

    return { businessProfile: _withEscrowProtectionCapability(businessProfile), bizId };
};

// =============================================================================
// 2. GET BUSINESS PROFILE — by bizId OR userId.
// =============================================================================
const getBusinessProfile = async (prisma, { bizId, userId, businessProfileId }) => {
    if (!bizId && !userId && !businessProfileId) throw new Error('Either bizId, userId or businessProfileId is required.');
    const include = {
        user: {
            select: {
                id: true, username: true, profilePictureUrl: true,
                azamanId: true, kycStatus: true
            }
        }
    };
    // By owner: the same business every other owner lookup answers with.
    const profile = (businessProfileId || bizId)
        ? await prisma.businessProfile.findFirst({ where: businessProfileId ? { id: businessProfileId } : { bizId }, include })
        : await findOwnedBusiness(prisma, userId, { include });
    return _withEscrowProtectionCapability(profile);
};

// =============================================================================
// 3. SEARCH BUSINESSES — name / bizId / description, optional filters.
// =============================================================================
const searchBusinesses = async (prisma, { query, category, verified, limit, cursor, subcategory, priceRange, minRating, sort, viewerId, includeTesting }) => {
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);

    // A category filter the database cannot store yet matches nothing; asking
    // Postgres for it would be an error. See businessCategoryAvailability.js.
    if (category && VALID_CATEGORIES.has(category)
        && !(await categoryAvailability.isCategoryAvailable(prisma, category))) {
        return { rows: [], hasMore: false, nextCursor: null };
    }

    const where = {
        isSuspended: false, // CRITICAL: never show suspended businesses publicly
        isPausedByOwner: false, // owner-paused businesses are not discoverable (order/booking attempts are refused; search must not surface them either)
        NOT: ADMIN_OWN_PROFILE,
    };
    if (query) {
        where.OR = [
            { businessName: { contains: query, mode: 'insensitive' } },
            { bizId: { contains: query, mode: 'insensitive' } },
            { description: { contains: query, mode: 'insensitive' } }
        ];
    }
    if (category && VALID_CATEGORIES.has(category)) where.category = category;
    // Marketplace hierarchy drill-down (2026-06-24) — additive filters.
    if (subcategory) where.subcategory = subcategory;
    if (priceRange) {
        const pr = parseInt(priceRange, 10);
        if (!isNaN(pr)) where.priceRange = pr;
    }
    // `verified` alone means verified. A client that draws the "Testing" tag
    // asks for Azaman's own testing businesses beside them (includeTesting).
    if (verified === true && includeTesting === true) where.AND = [{ OR: [{ isVerified: true }, { isTesting: true }] }];
    else if (verified === true) Object.assign(where, { isVerified: true, isTesting: false });
    // averageRating is a Decimal; Prisma handles gte comparison.
    if (minRating && !isNaN(parseFloat(minRating))) {
        where.averageRating = { gte: parseFloat(minRating) };
    }

    const useTrending = sort === 'trending';
    // A testing business is never in a list that reads as praise.
    if (useTrending || where.averageRating) where.isTesting = false;
    const fetched = await prisma.businessProfile.findMany({
        where,
        take: take + 1,
        // Testing businesses come after every real one.
        orderBy: [{ isTesting: 'asc' }, useTrending ? { averageRating: 'desc' } : { totalEscrows: 'desc' }],
        include: {
            user: { select: { id: true, username: true, profilePictureUrl: true } }
        },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
    });

    // PAGE-BOUNDARY CONTRACT: hasMore and nextCursor are derived from the
    // RAW DB-ordered query result — BEFORE any display reordering (trending
    // score sort, "Show less" demotion) touches it. Display reordering then
    // applies ONLY to the actual page rows, so a suppressed or
    // score-shifted row can never cross the page boundary, the take+1
    // sentinel can never become visible, and nextCursor always points at
    // the true DB-order boundary row. Without this, a reordered boundary
    // makes consecutive pages skip or repeat rows.
    const hasMore = fetched.length > take;
    const rows = fetched.slice(0, take);
    const nextCursor = hasMore ? rows[rows.length - 1].id : null;

    if (useTrending) {
        const logger = require('../src/config/logger');
        const { discoveryScore } = require('../utils/ranking');
        rows.sort((a, b) => discoveryScore(b) - discoveryScore(a));
    }

    // B-12: attach min product price from BusinessProduct
    if (rows.length > 0) {
        const bizIds = rows.map((r) => r.id);
        const products = await prisma.businessProduct.groupBy({
            by: ['businessProfileId'],
            where: { businessProfileId: { in: bizIds }, isActive: true },
            _min: { priceUsdc: true },
        });
        const priceMap = {};
        for (const p of products) {
            priceMap[p.businessProfileId] = p._min.priceUsdc;
        }
        for (const row of rows) {
            row.minProductPrice = priceMap[row.id] ?? null;
        }
    }

    // Backend D — RANKING EFFECT: for an authenticated viewer, businesses
    // they suppressed with "Show less like this" are DEMOTED to the end of
    // the page (one batched query; relative order preserved in both
    // groups). Demotion only: the business is never removed, hidden or
    // altered — hard eligibility/suspension filters above still apply, and
    // the caller can still open the profile or follow/bookmark it freely.
    if (viewerId != null && rows.length > 0) {
        const RecommendationFeedbackService = require('./marketplace/recommendationFeedbackService');
        const svc = new RecommendationFeedbackService(prisma);
        const suppressed = await svc.getSuppressedIds(viewerId, rows.map(r => r.id));
        if (suppressed.size > 0) {
            const demoted = svc.demoteSuppressed(rows, suppressed);
            rows.length = 0;
            rows.push(...demoted);
        }
    }

    // Per-vertical place-card facts (additive `cardFacts`; omitted when unknown).
    await attachCardFacts(prisma, rows, { logger: require('../src/config/logger') });

    // Marketplace banner: `featured` from the one read rule (flag on, and no
    // end or an end still ahead); the stored columns are not published.
    const { withPublicFeatured } = require('./marketplace/featuredBusiness');
    const { withTestingTruth } = require('./testingBusiness');
    const now = new Date();
    return {
        rows: rows.map((row) => withTestingTruth(withPublicFeatured(_withEscrowProtectionCapability(row), now))),
        hasMore,
        nextCursor,
    };
};

// =============================================================================
// GET SUBCATEGORIES — public lookup for the category drill-down UI.
// Returns all active subcategories for a given parentWire, or all if omitted.
// =============================================================================
const getSubcategories = async (prisma, { parentWire } = {}) => {
    const where = { isActive: true };
    if (parentWire) where.parentWire = parentWire;
    return prisma.businessSubcategory.findMany({
        where,
        orderBy: [{ parentWire: 'asc' }, { displayOrder: 'asc' }]
    });
};

// =============================================================================
// 4. UPDATE BUSINESS PROFILE — owner-only, whitelisted fields.
// =============================================================================
// The business edited: `businessProfileId` when the caller resolved it (the
// owner's, an employer's, or the one an admin looks in on), else the
// business `userId` owns, chosen as every owner lookup chooses it
// (services/ownedBusiness: oldest by createdAt, then id). The lock used to
// take whichever of the owner's rows PostgreSQL read first.
const updateBusinessProfile = async (prisma, { businessProfileId = null, userId, updates }) => {
    // A category the database cannot store yet is refused before any lock is taken.
    await _assertStorable(prisma, [
        VALID_CATEGORIES.has(updates && updates.category) ? updates.category : null,
        ...(updates && Array.isArray(updates.offeredCategories)
            ? updates.offeredCategories.filter((c) => VALID_CATEGORIES.has(c)) : []),
    ]);
    // CONCURRENCY CONTRACT (review pass on 46d0b5d): two concurrent PATCHes
    // can each read the OLD row, each pass the final-profile validation,
    // and each commit its own column — leaving the stored profile with
    // its primary category repeated in the offerings. The read, the
    // validation and the write now run inside ONE transaction with the
    // profile row locked FOR UPDATE: the second concurrent PATCH blocks
    // on the row lock and, when it wakes up, re-reads the freshly
    // committed state and validates against THAT. Whichever order the
    // two requests serialize in, the invariant holds on every commit.
    return prisma.$transaction(async (tx) => {
        const locked = businessProfileId
            ? await tx.$queryRaw`
                SELECT id FROM "BusinessProfile"
                WHERE "id" = ${businessProfileId}
                FOR UPDATE`
            : await tx.$queryRaw`
                SELECT id FROM "BusinessProfile"
                WHERE "userId" = ${userId}
                ORDER BY "createdAt" ASC, "id" ASC
                LIMIT 1
                FOR UPDATE`;
        if (!locked || locked.length === 0) {
            throw new ProfileValidationError('No business profile found for this user.');
        }
        const profile = await tx.businessProfile.findUnique({ where: { id: locked[0].id } });
        if (!profile) throw new ProfileValidationError('No business profile found for this user.');

        const data = {};
        for (const [key, value] of Object.entries(updates || {})) {
            if (!UPDATABLE_FIELDS.has(key)) continue;
            if (key === 'category') {
                if (VALID_CATEGORIES.has(value)) data.category = value;
                continue;
            }
            if (key === 'businessName') {
                const clean = String(value || '').trim();
                if (clean.length < 2 || clean.length > 100) {
                    throw new ProfileValidationError('businessName must be 2–100 chars.');
                }
                await _assertNameAllowed(tx, { name: clean, userId: profile.userId, stored: profile.businessName });
                data.businessName = clean;
                continue;
            }
            if (key === 'adAccentColor') {
                if (value === null || value === '') {
                    data.adAccentColor = null; // explicit clear -> revert to category tint
                    continue;
                }
                if (!HEX_COLOR_RE.test(value)) {
                    throw new ProfileValidationError('adAccentColor must be a 6-digit hex color like "#FFAA00".');
                }
                data.adAccentColor = value;
                continue;
            }
            if (BRAND_COLOUR_FIELDS.has(key)) {
                // The Studio brand kit's colours. null or '' clears (back to
                // "never chosen"); anything else must be a six-digit hex and is
                // stored upper-case. There is no default colour to fall back to.
                if (value === null || value === '') {
                    data[key] = null;
                    continue;
                }
                if (typeof value !== 'string' || !HEX_COLOR_RE.test(value)) {
                    throw new ProfileValidationError(`${key} must be a 6-digit hex color like "#1E6FD9".`);
                }
                data[key] = value.toUpperCase();
                continue;
            }
            if (key === 'offeredCategories') {
                // Canonical-enum validated, deduped, capped. Unknown categories
                // 400 (this field is OUR contract — nothing silently dropped).
                // An empty array clears the offerings; that is a valid state.
                // NOTE: the primary-duplicate rule is enforced AFTER the loop
                // against the FINAL intended category, so it holds even when
                // the same request also changes `category` (key-order-proof).
                data.offeredCategories = _validateOfferedCategories(value);
                continue;
            }
            if (BOOLEAN_SWITCHES.has(key)) {
                if (typeof value !== 'boolean') {
                    throw new ProfileValidationError(`${key} must be true or false.`);
                }
                data[key] = value;
                continue;
            }
            if (key === 'offerEscrowProtection') {
                if (typeof value !== 'boolean') {
                    throw new ProfileValidationError('offerEscrowProtection must be a boolean.');
                }
                // Chain from data.businessMeta so a PATCH that also sets another
                // businessMeta-backed field (e.g. rideLiveryName) keeps both.
                const base = (data.businessMeta && typeof data.businessMeta === 'object')
                    ? data.businessMeta
                    : (profile.businessMeta && typeof profile.businessMeta === 'object' ? profile.businessMeta : {});
                data.businessMeta = {
                    ...base,
                    escrowProtection: {
                        ...(base.escrowProtection && typeof base.escrowProtection === 'object'
                            ? base.escrowProtection
                            : {}),
                        enabled: value
                    }
                };
                continue;
            }
            if (key === 'stayVenue') {
                if (profile.userId !== userId || profile.category !== 'HOSPITALITY') {
                    throw new ProfileValidationError('Only the hotel owner can update venue settings.');
                }
                const parsed = stayVenue.safeParse(value);
                if (!parsed.success) throw new ProfileValidationError('Invalid venue settings.');
                const base = data.businessMeta ?? profile.businessMeta ?? {};
                if (typeof base !== 'object' || Array.isArray(base)) {
                    throw new ProfileValidationError('Existing business settings could not be read.');
                }
                data.businessMeta = { ...base, stayVenue: parsed.data };
                continue;
            }
            if (key === 'rideLiveryName') {
                // The short name printed on a generic Ride vehicle. Stored at
                // businessMeta.rideLivery.name (no new column). null or '' (or
                // whitespace) clears it back to "unset"; businessName is then the
                // printed fallback. Anything else must be a short string.
                const base = (data.businessMeta && typeof data.businessMeta === 'object')
                    ? data.businessMeta
                    : (profile.businessMeta && typeof profile.businessMeta === 'object' ? profile.businessMeta : {});
                let clean;
                if (value === null) {
                    clean = '';
                } else if (typeof value === 'string') {
                    clean = value.trim();
                } else {
                    throw new ProfileValidationError('rideLiveryName must be a string, or null to clear it.');
                }
                if (clean.length > MAX_RIDE_LIVERY_NAME) {
                    throw new ProfileValidationError(`rideLiveryName must be at most ${MAX_RIDE_LIVERY_NAME} characters.`);
                }
                await _assertNameAllowed(tx, { name: clean, userId: profile.userId, stored: _rideLiveryName(profile) });
                const rideLivery = { ...(base.rideLivery && typeof base.rideLivery === 'object' ? base.rideLivery : {}) };
                if (clean.length) rideLivery.name = clean;
                else delete rideLivery.name;
                const nextMeta = { ...base };
                if (Object.keys(rideLivery).length) nextMeta.rideLivery = rideLivery;
                else delete nextMeta.rideLivery;
                data.businessMeta = nextMeta;
                continue;
            }
            data[key] = value;
        }

        if (Object.keys(data).length === 0) {
            throw new ProfileValidationError('No valid fields to update.');
        }

        // WORKSTREAM D — FINAL-PROFILE validation: the FINAL offered list must
        // not repeat the FINAL primary category — checked on EVERY PATCH, not
        // only when this request happens to submit offerings. A PATCH that
        // changes ONLY the primary category to a value already sitting in the
        // stored offerings must be rejected too, otherwise the update would
        // silently produce a profile whose own category is listed as an
        // "additional" offering. Deliberately AFTER the key loop so the check
        // is independent of JSON key order (category-then-offerings and
        // offerings-then-category behave identically). Omission preserves the
        // existing list; explicit null already resolved to [] above.
        const finalCategory = data.category ?? profile.category;
        if (finalCategory !== 'HOSPITALITY' && data.businessMeta?.stayVenue && Object.hasOwn(updates, 'stayVenue')) {
            throw new ProfileValidationError('A venue requires a hotel profile.');
        }
        const finalOfferings = data.offeredCategories !== undefined
            ? data.offeredCategories
            : (profile.offeredCategories || []);
        if (finalOfferings.includes(finalCategory)) {
            throw new ProfileValidationError(
                `offeredCategories must not repeat the primary category (${finalCategory}); it lists only ADDITIONAL offerings.`);
        }

        // PRE-EXISTING DEFECT FIX (Workstream D, found by the first real-Postgres
        // proof of this path): `where: { userId }` was NEVER a valid Prisma unique
        // selector (userId is indexed, not unique), so every real PATCH /profile
        // call 500'd at client validation — the mock-prisma suites could not see
        // it. The profile row is already resolved above; target its primary key.

        const updated = await tx.businessProfile.update({ where: { id: profile.id }, data });
        return _withEscrowProtectionCapability(updated);
    });
};

module.exports = {
    ProfileValidationError,
    registerBusiness,
    getBusinessProfile,
    searchBusinesses,
    getSubcategories,
    updateBusinessProfile,
    VALID_CATEGORIES
};
