// controllers/catalogSectionController.js
// CATALOG SECTIONS — Menu/product grouping (2026-06-24)
// Owner-facing: CRUD for their own catalog sections.
// Public-facing: GET sections + products for a business profile.

const logger = require('../src/config/logger');
const priceService = require('../services/businessPriceService');
const { shelfVisibleWhere, publicStockFields, restockFor } = require('../services/productStockDisplay');
const { normalizeWindowValue } = require('../services/menuAvailabilityService');
const sectionBranch = require('../services/catalogSectionBranch');

// ── Owner: create section ─────────────────────────────────────────────────────
/**
 * Resolve which BusinessProfile a write should target.
 * - Normal users: always their own profile (unchanged behavior/security).
 * - ADMIN role only: may pass an explicit `businessProfileId` in the body to
 *   fill the catalogue of one of Azaman's own testing businesses. For any
 *   other business an admin only looks (services/businessActor).
 */
async function _resolveTargetProfile(prisma, req) {
    if (req.user.role === 'ADMIN' && req.body.businessProfileId) {
        const profile = await prisma.businessProfile.findUnique({ where: { id: String(req.body.businessProfileId) } });
        if (!profile) return null;
        const { resolveAdminNamedBusiness, ADMIN_LOOK_ONLY } = require('../services/businessActor');
        if (!(await resolveAdminNamedBusiness(prisma, req, profile.id, { anyOf: SECTION_WORK }))) {
            throw Object.assign(new Error(ADMIN_LOOK_ONLY), { status: 403, code: 'ADMIN_IMPERSONATION_FORBIDDEN' });
        }
        return profile;
    }
    const { actorProfile } = require('../services/businessActor');
    return actorProfile(prisma, req, SECTION_WORK);
}
// The business the caller acts for (services/businessActor): menu or retail
// rights, as for products.
const SECTION_READ = ['restaurant.menu.view', 'restaurant.menu.manage', 'retail.view', 'retail.manage'];
const SECTION_WORK = ['restaurant.menu.manage', 'retail.manage'];
const _actorProfile = (prisma, req, anyOf) => require('../services/businessActor').actorProfile(prisma, req, anyOf);

exports.createSection = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await _resolveTargetProfile(prisma, req);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const { name, description, displayOrder, availableFrom, availableTo, imageUrl, locationId } = req.body;
        if (!name || !String(name).trim())
            return res.status(400).json({ success: false, message: 'Section name is required.' });
        // Serving times are enforced at order time, so they must be readable.
        const fromCheck = normalizeWindowValue(availableFrom);
        const toCheck = normalizeWindowValue(availableTo);
        const windowError = fromCheck.error || toCheck.error;
        if (windowError) return res.status(400).json({ success: false, code: 'INVALID_SERVING_TIME', message: windowError });

        const branchId = await sectionBranch.ownBranch(prisma, profile.id, locationId);
        const section = await prisma.catalogSection.create({
            data: {
                businessProfileId: profile.id,
                name:              String(name).trim().slice(0, 100),
                description:       description ? String(description).trim().slice(0, 300) : null,
                displayOrder:      parseInt(displayOrder, 10) || 0,
                availableFrom:     fromCheck.value ?? null,
                availableTo:       toCheck.value ?? null,
                imageUrl:          imageUrl      || null,
                locationId:        branchId,
            },
        });
        return res.status(201).json({ success: true, section });
    } catch (err) {
        if (err.status === 403) return res.status(403).json({ success: false, code: err.code, message: err.message });
        if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        logger.error({ err: err }, '[createSection]');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── Owner: list own sections ───────────────────────────────────────────────────
exports.listMySections = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await _actorProfile(prisma, req, SECTION_READ);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const sections = await prisma.catalogSection.findMany({
            where:   { businessProfileId: profile.id, isActive: true },
            orderBy: { displayOrder: 'asc' },
            include: {
                products: {
                    where:   { isActive: true, isAvailable: true },
                    orderBy: { totalOrders: 'desc' },
                },
            },
        });
        return res.status(200).json({ success: true, sections });
    } catch (err) {
        logger.error({ err: err }, '[listMySections]');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── Owner: update section ─────────────────────────────────────────────────────
exports.updateSection = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await _actorProfile(prisma, req, SECTION_WORK);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const { sectionId } = req.params;
        const existing = await prisma.catalogSection.findUnique({ where: { id: sectionId } });
        if (!existing || existing.businessProfileId !== profile.id)
            return res.status(404).json({ success: false, message: 'Section not found.' });

        const ALLOWED = ['name', 'description', 'displayOrder', 'availableFrom', 'availableTo', 'imageUrl', 'isActive'];
        const data = {};
        for (const [k, v] of Object.entries(req.body)) {
            if (ALLOWED.includes(k)) data[k] = v;
        }
        if (data.name) data.name = String(data.name).trim().slice(0, 100);
        for (const field of ['availableFrom', 'availableTo']) {
            if (!(field in data)) continue;
            const checked = normalizeWindowValue(data[field]);
            if (checked.error) return res.status(400).json({ success: false, code: 'INVALID_SERVING_TIME', message: checked.error });
            data[field] = checked.value;
        }

        // Its branch: an own one's id, or null for every branch.
        const section = req.body.locationId === undefined
            ? await prisma.catalogSection.update({ where: { id: sectionId }, data })
            : await sectionBranch.moveSection(prisma, {
                section: existing, data, locationId: await sectionBranch.ownBranch(prisma, profile.id, req.body.locationId),
            });
        return res.status(200).json({ success: true, section });
    } catch (err) {
        if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        logger.error({ err: err }, '[updateSection]');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── Owner: delete section (soft) ──────────────────────────────────────────────
exports.deleteSection = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await _actorProfile(prisma, req, SECTION_WORK);
        if (!profile) return res.status(404).json({ success: false, message: 'Business profile not found.' });

        const { sectionId } = req.params;
        const existing = await prisma.catalogSection.findUnique({ where: { id: sectionId } });
        if (!existing || existing.businessProfileId !== profile.id)
            return res.status(404).json({ success: false, message: 'Section not found.' });

        // Soft-delete: unlink products from this section, then deactivate the section
        await prisma.$transaction([
            prisma.businessProduct.updateMany({
                where: { catalogSectionId: sectionId },
                data:  { catalogSectionId: null },
            }),
            prisma.catalogSection.update({
                where: { id: sectionId },
                data:  { isActive: false },
            }),
        ]);
        return res.status(200).json({ success: true, message: 'Section removed.' });
    } catch (err) {
        logger.error({ err: err }, '[deleteSection]');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── Public: get sections + products for a business ───────────────────────────
exports.getPublicMenu = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId } = req.params;
        const requestedLocationId = req.query?.locationId ? String(req.query.locationId).trim() : null;
        const profile = await prisma.businessProfile.findUnique({
            where:  { bizId },
            select: { id: true, isSuspended: true },
        });
        if (!profile || profile.isSuspended)
            return res.status(404).json({ success: false, message: 'Business not found.' });

        if (requestedLocationId) {
            const location = await prisma.businessLocation.findFirst({
                where: { id: requestedLocationId, businessProfileId: profile.id, isActive: true },
                select: { id: true, label: true },
            });
            if (!location) {
                return res.status(404).json({ success: false, message: 'Business location not found.' });
            }
        }

        const locationFilter = requestedLocationId
            ? { OR: [{ locationId: null }, { locationId: requestedLocationId }] }
            : {};

        const sections = await prisma.catalogSection.findMany({
            where:   { businessProfileId: profile.id, isActive: true, ...locationFilter },
            orderBy: { displayOrder: 'asc' },
            include: {
                // Sold-out (86'd) dishes stay on the menu, flagged soldOut
                // below; only deactivated/deleted products are hidden.
                products: {
                    where: { isActive: true, ...locationFilter, AND: [shelfVisibleWhere()] },
                    // BusinessProduct has no displayOrder — sort by popularity
                    orderBy: { totalOrders: 'desc' },
                },
            },
        });

        // Products not assigned to any section
        const uncategorised = await prisma.businessProduct.findMany({
            where:   { businessProfileId: profile.id, isActive: true, catalogSectionId: null, ...locationFilter, AND: [shelfVisibleWhere()] },
            orderBy: { totalOrders: 'desc' },
        });

        // PUBLIC: the public view of each product (services/productMedia).
        const { publicProductView } = require('../services/productMedia');
        // soldOut: the dish cannot be ordered right now, either because the
        // kitchen marked it 86 (isAvailable false) or because its tracked
        // stock has run out and the owner keeps it listed (outOfStockDisplay
        // SHOW_SOLD_OUT; HIDE ones were left out above). It is shown so
        // customers see the full menu; ordering it is refused (ITEM_SOLD_OUT
        // from services/menuAvailabilityService, INSUFFICIENT_STOCK from the
        // stock hold). See services/productStockDisplay.isSoldOut.
        // stockState / stockLeft ("only 2 left") and restockExpected /
        // restockEta ("back soon") ride beside it (publicStockFields).
        const restock = await restockFor(
            prisma, [...sections.flatMap((s) => s.products || []), ...uncategorised], logger);
        const menuItemView = (p) => ({ ...publicProductView(p), ...publicStockFields(p, restock) });
        // availableNow: is the section inside its serving window right now
        // (availableFrom/availableTo, "HH:mm" in Africa/Accra time)? A
        // section with no window is always serving. Ordering a dish from a
        // section that is not serving is refused with
        // ITEM_OUTSIDE_SERVING_HOURS. Dishes in no section are never limited.
        const { sectionAvailableNow } = require('../services/menuAvailabilityService');
        const menuNow = new Date();
        const sectionsOut = sections.map((s) => ({
            ...s,
            availableNow: sectionAvailableNow(s, menuNow),
            products: (s.products || []).map(menuItemView),
        }));
        const uncategorisedOut = uncategorised.map(menuItemView);

        // Authoritative GHS listing price per item: the same shared resolver
        // and serialization as every other product read (storefront products,
        // marketplace business detail, businessProductService._attachGhsPrices).
        // Exact 2dp string when an eligible current BusinessPrice row exists,
        // null otherwise; never 0 and never a conversion of priceUsdc. The
        // resolver answers the global (DEFAULT) price only, so a
        // location-scoped menu carries the same priceGhs as the full menu.
        // Option prices: variants/modifierGroups pass through as stored; an
        // option's own priceDeltaGhs (if the business set one) is the only
        // cedi figure for it. The resolver has no per-option price.
        const allItems = [...sectionsOut.flatMap((s) => s.products), ...uncategorisedOut];
        const resolvedGhs = allItems.length > 0
            ? await priceService.resolveEffectiveGhsPrices(prisma, [...new Set(allItems.map((p) => p.id))])
            : new Map();
        for (const item of allItems) {
            const row = resolvedGhs.get(item.id);
            item.priceGhs = row
                ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact))
                : null;
        }

        return res.status(200).json({
            success: true,
            locationId: requestedLocationId,
            sections: sectionsOut,
            uncategorised: uncategorisedOut,
        });
    } catch (err) {
        // PUBLIC: logged, and a generic answer; no database text goes out.
        logger.error({ err: err }, '[getPublicMenu]');
        return res.status(500).json({ success: false, message: 'We could not load this menu. Try again.' });
    }
};