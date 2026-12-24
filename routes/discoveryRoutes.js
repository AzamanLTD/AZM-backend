'use strict';
// =============================================================================
// MARKETPLACE MIX P1 — public cross-business item discovery routes.
//
// Authority: docs/MARKETPLACE_MIX_REDESIGN_2026-10-10.md §3.1.
//
// ROUTE CONTRACT: the approved plan specifies GET /api/discovery/items —
// this IS that endpoint (category, item query q, taxonomy, location filters,
// stable cursor pagination). The exploratory `/api/marketplace/mix/offers`
// sketch from the frontend PR #153 description is NOT implemented: the
// approved contract route wins, and no second parallel discovery API is
// introduced.
//
// Feature flag (P1 rollout: "backend discovery API … feature-flagged, no
// UI"): AZM_MARKETPLACE_DISCOVERY_ENABLED. Disabled by default — the route
// responds 404 (the surface is hidden, not advertised) until the owner
// flips the flag. The flag is read per-request, so runtime config tools
// and tests can toggle it without a process restart.
//
// Public, unauthenticated by contract (it must be browsable pre-login, like
// business search), rate-limited by the general limiter. Mutations: none —
// this surface is read-only.
// =============================================================================

const express = require('express');
const logger = require('../src/config/logger');
const discoveryService = require('../services/marketplace/discoveryService');
const { browseSubcategories } = require('../services/marketplace/browseSubcategories');
const signals = require('../services/marketplace/itemSignals');
const { protectActive } = require('../middleware/banGuardMiddleware');

const router = express.Router();

function discoveryEnabled() {
    return String(process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED || '').toLowerCase() === 'true';
}

router.get('/items', async (req, res) => {
    if (!discoveryEnabled()) {
        // Feature-flagged off: indistinguishable from an unknown route.
        return res.status(404).json({ success: false, message: 'Not found' });
    }
    const prisma = req.app.get('prisma');
    try {
        const result = await discoveryService.searchDiscoveryItems(prisma, req.query);
        return res.status(200).json({
            success: true,
            items: result.items,
            nextCursor: result.nextCursor,
            cache: result.cache,
        });
    } catch (err) {
        if (err instanceof discoveryService.DiscoveryParamError) {
            return res.status(422).json({
                success: false,
                message: err.message,
                field: err.field,
            });
        }
        logger.error({ err: err }, '[discovery/items] error');
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// ─── Browsing things across shops ────────────────────────────────────────────
// Behind the same switch, readable without signing in.
//
//   GET /subcategories        ?category=      (services/marketplace/browseSubcategories.js)
//
// 422 names the parameter that is wrong (`field`); 404 is an unknown thing.

const whenEnabled = (req, res, next) => (discoveryEnabled()
    ? next() : res.status(404).json({ success: false, message: 'Not found' }));

const answer = (read) => async (req, res) => {
    try {
        const result = await read(req.app.get('prisma'), req);
        if (!result) return res.status(404).json({ success: false, code: 'ITEM_NOT_FOUND', message: 'This item is no longer here.' });
        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        if (err instanceof discoveryService.DiscoveryParamError) {
            return res.status(422).json({ success: false, message: err.message, field: err.field });
        }
        logger.error({ err }, `[discovery${req.route.path}] error`);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
};

router.get('/subcategories', whenEnabled, answer(async (prisma, req) => (
    { categories: await browseSubcategories(prisma, req.query) })));

// ─── What a person did with things ───────────────────────────────────────────
// Signed in, behind the same switch (services/marketplace/itemSignals.js).
//
//   POST   /signals           { batchId, events: [{ itemId, kind: SEEN | OPENED | ASKED }] }
//   PUT    /items/:id/save    DELETE takes it back
//   PUT    /items/:id/hide    DELETE takes it back

const person = [whenEnabled, protectActive]; // signs in first, then refuses a banned person's writes
const act = (run) => async (req, res) => {
    try {
        return res.status(200).json({ success: true, ...await run(req.app.get('prisma'), req) });
    } catch (err) {
        if (err instanceof signals.SignalError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, `[discovery${req.route.path}] error`);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
};

router.post('/signals', ...person, act((prisma, req) => signals.recordBatch(prisma, req.user.id, req.body)));
for (const [name, mark] of [['save', 'savedAt'], ['hide', 'hiddenAt']]) {
    const set = (on) => act(async (prisma, req) => ({ id: req.params.id, ...await signals.setMark(prisma, req.user.id, req.params.id, mark, on) }));
    router.put(`/items/:id/${name}`, ...person, set(true));
    router.delete(`/items/:id/${name}`, ...person, set(false));
}

module.exports = router;
