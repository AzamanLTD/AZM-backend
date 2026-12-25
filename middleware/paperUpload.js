// middleware/paperUpload.js
// The four papers of a vendor application, kept privately. Read into memory:
// a paper is never written to this server's disk, which serves its uploads.
'use strict';

const multer = require('multer');
const logger = require('../src/config/logger');
const { keepPaper, answerPaperError } = require('../services/privatePapers');

const FIELDS = ['idFront', 'idBack', 'selfie', 'addressProof'];

const readPapers = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: FIELDS.length } })
    .fields(FIELDS.map((name) => ({ name, maxCount: 1 })));

/**
 * { success, urls: { idFront, idBack, selfie, addressProof } }: the names to
 * send with POST /api/vendor/apply. They open nothing by themselves.
 */
async function savePapers(req, res) {
    try {
        const sent = FIELDS.filter((field) => req.files?.[field]?.[0]);
        const urls = {};
        for (const field of sent) urls[field] = await keepPaper(req.files[field][0], req.user.id);
        logger.info({ userId: req.user.id, keys: sent }, 'Vendor: documents uploaded');
        return res.status(200).json({ success: true, urls });
    } catch (err) {
        if (answerPaperError(res, err)) return undefined;
        logger.error({ err }, 'Vendor docs upload error');
        return res.status(500).json({ success: false, message: 'Upload failed' });
    }
}

module.exports = { readPapers, savePapers };
