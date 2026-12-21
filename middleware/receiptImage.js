'use strict';

const multer = require('multer');
const sharp = require('sharp');

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fileSize: 3 * 1024 * 1024 + 1, fields: 6, fieldSize: 1024 },
}).single('receipt');

// Decode and re-encode so neither private EXIF/GPS nor arbitrary appended
// data travels with the receipt. Bake the display orientation into the pixels.
async function cleanReceipt(file) {
    const format = { 'image/jpeg': 'jpeg', 'image/png': 'png' }[file?.mimetype];
    if (!format) return false;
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

module.exports = uploadReceipt;
