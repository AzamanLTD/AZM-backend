// routes/accessRoutes.js
// =============================================================================
// /api/access: who may do what, for the signed-in person (13 Dec 2026).
//
//   GET /api/access/me[?business=<id>]
//     The person's access in every business they act on: owner, employee or
//     collaborator, with whole-business keys, per-outlet keys, limits and the
//     outlets they are limited to. One shape for the portal, the app and the
//     terminal. It is for the INTERFACE only (what to show); the server checks
//     every request again and never trusts a list a client holds.
//     Answers 304 when `If-None-Match` carries the current ETag.
//
// Read-only. Nothing here changes a right.
// =============================================================================
'use strict';

const express = require('express');
const logger = require('../src/config/logger');
const { protect } = require('../middleware/authMiddleware');
const { resolveEffectiveAccess, etagOf } = require('../services/access/effectiveRights');

const router = express.Router();

router.get('/me', protect, async (req, res) => {
    try {
        if (!req.user || !req.user.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
        const business = req.query.business === undefined ? null : String(req.query.business).trim().slice(0, 64) || null;
        const prisma = req.app.get('prisma');
        const access = await resolveEffectiveAccess(prisma, req.user.id, { businessId: business });
        const etag = etagOf(access);
        res.set('ETag', etag);
        res.set('Cache-Control', 'private, no-cache');
        if (req.headers['if-none-match'] === etag) return res.status(304).end();
        return res.json({ success: true, ...access });
    } catch (err) {
        logger.error({ err }, '[access/me] failed');
        return res.status(500).json({ success: false, message: 'Could not read your access. Please try again.' });
    }
});

module.exports = router;
