// routes/presenceRoutes.js
// =============================================================================
// Presence for the app, mounted at /api/presence. Every route needs a signed-in
// person. Contract and rules: services/presence/presenceService.js.
//
// GlobalSettings.presenceEnabled gates everything except GET /status, which
// the app reads to decide whether to show presence at all. While the switch is
// off the other routes answer 404 PRESENCE_DISABLED, as if they did not exist.
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { checkBan } = require('../middleware/banGuardMiddleware');
const logger = require('../src/config/logger');
const presence = require('../services/presence/presenceService');
const { isPresenceEnabled, disabledError } = require('../services/presence/presenceFlag');

const router = express.Router();

const getPrisma = (req) => req.app.get('prisma');

function send(res, err) {
    if (err && err.httpStatus) {
        return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err }, '[presence] request failed');
    return res.status(500).json({ success: false, code: 'PRESENCE_FAILED', message: 'Presence is unavailable right now.' });
}

/** 404 PRESENCE_DISABLED unless presence is switched on. Reads nothing else. */
async function requireOn(req, res, next) {
    if (await isPresenceEnabled(getPrisma(req))) return next();
    return send(res, disabledError());
}

/** The handler's result, as { success: true, ...result }. */
const answer = (handler) => async (req, res) => {
    try {
        const body = await handler(getPrisma(req), req);
        return res.status(200).json({ success: true, ...body });
    } catch (err) {
        return send(res, err);
    }
};

// Reads: signed in and switched on. Writes: also not banned.
const reads = [protect, requireOn];
const writes = [protect, requireOn, checkBan];

// GET /api/presence/status — { enabled, consentVersion }. Always answers.
router.get('/status', protect, async (req, res) => {
    const enabled = await isPresenceEnabled(getPrisma(req));
    return res.json({ success: true, enabled, consentVersion: presence.CONSENT_VERSION });
});

// GET/PUT /api/presence/preferences — the person's presence choices.
router.get('/preferences', reads, answer((prisma, req) => presence.getPreferences(prisma, req.user.id)));
router.put('/preferences', writes, answer((prisma, req) => presence.savePreferences(prisma, req.user.id, req.body || {})));

// POST /api/presence/challenge — { challengeId, nonce, expiresAt }.
router.post('/challenge', writes, answer((prisma, req) => presence.issueChallenge(prisma, req.user.id)));

router.post('/discover', writes, answer((prisma, req) => presence.discover(prisma, req.user.id, req.body || {})));

// POST /api/presence/resolve — { candidates, presenceToken, tokenExpiresAt, session }.
router.post('/resolve', writes, answer((prisma, req) => presence.resolve(prisma, req.user.id, req.body || {})));

// GET /api/presence/me — { enabled, session }.
router.get('/me', reads, answer(async (prisma, req) => ({
    enabled: true,
    session: await presence.currentSession(prisma, req.user.id),
})));

// POST /api/presence/end — ends the person's open sessions. { ended }.
router.post('/end', writes, answer(async (prisma, req) => ({
    ended: await presence.endSessions(prisma, req.user.id),
})));

// POST /api/presence/events — { accepted, duplicates }.
router.post('/events', writes, answer((prisma, req) => presence.recordEvents(prisma, req.user.id, req.body || {})));

module.exports = router;
