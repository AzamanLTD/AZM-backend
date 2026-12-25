// services/productMedia.js
// =============================================================================
// Product pictures: who may upload and change them, and what is kept beside
// them.
//
// The app's Photo Studio turns a phone photo into two files: the finished
// picture (the product on its background, first in BusinessProduct.imageUrls)
// and the cut-out (the product alone on a transparent background). The cut-out
// and a small record of the edit are kept in BusinessProduct.media:
//
//   { cutoutUrl: 'https://…', studio: { frame, background, engine, … } }
//
// Shooting and editing product photos is a job a business can hand to one
// person without handing them prices or stock, so it has its own right,
// products.photos.manage.
// =============================================================================

const PRODUCT_PHOTO_RIGHT = 'products.photos.manage';

// Anyone who may manage the menu or the stock list may also change its
// pictures; the photo right adds people who may do only that.
const PRODUCT_PHOTO_WORK = ['restaurant.menu.manage', 'retail.manage', PRODUCT_PHOTO_RIGHT];

const MAX_IMAGE_URLS = 10;
const MAX_URL_LENGTH = 2048;
const MAX_STUDIO_BYTES = 4096;

// The picture types the business upload accepts, for products, logos and KYB
// papers alike. GIF is in: the app sends .gif files as image/gif. SVG is not:
// it is a document that can carry script, not a picture.
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif']);
const isAllowedPhotoMime = (mime) => PHOTO_MIMES.has(String(mime || '').toLowerCase());

// The upload without Cloudinary saves to local disk and answers
// http://localhost:<port>/uploads/... (services/cloudinaryService).
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

// The scheme a browser would read in `value` ('https:', 'javascript:', ...),
// or null when it has none (a relative path). The URL parser drops the tabs
// and newlines a browser drops, so 'java\tscript:' reads as 'javascript:'.
const _schemeOf = (value) => {
    try {
        return new URL(value).protocol;
    } catch (_) {
        return null;
    }
};

// May `value` be kept as a product picture address?
//   - A scheme other than http or https (javascript:, data:, ...): never,
//     stored or not.
//   - Already stored on the product (in `stored`): yes, unchanged. Older
//     products carry http addresses, and the app's editor and the portal
//     send a product's stored pictures back on every save.
//   - New to the product: https only; outside production also
//     http://localhost and http://127.0.0.1, for the local upload fallback.
const _acceptableUrl = (value, stored) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return false;
    const scheme = _schemeOf(value);
    if (scheme !== null && scheme !== 'http:' && scheme !== 'https:') return false;
    if (stored && stored.has(value)) return true;
    if (scheme === 'https:') return true;
    if (scheme === 'http:' && process.env.NODE_ENV !== 'production') {
        return LOCAL_HOSTS.has(new URL(value).hostname);
    }
    return false;
};

// The picture addresses a product already holds: its imageUrls and its
// cut-out. Pass the stored row (or nothing, for a new product).
const storedPictureUrls = (product) => {
    const urls = new Set();
    if (product && Array.isArray(product.imageUrls)) {
        for (const u of product.imageUrls) if (typeof u === 'string') urls.add(u);
    }
    if (product && product.media && typeof product.media === 'object' && typeof product.media.cutoutUrl === 'string') {
        urls.add(product.media.cutoutUrl);
    }
    return urls;
};

// imageUrls: up to ten addresses, each acceptable (_acceptableUrl): what is
// new must be https, what the product already holds passes, and javascript:,
// data: and the like never do. These are shown to every customer.
const cleanImageUrls = (imageUrls, { stored } = {}) => {
    if (!Array.isArray(imageUrls) || !imageUrls.every((u) => typeof u === 'string')) {
        throw new Error('imageUrls must be an array of strings.');
    }
    if (imageUrls.length > MAX_IMAGE_URLS) throw new Error('imageUrls max 10 items.');
    if (imageUrls.some((u) => u.length > MAX_URL_LENGTH)) throw new Error('An image URL is too long.');
    if (!imageUrls.every((u) => _acceptableUrl(u, stored))) {
        throw new Error('Each image URL must be an https:// address.');
    }
    return imageUrls;
};

// media: null clears it. Otherwise only the two known keys are kept, the
// cut-out follows the imageUrls rule (_acceptableUrl), and the edit record
// must be a small plain object (it lets the picture be reopened and changed;
// public product responses leave it out, see publicProductView).
const cleanProductMedia = (media, { stored } = {}) => {
    if (media === null) return null;
    if (typeof media !== 'object' || Array.isArray(media)) throw new Error('media must be an object.');
    const out = {};
    if (media.cutoutUrl !== undefined && media.cutoutUrl !== null) {
        if (!_acceptableUrl(media.cutoutUrl, stored)) throw new Error('media.cutoutUrl must be an https URL.');
        out.cutoutUrl = media.cutoutUrl;
    }
    if (media.studio !== undefined && media.studio !== null) {
        if (typeof media.studio !== 'object' || Array.isArray(media.studio)) {
            throw new Error('media.studio must be an object.');
        }
        let encoded;
        try {
            encoded = JSON.stringify(media.studio);
        } catch (_) {
            throw new Error('media.studio must be plain data.');
        }
        if (Buffer.byteLength(encoded, 'utf8') > MAX_STUDIO_BYTES) {
            throw new Error('media.studio is too large.');
        }
        out.studio = JSON.parse(encoded);
    }
    return Object.keys(out).length === 0 ? null : out;
};

// Express middleware for POST /api/business/upload/image, placed before the
// file is read. A product picture (the default folder) may be uploaded only
// by someone who acts for a business: its owner, staff holding a right in
// PRODUCT_PHOTO_WORK, or an admin looking in (x-admin-business-id) whose role
// may change the business. Logos and KYB papers are uploaded while a business
// is being registered, before any profile exists, so they stay open to any
// signed-in user.
// Pictures that are not of products: the rights for each (any one is enough),
// and what they are called. The rights are those of the page that saves them.
const OTHER_PICTURES = {
    vehicles: [['transit.fleet.manage'], 'vehicle'],
    rooms: [['hotel.rooms.manage'], 'room'],
    branches: [['locations.manage'], 'branch'],
    adverts: [['marketing.publish'], 'advert'],
    showcase: [['marketing.publish', 'showcase.manage', 'storefront.manage'], 'showcase'],
};
const PICTURE_FOLDERS = new Set(['logos', 'kyb', ...Object.keys(OTHER_PICTURES)]);
// Where a picture is kept: its own folder when it has one, else with the products.
const pictureFolder = (name) => `business/${PICTURE_FOLDERS.has(name) ? name : 'products'}`;
const requireProductPhotoUploader = async (req, res, next) => {
    try {
        const folder = req.query && req.query.folder;
        if (folder === 'logos' || folder === 'kyb') return next();
        const { actorProfile } = require('./businessActor');
        // The request, not req.user: an admin looking in is then answered
        // (and their change logged) as on every other product route.
        // A vehicle's or a room's picture is the work of whoever manages those.
        const [rights, what] = (Object.hasOwn(OTHER_PICTURES, String(folder)) && OTHER_PICTURES[folder]) || [];
        const profile = await actorProfile(req.app.get('prisma'), req, rights || PRODUCT_PHOTO_WORK, { id: true });
        if (!profile) {
            return res.status(403).json({
                success: false,
                message: what
                    ? `You are not allowed to add ${what} pictures for this business.`
                    : 'You are not allowed to upload product photos for a business.',
            });
        }
        return next();
    } catch (err) {
        if (err && err.status === 503) {
            return res.status(503).json({ success: false, message: err.message });
        }
        return res.status(500).json({ success: false, message: 'Upload failed' });
    }
};

// Product rights that already show the whole product row (price, cost,
// stock, supplier). PRODUCT_PHOTO_RIGHT is not one of them.
const PRODUCT_FULL_READ = ['restaurant.menu.view', 'restaurant.menu.manage', 'retail.view', 'retail.manage'];

// Does this actor (services/businessActor) hold the photo right and no
// product right that shows the whole row? Owners ('*'), staff with a menu or
// retail right, and admins looking in are not photo-only.
const isPhotoOnlyActor = (actor) => {
    if (!actor || actor.isAdmin) return false;
    const { hasPermission } = require('./businessActor');
    return !hasPermission(actor.permissions, PRODUCT_FULL_READ)
        && hasPermission(actor.permissions, [PRODUCT_PHOTO_RIGHT]);
};

// What photo work needs of a product, and nothing commercial: no prices,
// cost, stock, supplier, sales figures or options.
const photoWorkView = (product) => (product ? {
    id: product.id,
    name: product.name,
    category: product.category ?? null,
    imageUrls: Array.isArray(product.imageUrls) ? product.imageUrls : [],
    media: product.media ?? null,
    isActive: product.isActive,
} : product);

// What the public product reads (GET /products/:id, /:bizId/products,
// /:bizId/menu, /api/marketplace/business/:bizId) never send: what the
// business pays for the product, who supplies it, what it has sold and when
// it reorders (sizes are said as stockBySize, services/productStockDisplay). These routes are open to anyone; the owner, staff with a
// product right and admins read the whole row from GET /api/business/products.
// stockQty (availability), sku and barcode stay.
const PUBLIC_HIDDEN_FIELDS = ['costPrice', 'costPriceGhs', 'supplierId', 'totalRevenue', 'lowStockThreshold', 'sizeStock'];

// A product as the public sees it: none of PUBLIC_HIDDEN_FIELDS, and no
// media.studio (the edit record, for the business's own Photo Studio); the
// cut-out stays.
const publicProductView = (product) => {
    if (!product || typeof product !== 'object') return product;
    const out = { ...product };
    for (const field of PUBLIC_HIDDEN_FIELDS) delete out[field];
    if (out.media && typeof out.media === 'object' && 'studio' in out.media) {
        const media = { ...out.media };
        delete media.studio;
        out.media = Object.keys(media).length ? media : null;
    }
    return out;
};

module.exports = {
    PRODUCT_PHOTO_RIGHT,
    PRODUCT_PHOTO_WORK,
    PRODUCT_FULL_READ,
    isAllowedPhotoMime,
    storedPictureUrls,
    cleanImageUrls,
    cleanProductMedia,
    requireProductPhotoUploader,
    pictureFolder,
    isPhotoOnlyActor,
    photoWorkView,
    PUBLIC_HIDDEN_FIELDS,
    publicProductView,
};
