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

const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const isAllowedPhotoMime = (mime) => PHOTO_MIMES.has(String(mime || '').toLowerCase());

const _isHttpsUrl = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return false;
    try {
        return new URL(value).protocol === 'https:';
    } catch (_) {
        return false;
    }
};

// imageUrls: up to ten strings. (Kept as permissive as it has always been
// about what the strings are: existing products carry URLs from several
// hosts, and local development serves uploads over http.)
const cleanImageUrls = (imageUrls) => {
    if (!Array.isArray(imageUrls) || !imageUrls.every((u) => typeof u === 'string')) {
        throw new Error('imageUrls must be an array of strings.');
    }
    if (imageUrls.length > MAX_IMAGE_URLS) throw new Error('imageUrls max 10 items.');
    if (imageUrls.some((u) => u.length > MAX_URL_LENGTH)) throw new Error('An image URL is too long.');
    return imageUrls;
};

// media: null clears it. Otherwise only the two known keys are kept, the
// cut-out must be an https URL, and the edit record must be a small plain
// object (it is shown to nobody; it lets the picture be reopened and changed).
const cleanProductMedia = (media) => {
    if (media === null) return null;
    if (typeof media !== 'object' || Array.isArray(media)) throw new Error('media must be an object.');
    const out = {};
    if (media.cutoutUrl !== undefined && media.cutoutUrl !== null) {
        if (!_isHttpsUrl(media.cutoutUrl)) throw new Error('media.cutoutUrl must be an https URL.');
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
// by someone who acts for a business: its owner, or staff holding a right in
// PRODUCT_PHOTO_WORK. Logos and KYB papers are uploaded while a business is
// being registered, before any profile exists, so they stay open to any
// signed-in user.
const requireProductPhotoUploader = async (req, res, next) => {
    try {
        const folder = req.query && req.query.folder;
        if (folder === 'logos' || folder === 'kyb') return next();
        const { actorProfile } = require('./businessActor');
        const profile = await actorProfile(req.app.get('prisma'), req.user, PRODUCT_PHOTO_WORK, { id: true });
        if (!profile) {
            return res.status(403).json({
                success: false,
                message: 'You are not allowed to upload product photos for a business.',
            });
        }
        req.photoBusinessProfileId = profile.id;
        return next();
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Upload failed' });
    }
};

module.exports = {
    PRODUCT_PHOTO_RIGHT,
    PRODUCT_PHOTO_WORK,
    isAllowedPhotoMime,
    cleanImageUrls,
    cleanProductMedia,
    requireProductPhotoUploader,
};
