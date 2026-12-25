'use strict';

const { createHash } = require('node:crypto');
const multer = require('multer');
const sharp = require('sharp');

const MAX_PICTURES = 6;
const LIMITS = { fileSize: 3 * 1024 * 1024 + 1, fields: 6, fieldSize: 1024 };
const upload = multer({ storage: multer.memoryStorage(), limits: { ...LIMITS, files: 1 } }).single('receipt');
const uploadOne = multer({ storage: multer.memoryStorage(), limits: { ...LIMITS, files: 1 } }).single('photo');
const uploadMany = multer({ storage: multer.memoryStorage(), limits: { ...LIMITS, files: MAX_PICTURES, fields: 10 } }).array('receipt', MAX_PICTURES);

// Decode and re-encode so neither private EXIF/GPS nor arbitrary appended
// data travels with the receipt. Bake the display orientation into the pixels.
async function cleanReceipt(file) {
    const format = { 'image/jpeg': 'jpeg', 'image/png': 'png' }[file?.mimetype];
    if (!format) return false;
    // Of the file as it arrived, before it is cleaned.
    file.sha256 = createHash('sha256').update(file.buffer).digest('hex');
    try {
        const image = sharp(file.buffer, { limitInputPixels: 16000000, failOn: 'warning' });
        const info = await image.metadata();
        if (info.format !== format || (info.pages ?? 1) !== 1) return false;
        const bytes = await image.rotate().resize({ width: 3000, height: 3000,
            fit: 'inside', withoutEnlargement: true }).toFormat(format).toBuffer();
        if (bytes.length > 3 * 1024 * 1024) return false;
        file.buffer = bytes;
        return true;
    } catch {
        return false;
    }
}

const uploadReceipt = (req, res, next) => upload(req, res, async err => {
    const oversized = err?.code === 'LIMIT_FILE_SIZE' || req.file?.size > 3 * 1024 * 1024;
    if (err || oversized || !(await cleanReceipt(req.file))) {
        return res.status(oversized ? 413 : 400).json({
            success: false, code: 'INVALID_RECEIPT', message: 'Choose a JPEG or PNG receipt up to 3 MiB and 16 megapixels.',
        });
    }
    next();
});

/** One private photo of a paper (field `photo`), cleaned the same way. */
const uploadPaperPhoto = (req, res, next) => uploadOne(req, res, async err => {
    const oversized = err?.code === 'LIMIT_FILE_SIZE' || req.file?.size > 3 * 1024 * 1024;
    if (err || oversized || !(await cleanReceipt(req.file))) {
        return res.status(oversized ? 413 : 400).json({
            success: false, code: 'INVALID_PHOTO', message: 'Choose a JPEG or PNG photo up to 3 MiB and 16 megapixels.',
        });
    }
    next();
});

/** One to six pictures, in the order they were sent: a message that does not fit one screen. */
const uploadReceipts = (req, res, next) => uploadMany(req, res, async err => {
    const files = req.files ?? [];
    if (err && ['LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE'].includes(err.code)) {
        return res.status(400).json({ success: false, code: 'TOO_MANY_PICTURES', message: `Send at most ${MAX_PICTURES} pictures.` });
    }
    const oversized = err?.code === 'LIMIT_FILE_SIZE' || files.some(file => file.size > 3 * 1024 * 1024);
    let clean = !err && !oversized && files.length > 0;
    // One after another: decoding six large pictures at once would hold them all.
    for (const file of clean ? files : []) clean = clean && await cleanReceipt(file);
    if (!clean) {
        return res.status(oversized ? 413 : 400).json({
            success: false, code: 'INVALID_RECEIPT', message: 'Choose JPEG or PNG pictures up to 3 MiB and 16 megapixels each.',
        });
    }
    next();
});

module.exports = uploadReceipt;
module.exports.uploadReceipts = uploadReceipts;
module.exports.uploadPaperPhoto = uploadPaperPhoto;
