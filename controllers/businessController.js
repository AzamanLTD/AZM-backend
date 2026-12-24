// controllers/businessController.js
// =============================================================================
// AZAMAN — BUSINESS ACCOUNTS CONTROLLER (2026-06-14)
//
// HTTP layer for business registration, lookup, search, and profile updates.
// Mirrors the conventions in ticketController.js / friendController.js:
//   prisma = req.app.get('prisma'); userId = req.user.id;
//   success → { success: true, ... }; error → { success: false, message }.
// =============================================================================

const logger = require('../src/config/logger');
const businessService = require('../services/businessService');
const { attachStoryState } = require('../services/marketplace/businessStoryStateService');
const { withPublicFeatured } = require('../services/marketplace/featuredBusiness');
const { withPublicDineInSwitches } = require('../services/marketplace/dineInSwitches');
const { toPublicBusinessProfile, toPublicBusinessCard } = require('../services/marketplace/publicBusinessProfile');
const storefrontRenderService = require('../services/storefrontRenderService');

// =============================================================================
// 1. POST /api/business/register — register the calling user as a business.
// =============================================================================
exports.registerBusiness = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const {
            businessName, category, description, website,
            phoneNumber, contactEmail, address, country, logoUrl, coverPhotoUrl,
            offeredCategories
        } = req.body;

        const cleanName = String(businessName || '').trim();
        if (cleanName.length < 2 || cleanName.length > 100) {
            return res.status(400).json({ success: false, message: 'businessName must be 2–100 chars.' });
        }
        if (category && !businessService.VALID_CATEGORIES.has(category)) {
            return res.status(400).json({
                success: false,
                message: `category must be one of: ${[...businessService.VALID_CATEGORIES].join(', ')}`
            });
        }
        if (description && String(description).length > 500) {
            return res.status(400).json({ success: false, message: 'description must be max 500 chars.' });
        }

        const result = await businessService.registerBusiness(prisma, {
            userId,
            businessName: cleanName,
            category: category || 'OTHER',
            offeredCategories: Array.isArray(offeredCategories) ? offeredCategories : [],
            description, website, logoUrl, coverPhotoUrl,
            phoneNumber, contactEmail, address, country
        });

        return res.status(201).json({
            success: true,
            businessProfile: result.businessProfile,
            alreadyRegistered: !!result.alreadyRegistered
        });
    } catch (err) {
        logger.error({ err: err }, '[registerBusiness] error');
        // Typed validation failures (e.g. the primary category repeated in
        // offeredCategories, a cross-field rule the Zod edge schema cannot
        // express) are client errors: 400, nothing created. Anything else
        // is a genuine unexpected failure and stays 500.
        const isTypedValidation = err && (err.statusCode === 400 || err.name === 'ProfileValidationError');
        return res.status(isTypedValidation ? 400 : 500).json({
            success: false, ...(isTypedValidation && err.code ? { code: err.code } : {}), message: err.message,
        });
    }
};

// =============================================================================
// 2. GET /api/business/:bizId — PUBLIC lookup by BIZ id.
// =============================================================================
exports.getBusinessByBizId = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId } = req.params;
        const business = await businessService.getBusinessProfile(prisma, { bizId });
        if (!business) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }
        if (business.isSuspended) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }
        // Backend B (storefront hero avatar): the storefront profile surface
        // draws the SAME authoritative story ring as the listing cards, from
        // the SAME single story authority — one business, one attach call.
        // optionalAuth resolves the viewer when a valid token is present
        // (personalising hasUnseenStory); anonymous callers get the public
        // shape with hasUnseenStory: null. Additive: no existing field
        // changes; privacy is unchanged (booleans + one timestamp only).
        await attachStoryState(prisma, [business], req.user ? req.user.id : null);
        // Marketplace banner: the public `featured` outcome, not the stored
        // columns (services/marketplace/featuredBusiness).
        // Table QR dine-in: whether the app offers table scanning and Book
        // for this store. Always booleans (false when not switched on).
        return res.status(200).json({ success: true, business: toPublicBusinessProfile(withPublicDineInSwitches(withPublicFeatured(business))) });
    } catch (err) {
        logger.error({ err: err }, '[getBusinessByBizId] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// GET /api/business/:bizId/experience — PUBLIC.
//
// Which vertical experience the app opens this store into:
//   { success, bizId, vertical, source: 'merchant' | 'category', options }
// vertical is a BusinessCategory value; source says whether the business
// chose it or it is the business's category (services/marketplace/
// merchantExperience). A suspended or unknown business is 404, as the menu.
// =============================================================================
exports.getPublicExperience = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { PROFILE_SELECT, resolveExperience } = require('../services/marketplace/merchantExperience');
        const business = await prisma.businessProfile.findUnique({
            where: { bizId: req.params.bizId },
            select: { ...PROFILE_SELECT, bizId: true, isSuspended: true },
        });
        if (!business || business.isSuspended) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }
        return res.status(200).json({ success: true, bizId: business.bizId, ...resolveExperience(business) });
    } catch (err) {
        // PUBLIC: logged, and a generic answer; no database text goes out.
        logger.error({ err }, '[getPublicExperience] error');
        return res.status(500).json({ success: false, message: 'We could not load this store. Try again.' });
    }
};

// =============================================================================
// 3. GET /api/business/search — PUBLIC search.
// =============================================================================
exports.searchBusinesses = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { q, category, verified, limit, cursor, subcategory, priceRange, minRating, sort } = req.query;
        const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);

        const rows = await businessService.searchBusinesses(prisma, {
            query: q ? String(q).trim() : null,
            category: category || null,
            verified: verified === 'true',
            limit: take,
            cursor: cursor || null,
            subcategory: subcategory || null,
            priceRange: priceRange || null,
            minRating: minRating || null,
            sort: sort || null,
            // Backend D: per-viewer "Show less" demotion. The search route
            // resolves the viewer through optionalAuth; null when anonymous.
            viewerId: req.user ? req.user.id : null,
            includeTesting: req.query.includeTesting === 'true',
        });

        // searchBusinesses now derives hasMore/nextCursor from the RAW
        // DB-ordered page boundary (before trending/show-less display
        // reordering) and returns exactly the page rows — the take+1
        // sentinel is never visible and the cursor is always the true
        // DB-order boundary row.
        const { rows: businesses, hasMore, nextCursor } = rows;

        // Backend B: authoritative active/unseen story state for the ring —
        // attached only from the Story/StoryView authorities (additive
        // `storyState` block; anonymous viewers get hasUnseenStory: null).
        const viewerId = req.user ? req.user.id : null;
        await attachStoryState(prisma, businesses, viewerId);

        // PUBLIC: only the named public fields, never the stored row.
        return res.status(200).json({ success: true, businesses: businesses.map(toPublicBusinessCard), hasMore, nextCursor });
    } catch (err) {
        logger.error({ err: err }, '[searchBusinesses] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 4. PATCH /api/business/profile — owner updates whitelisted fields.
// =============================================================================
exports.updateBusinessProfile = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        // The owner, or staff with settings.manage, edit the business profile
        // (services/businessActor): the business the actor acts for, by its id.
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: ['settings.manage'] });
        if (!actor) return res.status(403).json({ success: false, message: 'You do not have permission to edit this business.' });
        const updates = req.body || {};
        const businessProfile = await businessService.updateBusinessProfile(prisma, {
            businessProfileId: actor.businessProfileId,
            userId: actor.ownerUserId,
            updates,
        });

        // The public storefront response is cached and includes the merchant's
        // escrow-protection capability, the store's brand colours, its name and
        // its logo. Invalidate only when one of those changes so customers see
        // the merchant's current choice immediately.
        const has = (k) => Object.prototype.hasOwnProperty.call(updates, k);
        const RENDERED_FIELDS = ['offerEscrowProtection', 'brandAccentColor', 'brandNeutralColor', 'logoUrl', 'businessName'];
        if (RENDERED_FIELDS.some(has)) {
            await storefrontRenderService.invalidateCache(businessProfile.id);
        }

        return res.status(200).json({ success: true, businessProfile });
    } catch (err) {
        logger.error({ err: err }, '[updateBusinessProfile] error');
        // Deliberate validation mapping: the service throws typed
        // ProfileValidationErrors (statusCode 400) for every invalid PATCH,
        // including the primary/offering overlap introduced with the
        // serialized concurrency fix — a message-regex alone missed it and
        // a valid-but-conflicting request surfaced as HTTP 500. The legacy
        // regex stays only for backwards compatibility with errors that
        // reach this handler as plain Error objects; anything else is a
        // genuine unexpected failure and remains 500.
        const isTypedValidation = err && (err.statusCode === 400 || err.name === 'ProfileValidationError');
        const code = isTypedValidation
            || /no business profile|no valid fields|must be/i.test(err.message)
            ? 400 : 500;
        return res.status(code).json({ success: false, ...(isTypedValidation && err.code ? { code: err.code } : {}), message: err.message });
    }
};

// =============================================================================
// 5. GET /api/business/me — calling user's own business profile.
// =============================================================================
// The business the caller works for: their own, or — for staff — their
// employer's (ACTIVE employment; services/businessActor). Staff used to get
// 404 here, so the business portal sent every employee to sign-up. `access`
// says who the caller is to the business; staff do not receive the owner's
// personal account details.
exports.getMyBusiness = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req);
        if (!actor) {
            return res.status(404).json({ success: false, message: 'You have no business profile.' });
        }
        const business = await businessService.getBusinessProfile(prisma, { businessProfileId: actor.businessProfileId });
        if (!business) {
            return res.status(404).json({ success: false, message: 'You have no business profile.' });
        }
        if (!actor.isOwner && business.user) {
            business.user = { username: business.user.username || null };
        }
        return res.status(200).json({
            success: true,
            business,
            access: { isOwner: actor.isOwner, permissions: actor.permissions },
        });
    } catch (err) {
        logger.error({ err: err }, '[getMyBusiness] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 6. GET /api/business/subcategories?parentWire=FOOD_BEVERAGE
// Public — returns all active subcategories for a given parent.
// =============================================================================
exports.getSubcategories = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { parentWire } = req.query;
        const subcategories = await businessService.getSubcategories(prisma, {
            parentWire: parentWire || null
        });
        return res.status(200).json({ success: true, subcategories });
    } catch (err) {
        logger.error({ err: err }, '[getSubcategories] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// B-13: TRANSIT VEHICLE MANAGEMENT
// =============================================================================

// GET /api/business/vehicles — list the business owner's fleet
exports.listVehicles = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.fleet.view', 'transit.fleet.manage'], { id: true });
        if (!profile) return res.status(404).json({ success: false, message: 'No business profile.' });

        const vehicles = await prisma.transitVehicle.findMany({
            where: { businessProfileId: profile.id },
            orderBy: { createdAt: 'desc' }
        });

        return res.status(200).json({ success: true, vehicles });
    } catch (err) {
        logger.error({ err: err }, '[listVehicles] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// POST /api/business/vehicles — add a vehicle to the fleet
exports.createVehicle = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.fleet.manage'], { id: true, isSuspended: true });
        if (!profile) return res.status(404).json({ success: false, message: 'No business profile.' });
        if (profile.isSuspended) return res.status(403).json({ success: false, message: 'Business is suspended.' });

        const { type, make, model, year, color, licensePlate, capacity, imageUrl, driverName, driverPhone, driverPhotoUrl, metadata } = req.body;

        if (!type) return res.status(400).json({ success: false, message: 'type is required (CAR, VAN, TRUCK, MOTORCYCLE, BICYCLE, SCOOTER).' });

        const vehicle = await prisma.transitVehicle.create({
            data: {
                businessProfileId: profile.id,
                type: String(type).toUpperCase(),
                make: make || null,
                model: model || null,
                year: year ? parseInt(year, 10) : null,
                color: color || null,
                licensePlate: licensePlate || null,
                capacity: typeof capacity === 'number' ? capacity : 4,
                imageUrl: imageUrl || null,
                isActive: true,
                driverName: driverName || null,
                driverPhone: driverPhone || null,
                driverPhotoUrl: driverPhotoUrl || null,
                metadata: metadata || null
            }
        });

        return res.status(201).json({ success: true, vehicle });
    } catch (err) {
        logger.error({ err: err }, '[createVehicle] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// PATCH /api/business/vehicles/:vehicleId — update vehicle details
exports.updateVehicle = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.fleet.manage'], { id: true });
        if (!profile) return res.status(404).json({ success: false, message: 'No business profile.' });

        const { vehicleId } = req.params;
        const existing = await prisma.transitVehicle.findUnique({
            where: { id: vehicleId },
            select: { id: true, businessProfileId: true }
        });
        if (!existing || existing.businessProfileId !== profile.id) {
            return res.status(404).json({ success: false, message: 'Vehicle not found.' });
        }

        const { type, make, model, year, color, licensePlate, capacity, imageUrl, isActive, driverName, driverPhone, driverPhotoUrl, metadata } = req.body;

        const data = {};
        if (type !== undefined) data.type = String(type).toUpperCase();
        if (make !== undefined) data.make = make;
        if (model !== undefined) data.model = model;
        if (year !== undefined) data.year = parseInt(year, 10);
        if (color !== undefined) data.color = color;
        if (licensePlate !== undefined) data.licensePlate = licensePlate;
        if (capacity !== undefined) data.capacity = capacity;
        if (imageUrl !== undefined) data.imageUrl = imageUrl;
        if (isActive !== undefined) data.isActive = isActive;
        if (driverName !== undefined) data.driverName = driverName;
        if (driverPhone !== undefined) data.driverPhone = driverPhone;
        if (driverPhotoUrl !== undefined) data.driverPhotoUrl = driverPhotoUrl;
        if (metadata !== undefined) data.metadata = metadata;

        const vehicle = await prisma.transitVehicle.update({
            where: { id: vehicleId },
            data
        });

        return res.status(200).json({ success: true, vehicle });
    } catch (err) {
        logger.error({ err: err }, '[updateVehicle] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// DELETE /api/business/vehicles/:vehicleId — remove a vehicle from the fleet
exports.deleteVehicle = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        // The owner, or staff holding the right (services/businessActor).
        const profile = await require('../services/businessActor').actorProfile(prisma, req, ['transit.fleet.manage'], { id: true });
        if (!profile) return res.status(404).json({ success: false, message: 'No business profile.' });

        const { vehicleId } = req.params;
        const existing = await prisma.transitVehicle.findUnique({
            where: { id: vehicleId },
            select: { id: true, businessProfileId: true }
        });
        if (!existing || existing.businessProfileId !== profile.id) {
            return res.status(404).json({ success: false, message: 'Vehicle not found.' });
        }

        await prisma.transitVehicle.update({
            where: { id: vehicleId },
            data: { isActive: false }
        });

        return res.status(200).json({ success: true, message: 'Vehicle deactivated.' });
    } catch (err) {
        logger.error({ err: err }, '[deleteVehicle] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};
