// services/uploadCleaner.js
// =============================================================================
// What is taken out of a photo or video before it is stored.
//
// A phone writes the place, the time and its own name into a picture. None of
// that may travel with it, so every picture is decoded and written again: the
// new file holds the pixels, turned the right way up, and nothing else.
//
// The file's own first bytes decide what it is. What the sender calls it does
// not.
//
//   JPEG, PNG, WebP, GIF, AVIF, TIFF   decoded and written again here
//   HEIC                               this server cannot decode it, so the
//                                      picture store does it while storing
//                                      (`transform` in the answer)
//   MP4, MOV, 3GP, M4A                 the place is blanked inside the file; the
//                                      picture and sound are not touched
// =============================================================================
'use strict';

const sharp = require('sharp');
const { typeOf } = require('./storyMedia');

const MAX_SIDE = 3000;                  // as receipts have had
const MAX_PIXELS = 64_000_000;          // a 48 megapixel phone photo fits
const MAX_MOVING_PIXELS = 200_000_000;  // all frames of a moving picture together

class UploadRefused extends Error {
    constructor(message = 'This picture could not be read. Choose another one.', code = 'INVALID_PICTURE') {
        super(message);
        this.name = 'UploadRefused';
        this.status = 400;
        this.code = code;
    }
}

const EXTENSION = { jpeg: '.jpg', png: '.png', webp: '.webp', gif: '.gif' };

// SVG is a document that can carry script; sharp would draw it, so it is not in
// the list.
const READ_AS = { jpeg: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', heif: 'jpeg', tiff: 'jpeg' };

async function cleanPicture(buffer) {
    try {
        const info = await sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).metadata();
        let format = READ_AS[info.format];
        if (!format) throw new UploadRefused();
        // A format without a transparent background would fill it with black.
        if (format === 'jpeg' && info.hasAlpha) format = 'png';
        const moving = (info.pages ?? 1) > 1 && (format === 'gif' || format === 'webp');
        let image = moving
            ? sharp(buffer, { animated: true, limitInputPixels: MAX_MOVING_PIXELS, failOn: 'error' })
            : sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate()
                .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true });
        image = image.toFormat(format, format === 'jpeg' || format === 'webp' ? { quality: 90 } : {});
        return { buffer: await image.toBuffer(), mimetype: `image/${format}`, extension: EXTENSION[format] };
    } catch (err) {
        if (err instanceof UploadRefused) throw err;
        throw new UploadRefused();
    }
}

// ── The place inside a video ────────────────────────────────────────────────
// An MP4-family file is a list of boxes, each with its length, its four-letter
// name and its content. The place is kept in a few named ones. Such a box is
// renamed 'free' (skip me) and filled with zeros; its length stays, so nothing
// after it moves and the film still plays.

const PLACE_BOXES = new Set(['\u00a9xyz', 'loci']);
const FOLDER_BOXES = new Set(['moov', 'trak', 'udta', 'meta', 'moof', 'traf']);
const XMP_BOX = 'be7acfcb97a942e89c71999491e3afac';
const PLACE_KEY = /location|gps/i;

const boxesIn = function* (bytes, from, to) {
    let at = from;
    while (at + 8 <= to) {
        let size = bytes.readUInt32BE(at);
        const name = bytes.toString('latin1', at + 4, at + 8);
        let head = 8;
        if (size === 1 && at + 16 <= to) {
            size = Number(bytes.readBigUInt64BE(at + 8));
            head = 16;
        } else if (size === 0) {
            size = to - at;
        }
        if (size < head || at + size > to) return; // not a box list from here on
        yield { name, start: at, body: at + head, end: at + size };
        at += size;
    }
};

const blank = (bytes, box) => {
    bytes.write('free', box.start + 4, 'latin1');
    bytes.fill(0, box.body, box.end);
};

// 'meta' has four more bytes before its boxes in MP4, and not in QuickTime.
const insideOf = (bytes, box) => {
    if (box.name !== 'meta') return box.body;
    const first = bytes.toString('latin1', box.body + 4, box.body + 8);
    return /^(hdlr|keys|ilst|free)$/.test(first) ? box.body : box.body + 4;
};

// Named facts (an iPhone writes the place this way): 'keys' lists the names,
// and the entries of 'ilst' carry the number of the name they belong to.
function blankNamedPlaces(bytes, boxes) {
    const keys = boxes.find((b) => b.name === 'keys');
    const list = boxes.find((b) => b.name === 'ilst');
    if (!keys || !list) return;
    const places = new Set();
    let number = 0;
    for (const key of boxesIn(bytes, keys.body + 8, keys.end)) {
        number += 1;
        if (PLACE_KEY.test(bytes.toString('latin1', key.body, key.end))) places.add(number);
    }
    for (const item of boxesIn(bytes, list.body, list.end)) {
        if (places.has(bytes.readUInt32BE(item.start + 4))) blank(bytes, item);
    }
}

function blankPlaces(bytes, from, to, depth = 0) {
    const boxes = [...boxesIn(bytes, from, to)];
    blankNamedPlaces(bytes, boxes);
    for (const box of boxes) {
        if (PLACE_BOXES.has(box.name)) blank(bytes, box);
        else if (box.name === 'uuid' && bytes.toString('hex', box.body, box.body + 16) === XMP_BOX) blank(bytes, box);
        else if (FOLDER_BOXES.has(box.name) && depth < 6) blankPlaces(bytes, insideOf(bytes, box), box.end, depth + 1);
    }
}

/** A copy of an MP4-family file with the place it was recorded blanked. */
function withoutPlace(buffer) {
    const bytes = Buffer.from(buffer);
    blankPlaces(bytes, 0, bytes.length);
    return bytes;
}

const isBoxFile = (bytes) => bytes.length >= 12 && bytes.toString('latin1', 4, 8) === 'ftyp';

/**
 * The file as it may be stored: { buffer, mimetype, extension, transform? }.
 * `anything` lets a file that is neither picture nor film through unchanged (a
 * PDF, a voice note); without it such a file is refused.
 */
async function cleanUpload({ buffer, mimetype }, { anything = false } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new UploadRefused();
    const kind = typeOf(buffer);
    if (kind === 'image/heic') {
        return { buffer, mimetype: 'image/jpeg', extension: '.jpg', transform: { format: 'jpg', transformation: [{ flags: 'force_strip' }] } };
    }
    if (kind?.startsWith('image/')) return cleanPicture(buffer);
    if (isBoxFile(buffer) && buffer.toString('latin1', 8, 12) !== 'avif' && buffer.toString('latin1', 8, 12) !== 'avis') {
        return { buffer: withoutPlace(buffer), mimetype, extension: null };
    }
    if (kind) return { buffer, mimetype, extension: null }; // WebM, Matroska
    if (anything) return { buffer, mimetype, extension: null };
    return cleanPicture(buffer);
}

/** Answers a picture that was refused, in its own words. True when it did. */
function answerRefused(res, err) {
    if (!(err instanceof UploadRefused)) return false;
    res.status(err.status).json({ success: false, code: err.code, message: err.message });
    return true;
}

module.exports = { answerRefused, cleanUpload, cleanPicture, withoutPlace, UploadRefused };
