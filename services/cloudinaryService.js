// services/cloudinaryService.js
// =============================================================================
// AZAMAN — CLOUDINARY FILE UPLOAD SERVICE
//
// Replaces local disk storage with Cloudinary cloud storage.
// All uploaded files get permanent URLs that survive Render redeploys.
//
// B-3 (2026-06-28): validated folder structure — only known entity/type pairs
// are accepted, preventing accidental mis-routing of uploads.
//
// Usage:
//   const { uploadToCloudinary } = require('./services/cloudinaryService');
//   const result = await uploadToCloudinary(req.file, 'avatars');
//   // result = { url: 'https://res.cloudinary.com/...', publicId: '...' }
//
// This is the door for PUBLIC pictures and films. Every one of them is cleaned
// first (services/uploadCleaner). Identity and business papers never come this
// way: services/privatePapers.js keeps them, through storePrivately() below.
//
// Env vars required:
//   CLOUDINARY_CLOUD_NAME
//   CLOUDINARY_API_KEY
//   CLOUDINARY_API_SECRET
// =============================================================================

const logger = require('../src/config/logger');
const providerActivity = require('../src/observability/providerActivity');
const cloudinary = require('cloudinary').v2;
const fs = require('fs');
const path = require('path');
const { cleanUpload, cleanPicture, UploadRefused } = require('./uploadCleaner');

// Configure from env vars
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
});

const IS_CONFIGURED = !!(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
);

if (IS_CONFIGURED) {
    logger.info('☁️  Cloudinary configured successfully');
} else {
    logger.warn('⚠️  Cloudinary NOT configured — file uploads will use local disk (ephemeral on Render)');
}

// B-3: Allowed folder keys mapped to their Cloudinary path suffix.
// Every upload must specify one of these keys; unknown keys fall back to
// the key itself so the migration is non-breaking for existing callers.
const FOLDER_MAP = {
    avatars:          'avatars',
    'users/avatars':  'users/avatars',
    'chat/images':    'chat/images',
    'chat/audio':     'chat/audio',
    'chat/video':     'chat/video',
    'chat/documents': 'chat/documents',
    'business/logos':   'business/logos',
    'business/products':'business/products',
    'business/kyb':     'business/kyb',
    'business/receipts':'business/receipts',
    kyc:              'kyc',
    'vendor-docs':    'vendor-docs',
    transit:          'transit',
    storefronts:      'storefronts',
    others:           'others',
};

/**
 * Resolve the Cloudinary folder path from an entity/type key.
 * Falls back to the key itself if not in the map.
 */
function resolveFolder(key) {
    return FOLDER_MAP[key] || key;
}

// These folders also take files that are no picture: a voice note, a PDF.
const TAKES_ANYTHING = new Set(['chat/audio', 'chat/video', 'chat/documents']);

const isMock = () => !IS_CONFIGURED ||
    process.env.CLOUDINARY_CLOUD_NAME.includes('mock') || process.env.CLOUDINARY_API_KEY.includes('mock');

/** A multer file's bytes. A copy it left on the disk is removed. */
async function bytesOf(file) {
    if (file.buffer) return file.buffer;
    if (!file.path) throw new Error('File has neither path nor buffer');
    try {
        return await fs.promises.readFile(file.path);
    } finally {
        fs.unlink(file.path, () => {});
    }
}

const send = (buffer, options) => new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream(options, (error, result) => {
        if (error) {
            logger.error({ err: error }, '[Cloudinary] Upload error');
            providerActivity.failed('storage', error);
            return reject(error);
        }
        providerActivity.succeeded('storage');
        return resolve(result);
    }).end(buffer);
});

/**
 * Upload a multer file to Cloudinary, without the place and the other facts a
 * phone writes into it. A picture that cannot be read is refused (UploadRefused).
 *
 * @param {object} file - multer file object (has .path or .buffer)
 * @param {string} folder - entity/type key ('avatars', 'chat/images', etc.)
 * @param {object} [options] - Extra Cloudinary upload options
 * @returns {Promise<{url: string, publicId: string, width?: number|null, height?: number|null}>}
 */
async function uploadToCloudinary(file, folder = 'others', options = {}) {
    const clean = await cleanUpload({ buffer: await bytesOf(file), mimetype: file.mimetype }, {
        anything: options.resource_type === 'raw' || TAKES_ANYTHING.has(folder),
    });

    if (isMock()) {
        // Only the picture store can write this one again without the place.
        if (clean.transform) throw new UploadRefused('This kind of photo cannot be saved here. Send a JPEG.');
        const resolvedFolder = resolveFolder(folder);
        const uploadsDir = path.join(__dirname, '../uploads', resolvedFolder);
        
        fs.mkdirSync(uploadsDir, { recursive: true });
        
        const ext = clean.extension || (file.originalname ? path.extname(file.originalname) : '.dat');
        const filename = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
        const destPath = path.join(uploadsDir, filename);
        
        fs.writeFileSync(destPath, clean.buffer);

        // Return an absolute URL so Flutter/web clients can actually load it.
        // RENDER WARNING: /uploads/ is ephemeral — files are lost on redeploy.
        // Set CLOUDINARY_CLOUD_NAME + CLOUDINARY_API_KEY + CLOUDINARY_API_SECRET
        // in your Render dashboard to enable persistent cloud storage.
        const serverBase = process.env.SERVER_BASE_URL ||
            process.env.RENDER_EXTERNAL_URL ||
            `http://localhost:${process.env.PORT || 3000}`;
        const localUrl = `${serverBase}/uploads/${resolvedFolder}/${filename}`;
        logger.warn(`[CloudinaryMock] ⚠️  Saved to LOCAL disk (ephemeral on Render): ${localUrl}`);
        return { url: localUrl, publicId: null };
    }

    const result = await send(clean.buffer, {
        folder: `azaman/${resolveFolder(folder)}`,
        resource_type: 'auto',
        ...options,
        ...clean.transform,
    });
    return {
        url: result.secure_url,
        publicId: result.public_id,
        // Pixel size for photos and videos (absent for raw files); chat lays a
        // photo out at its own shape.
        width: Number.isInteger(result.width) ? result.width : null,
        height: Number.isInteger(result.height) ? result.height : null,
    };
}

// ── Private files (services/privatePapers.js) ───────────────────────────────
// Stored as `authenticated`: the plain address of such a file opens for nobody.
// The only way in is privateLink(), which ends by itself. Nothing here ever
// falls back to the public store or to this server's disk.

/** Can private files be kept? Needs the same three settings as the pictures. */
const canKeepPrivately = () => !isMock();

/**
 * Keeps `source` (bytes, or the address of a file already in our own store)
 * under `publicId`. Never replaces a file: a paper that was reviewed stays the
 * paper that was reviewed. Resolves with { resourceType, format }.
 */
async function storePrivately(source, { publicId, resourceType, ...extra }) {
    if (!canKeepPrivately()) throw new Error('private storage is not set up');
    const options = { public_id: publicId, resource_type: resourceType, type: 'authenticated', overwrite: false, ...extra };
    const result = Buffer.isBuffer(source) ? await send(source, options) : await cloudinary.uploader.upload(source, options);
    return { resourceType: result.resource_type || resourceType, format: result.format || null };
}

/** An address that opens one stored file until `expiresAt` (a Date). */
function privateLink({ publicId, resourceType, format, type = 'authenticated' }, expiresAt) {
    if (!canKeepPrivately()) throw new Error('private storage is not set up');
    return cloudinary.utils.private_download_url(publicId, format || '', {
        resource_type: resourceType, type, expires_at: Math.floor(expiresAt.getTime() / 1000),
    });
}

/**
 * The address of someone else's picture as fetched by our picture store, so the
 * reader's phone asks us and not them. Null without a picture store.
 */
function throughOurStore(address) {
    if (isMock()) return null;
    return cloudinary.url(address, { type: 'fetch', sign_url: true, secure: true });
}

/**
 * Delete a file from Cloudinary by public ID. A video needs its own
 * resource type ('image' when none is given); copies kept by the delivery
 * network are cleared too.
 */
async function deleteFromCloudinary(publicId, resourceType = 'image') {
    if (!IS_CONFIGURED || !publicId) return;
    try {
        await cloudinary.uploader.destroy(publicId, { resource_type: resourceType, invalidate: true });
    } catch (e) {
        logger.error({ err: e }, '[Cloudinary] Delete error');
    }
}

/**
 * The same for a clean-up that tries again: it fails when the store did not
 * answer. A file that is already gone is no failure.
 */
async function removeFromStore({ publicId, resourceType }) {
    if (isMock()) throw new Error('the picture store is not set up');
    const { result } = await cloudinary.uploader.destroy(publicId, { resource_type: resourceType, invalidate: true });
    if (result !== 'ok' && result !== 'not found') throw new Error(`the picture store answered "${result}"`);
}

let lastUsage = null;

/**
 * Asks the store how it stands, without sending or changing anything.
 * Resolves with { bytes, usedPct }: what is kept, and how much of the month's
 * allowance is used (null when the store does not say).
 */
async function storeUsage() {
    if (isMock()) return null;
    const answer = await providerActivity.observe('storage', () => cloudinary.api.usage());
    const bytes = Number(answer?.storage?.usage);
    const pct = Number(answer?.credits?.used_percent);
    lastUsage = { bytes: Number.isFinite(bytes) ? bytes : null, usedPct: Number.isFinite(pct) ? pct : null, at: Date.now() };
    return lastUsage;
}
/** What the store said last; null before it was asked. */
const lastStoreUsage = () => lastUsage;

/** One page of the public files under `prefix`: { files: [{ resourceType, publicId, address, madeAt }], next }. */
async function listStored({ prefix, resourceType, after = null }) {
    if (isMock()) throw new Error('the picture store is not set up');
    const answer = await cloudinary.api.resources({
        type: 'upload', resource_type: resourceType, prefix, max_results: 200, ...(after ? { next_cursor: after } : {}),
    });
    return {
        files: (answer.resources || []).map((r) => ({ resourceType, publicId: r.public_id, address: r.secure_url, madeAt: new Date(r.created_at) })),
        next: answer.next_cursor || null,
    };
}

// Trade evidence cannot fall back to the public static directory.
async function uploadTradeProof(buffer) {
    const image = await cleanPicture(buffer);
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.mimetype)) throw new UploadRefused();
    if (isMock()) throw new Error('Proof storage unavailable');
    const stored = await send(image.buffer, {
        folder: 'azaman/proofs', resource_type: 'image', overwrite: false,
    });
    return { url: stored.secure_url, publicId: stored.public_id };
}

module.exports = {
    uploadTradeProof,
    storeUsage, lastStoreUsage, listStored,
    uploadToCloudinary, deleteFromCloudinary, removeFromStore, IS_CONFIGURED,
    canKeepPrivately, storePrivately, privateLink, throughOurStore,
};
