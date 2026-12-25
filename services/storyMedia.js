// services/storyMedia.js
// =============================================================================
// Which files may be published as a story: a photo of a type the business
// upload accepts (services/productMedia), or an MP4-family, QuickTime, WebM or
// Matroska video.
//
// The file's own first bytes decide, not the type the client declares. The
// app's story upload sends every picture as application/octet-stream, and a
// declared type proves nothing about the content.
// =============================================================================

const { isAllowedPhotoMime } = require('./productMedia');

const EXTENSIONS = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/heic': '.heic',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
};

// ISO media files (MP4, MOV, 3GP, HEIC, AVIF, M4A) name their kind at byte 8.
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);
const VIDEO_BRAND = /^(isom|iso[2-9]|mp4[12]|avc1|M4V[ HP]|MSNV|dash|cmfc|mmp4|3g[2p].)$/;

const typeOf = (bytes) => {
    if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
    const ascii = (from, to) => bytes.toString('latin1', from, to);
    const hex = bytes.toString('hex', 0, 8);
    if (hex.startsWith('ffd8ff')) return 'image/jpeg';
    if (hex === '89504e470d0a1a0a') return 'image/png';
    if (/^GIF8[79]a$/.test(ascii(0, 6))) return 'image/gif';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
    // WebM and Matroska share this container signature.
    if (hex.startsWith('1a45dfa3')) return 'video/webm';
    if (ascii(4, 8) !== 'ftyp') return null;
    const brand = ascii(8, 12);
    if (HEIF_BRANDS.has(brand)) return 'image/heic';
    if (brand === 'qt  ') return 'video/quicktime';
    return VIDEO_BRAND.test(brand) ? 'video/mp4' : null;
};

/**
 * The uploaded multer file with its type and name taken from its content, or
 * null when it is not a supported photo or video. The client's file name is
 * dropped because the local upload fallback serves files by extension.
 */
const storyMediaFrom = (file) => {
    const mimetype = typeOf(file && file.buffer);
    if (!mimetype || !(mimetype.startsWith('video/') || isAllowedPhotoMime(mimetype))) return null;
    return { ...file, mimetype, originalname: `story${EXTENSIONS[mimetype]}` };
};

const VIDEO_FILE = /\.(mp4|m4v|mov|webm|mkv|3gp)$/i;

const parsed = (address) => {
    try { return new URL(address); } catch { return null; }
};

/** 'VIDEO' or 'IMAGE', from the stored address: a story has no column for it. */
const storyMediaType = (mediaUrl) => {
    const path = parsed(mediaUrl)?.pathname || '';
    return VIDEO_FILE.test(path) || path.includes('/video/upload/') ? 'VIDEO' : 'IMAGE';
};

/**
 * The stored file behind a story's address, as { publicId, resourceType }, or
 * null when the file is not a story upload of ours. A story may also show a
 * product photo, a review photo or a logo; those belong to something else and
 * must never be deleted with the story.
 */
const uploadedStoryFile = (mediaUrl, cloudName = process.env.CLOUDINARY_CLOUD_NAME) => {
    const url = parsed(mediaUrl);
    if (!url || !cloudName || url.hostname !== 'res.cloudinary.com') return null;
    const match = /^\/([^/]+)\/(image|video)\/upload\/(?:v\d+\/)?(azaman\/stories\/[A-Za-z0-9_-]+)\.[a-z0-9]+$/i.exec(url.pathname);
    if (!match || match[1] !== cloudName) return null;
    return { publicId: match[3], resourceType: match[2].toLowerCase() };
};

module.exports = { typeOf, storyMediaFrom, storyMediaType, uploadedStoryFile };
