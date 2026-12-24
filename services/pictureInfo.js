// services/pictureInfo.js
// =============================================================================
// The size and main colour of stored pictures, so an app can keep the right
// space and tint for a picture before it has loaded.
//
// Taken from the file itself when it is uploaded (measurePicture), kept by the
// picture's address (PictureInfo), and read a page at a time (describePictures).
// A picture nobody measured has no row and is answered as unknown: width,
// height and color null. An app then uses a square. Nothing is guessed.
//
// None of this may break an upload or a feed: every step answers "unknown"
// when it fails.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const MAX_PICTURES = 8;             // of one thing, in the order the shop gave
const MAX_PIXELS = 60_000_000;      // refuse to decode anything larger
const MAX_SIDE = 20_000;
const COLOR_RE = /^#[0-9A-F]{6}$/;

const cleanSide = (n) => (Number.isInteger(n) && n > 0 && n <= MAX_SIDE ? n : null);
const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

/** A row's three facts, or all unknown when the size does not hold up. */
function cleanInfo(info) {
    const width = cleanSide(info?.width);
    const height = cleanSide(info?.height);
    const color = typeof info?.color === 'string' && COLOR_RE.test(info.color.toUpperCase()) ? info.color.toUpperCase() : null;
    return width && height ? { width, height, color } : { width: null, height: null, color };
}

/**
 * Size as a person sees it (a phone photo stored on its side is turned) and the
 * average colour, from the file's bytes. Null when the bytes cannot be read
 * (HEIC, for one).
 */
async function measurePicture(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    try {
        const sharp = require('sharp');
        const open = () => sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
        const meta = await open().metadata();
        const upright = meta.autoOrient || meta;
        // One pixel of the whole picture is its average colour. Transparent
        // parts count as white, which is what they are shown on.
        const { data } = await open().rotate().flatten({ background: '#ffffff' })
            .resize(1, 1, { fit: 'fill' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
        const [r, g = r, b = r] = data;
        return cleanInfo({
            width: upright.width,
            // An animated picture reports all its frames stacked.
            height: meta.pageHeight || upright.height,
            color: `#${hex(r)}${hex(g)}${hex(b)}`,
        });
    } catch (err) {
        logger.warn({ message: err.message }, '[pictureInfo] a picture could not be measured');
        return null;
    }
}

/** Keeps what is known about a picture. Never throws. */
async function rememberPicture(prisma, url, info) {
    const facts = cleanInfo(info);
    if (typeof url !== 'string' || !url || url.length > 2048 || !prisma?.pictureInfo?.upsert) return false;
    if (facts.width === null && facts.color === null) return false;
    try {
        await prisma.pictureInfo.upsert({
            where: { url }, create: { url, ...facts }, update: { ...facts, checkedAt: new Date() },
        });
        return true;
    } catch (err) {
        logger.warn({ message: err.message }, '[pictureInfo] a picture size was not kept');
        return false;
    }
}

/** The addresses of a product's pictures: strings only, in order, at most eight. */
function pictureUrls(imageUrls) {
    return (Array.isArray(imageUrls) ? imageUrls : [])
        .filter((u) => typeof u === 'string' && u.length > 0)
        .slice(0, MAX_PICTURES);
}

/** [{ url, width, height, color }] for the app; `known` is Map(url -> row). */
function picturesOf(imageUrls, known) {
    return pictureUrls(imageUrls).map((url) => ({ url, ...cleanInfo(known?.get(url)) }));
}

/** What is known about these addresses, in one query. Never throws. */
async function describePictures(prisma, urls) {
    const unique = [...new Set(urls)];
    if (unique.length === 0 || !prisma?.pictureInfo?.findMany) return new Map();
    try {
        const rows = await prisma.pictureInfo.findMany({ where: { url: { in: unique } } });
        return new Map(rows.map((r) => [r.url, r]));
    } catch (err) {
        logger.warn({ message: err.message }, '[pictureInfo] picture sizes could not be read');
        return new Map();
    }
}

module.exports = {
    MAX_PICTURES, measurePicture, rememberPicture, pictureUrls, picturesOf, describePictures, cleanInfo,
};
