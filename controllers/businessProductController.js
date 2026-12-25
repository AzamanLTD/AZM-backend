// controllers/businessProductController.js
// =============================================================================
// AZAMAN — BUSINESS PRODUCT CONTROLLER (2026-06-16)
//
// HTTP layer for the Business Portal product catalogue. Mirrors the conventions
// in businessController.js / escrowController.js:
//   prisma = req.app.get('prisma'); io = req.app.get('socketio');
//   userId = req.user.id;
//   success → { success: true, ... }; error → { success: false, message }.
//
// Ownership is determined purely by the existence of a BusinessProfile for the
// calling user. GET /products/:productId is PUBLIC (no protect middleware).
// =============================================================================

const logger = require('../src/config/logger');
const businessProductService = require('../services/businessProductService');
const { suggestForSaved } = require('../services/marketplace/productSubcategoryService');

// The business the caller acts for (services/businessActor). Products are
// the menu (restaurants) or the stock list (shops): reading needs a menu or
// retail view right, changing them a menu or retail manage right.
// Someone who only shoots and edits product photos can see the list (to
// find the product) and change its pictures, nothing else: what they are
// sent of a product is photoWorkView (no price, cost, stock or supplier).
const {
    PRODUCT_PHOTO_RIGHT, PRODUCT_PHOTO_WORK, PRODUCT_FULL_READ,
    isPhotoOnlyActor, photoWorkView, publicProductView,
} = require('../services/productMedia');
const { publicStockFields, restockFor } = require('../services/productStockDisplay');
const { withOffers } = require('../services/productOffers');
const PRODUCT_READ = [...PRODUCT_FULL_READ, PRODUCT_PHOTO_RIGHT];
const PRODUCT_WORK = ['restaurant.menu.manage', 'retail.manage'];
async function _ownedProfile(prisma, user, anyOf) {
    const { actorProfile } = require('../services/businessActor');
    return actorProfile(prisma, user, anyOf, { id: true, businessName: true, kybStatus: true });
}

// Who confirms a cedi price sent with a product write: an admin acting for a
// business confirms as ADMIN, everyone else (owner or staff with the right)
// as BUSINESS. The person's own user id is the audit trail.
function _priceActor(req, profile) {
    const asAdmin = Boolean(profile?._asAdmin || profile?._actor?.isAdmin);
    return { type: asAdmin ? 'ADMIN' : 'BUSINESS', id: String(req.user.id) };
}

// A refusal with a stable code (cedi price rules, PRICE_CHANGED, ...) keeps
// it on the wire, so a client can act on the code instead of the words.
function _fail(res, err) {
    const code = typeof err?.code === 'string' && !/^P\d{4}$/.test(err.code) ? err.code : undefined;
    return res.status(err?.status || 400).json({ success: false, ...(code ? { code } : {}), message: err.message });
}

async function _auditPrice(prisma, req, profile, product, previousPriceGhs) {
    if (!product?.priceGhs) return;
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: profile.id,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'PRODUCT_PRICE_GHS_SET',
        targetType: 'BusinessProduct',
        targetId: product.id,
        metadata: { name: product.name, priceGhs: product.priceGhs, previousPriceGhs: previousPriceGhs ?? null },
        ipAddress: req.ip,
    });
}

async function _resolveTargetProfile(prisma, req) {
    if (req.user.role === 'ADMIN' && req.body.businessProfileId) {
        const profile = await prisma.businessProfile.findFirst({
            where: { id: req.body.businessProfileId },
            select: { id: true, businessName: true, kybStatus: true }
        });
        if (!profile) throw Object.assign(new Error('businessProfileId not found.'), { status: 404 });
        // Naming a business gives no more than looking in on it does.
        const { resolveAdminNamedBusiness, ADMIN_LOOK_ONLY } = require('../services/businessActor');
        if (!(await resolveAdminNamedBusiness(prisma, req, profile.id, { anyOf: PRODUCT_WORK }))) {
            throw Object.assign(new Error(ADMIN_LOOK_ONLY), { status: 403, code: 'ADMIN_IMPERSONATION_FORBIDDEN' });
        }
        return Object.assign(profile, { _asAdmin: true });
    }
    return _ownedProfile(prisma, req, PRODUCT_WORK);
}

// =============================================================================
// 1. POST /api/business/products — create a product (owner only).
// =============================================================================
exports.createProduct = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const {
            name, description, priceUsdc, priceGhs, imageUrls, category, catalogSectionId,
            tags, calorieCount, preparationMins, variants, modifierGroups,
            locationId, deliveryTerms, estimatedDelivery, isAvailable, media, subcategory,
        } = req.body;

        // The merchant's price is in cedis (priceGhs). priceUsdc is still
        // accepted from older clients, and is no longer required.
        const given = (v) => v !== undefined && v !== null && v !== '';
        if (!name || (!given(priceGhs) && !given(priceUsdc))) {
            return res.status(400).json({ success: false, code: 'PRICE_REQUIRED', message: 'name and priceGhs are required.' });
        }

        const profile = await _resolveTargetProfile(prisma, req);
        if (!profile) return res.status(403).json({ success: false, message: 'You do not own a business profile.' });

        const product = await businessProductService.createProduct(prisma, {
            businessProfileId: profile.id,
            name,
            description,
            priceUsdc,
            priceGhs,
            priceActor: _priceActor(req, profile),
            imageUrls,
            category,
            catalogSectionId,
            tags,
            calorieCount,
            preparationMins,
            variants,
            modifierGroups,
            locationId,
            deliveryTerms,
            estimatedDelivery,
            isAvailable,
            media,
            subcategory,
        });
        await _auditPrice(prisma, req, profile, product, null);
        // Saved without a subcategory: what it could be, for the shop to
        // confirm. Only a suggestion, so failing to make one changes nothing.
        const subcategorySuggestion = await suggestForSaved(prisma, profile.id, product).catch(() => null);

        return res.status(201).json({ success: true, product, subcategorySuggestion });
    } catch (err) {
        return _fail(res, err);
    }
};

exports.listMyProducts = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const profile = await _ownedProfile(prisma, req, PRODUCT_READ);
        if (!profile) return res.status(403).json({ success: false, message: 'You do not own a business profile.' });

        const { isActive, locationId, limit, cursor } = req.query;
        let isActiveFilter;
        if (isActive === 'true') isActiveFilter = true;
        else if (isActive === 'false') isActiveFilter = false;

        const result = await businessProductService.listProducts(prisma, {
            businessProfileId: profile.id,
            isActive: isActiveFilter,
            locationId: locationId ? String(locationId) : undefined,
            limit,
            cursor
        });
        if (isPhotoOnlyActor(profile._actor)) result.products = result.products.map(photoWorkView);

        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// PUBLIC: the public view of the product (publicProductView). A failure is
// logged and answered with a generic message: no database text goes out.
exports.getProduct = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { productId } = req.params;
        const product = await businessProductService.getProduct(prisma, {
            productId,
            includeBusinessProfile: true
        });
        if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
        const [shown] = await withOffers(prisma, [publicProductView(product)], product.businessProfileId);
        return res.status(200).json({ success: true, product: shown });
    } catch (err) {
        logger.error({ err: err }, '[getProduct] error');
        return res.status(500).json({ success: false, message: 'We could not load this product. Try again.' });
    }
};

exports.updateProduct = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { productId } = req.params;
        const profile = await _ownedProfile(prisma, req, PRODUCT_WORK);
        if (!profile) return res.status(403).json({ success: false, message: 'You do not own a business profile.' });

        const priceChange = req.body && Object.prototype.hasOwnProperty.call(req.body, 'priceGhs');
        let previousPriceGhs = null;
        if (priceChange) {
            const { resolveEffectiveGhsPrice, pesewasToGhsString, toPesewas } = require('../services/businessPriceService');
            const row = await resolveEffectiveGhsPrice(prisma, productId).catch(() => null);
            previousPriceGhs = row ? pesewasToGhsString(toPesewas(row.amountExact)) : null;
        }
        const product = await businessProductService.updateProduct(prisma, {
            productId,
            businessProfileId: profile.id,
            updates: req.body,
            priceActor: _priceActor(req, profile),
        });
        if (priceChange) await _auditPrice(prisma, req, profile, product, previousPriceGhs);

        return res.status(200).json({ success: true, product });
    } catch (err) {
        return _fail(res, err);
    }
};

// PATCH /api/business/products/:productId/photos — a product's pictures only.
// For the owner, anyone who may manage the menu or stock, anyone given just
// the product-photos right, and an admin looking in whose role may change the
// business. Photo-only staff get back photoWorkView, not the whole row.
exports.updateProductPhotos = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await _ownedProfile(prisma, req, PRODUCT_PHOTO_WORK);
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You are not allowed to change product photos for this business.' });
        }
        const { imageUrls, media } = req.body || {};
        const product = await businessProductService.updateProductPhotos(prisma, {
            productId: req.params.productId,
            businessProfileId: profile.id,
            imageUrls,
            media,
        });
        const out = isPhotoOnlyActor(profile._actor) ? photoWorkView(product) : product;
        return res.status(200).json({ success: true, product: out });
    } catch (err) {
        return res.status(err.status || 400).json({ success: false, message: err.message });
    }
};

exports.deleteProduct = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { productId } = req.params;
        const profile = await _ownedProfile(prisma, req, PRODUCT_WORK);
        if (!profile) return res.status(403).json({ success: false, message: 'You do not own a business profile.' });

        const product = await businessProductService.deleteProduct(prisma, {
            productId,
            businessProfileId: profile.id
        });

        return res.status(200).json({ success: true, product, message: 'Product deactivated.' });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

exports.listProductsByBizId = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId } = req.params;
        const biz = await prisma.businessProfile.findFirst({
            where: { bizId },
            select: { id: true, isSuspended: true }
        });
        if (!biz || biz.isSuspended) return res.status(404).json({ success: false, message: 'Business not found.' });

        const { limit, cursor, locationId } = req.query;
        // A cursor is one product id: a repeated ?cursor= (an array) or an
        // overlong one is the caller's mistake, answered 400 before any query.
        if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 200)) {
            return res.status(400).json({ success: false, message: BAD_PAGE_REQUEST });
        }
        const result = await businessProductService.listProducts(prisma, {
            businessProfileId: biz.id,
            isActive: true,
            locationId: locationId ? String(locationId) : undefined,
            limit,
            cursor,
            publicShelf: true,
        });
        // soldOut: tracked stock has run out (or the kitchen 86'd it) and the
        // owner keeps it listed. services/productStockDisplay.
        // stockState / stockLeft / restock: services/productStockDisplay.
        const restock = await restockFor(prisma, result.products, logger);
        result.products = result.products.map((p) => ({ ...publicProductView(p), ...publicStockFields(p, restock) }));   // PUBLIC: the public view
        await withOffers(prisma, result.products, biz.id);

        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        // PUBLIC: logged, and a generic answer; no database text goes out.
        logger.error({ err: err }, '[listProductsByBizId] error');
        // Prisma refusing the page asked for (a cursor it cannot use) is a
        // bad request, as it always was; anything else is ours.
        if (_isBadPageRequest(err)) {
            return res.status(400).json({ success: false, message: BAD_PAGE_REQUEST });
        }
        return res.status(500).json({ success: false, message: 'We could not load these products. Try again.' });
    }
};

const BAD_PAGE_REQUEST = 'That page of products could not be found. Check the cursor and try again.';
const _isBadPageRequest = (err) => Boolean(err && (
    err.name === 'PrismaClientValidationError'
    || (err.name === 'PrismaClientKnownRequestError' && err.code === 'P2025')
));
