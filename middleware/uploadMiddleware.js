'use strict';

const multer = require('multer');
const path = require('node:path');

// A rejected trade must leave no original in the public uploads directory.
// Flutter's multipart client can use octet-stream. Decode the actual bytes
// after membership and order checks, before storing anything.
const formats = new Map([
    ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
    ['.png', 'image/png'], ['.webp', 'image/webp'],
]);

module.exports = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fields: 1, fieldSize: 32, fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const type = formats.get(path.extname(file.originalname).toLowerCase());
        if (!type || (file.mimetype !== type && file.mimetype !== 'application/octet-stream')) {
            return cb(new Error('Choose a JPEG, PNG or WebP image.'));
        }
        cb(null, true);
    },
});
