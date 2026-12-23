// routes/businessOSPresenceRoutes.js
// =============================================================================
// Presence for a business, mounted under /api/business-os (so behind the
// Business OS readiness gate, which also installs the Presence tables).
//
//   presence.beacons.manage — register, edit, rotate and retire beacons
//   presence.view           — see who is here now
//
// The business is the one requirePermission resolves for the caller (owner,
// active employee, or a validated admin view; read-only admin roles may only
// read). A business id in the request is never trusted.
//
// While GlobalSettings.presenceEnabled is off, reads answer
// { enabled: false } with empty lists and writes are refused with 409
// PRESENCE_DISABLED, so the portal can say plainly that presence is not on.
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { checkBan } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { audit } = require('../utils/audit');
const logger = require('../src/config/logger');
const registry = require('../services/presence/beaconRegistryService');
const { presentNow } = require('../services/presence/presentNowService');
const { isPresenceEnabled } = require('../services/presence/presenceFlag');
const { platformUuid, platformEddystoneNamespace } = require('../services/presence/beaconKey');

const router = express.Router();

const MANAGE = 'presence.beacons.manage';
const VIEW = 'presence.view';

const getPrisma = (req) => req.app.get('prisma');

function send(res, err) {
    if (err && err.httpStatus) {
        return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err }, '[presence] business request failed');
    return res.status(500).json({ success: false, code: 'PRESENCE_FAILED', message: 'Presence is unavailable right now.' });
}

function requireBusiness(req) {
    if (!req.businessProfileId) {
        const err = new Error('No business context found for this account.');
        err.httpStatus = 403;
        err.code = 'NO_BUSINESS';
        throw err;
    }
    return req.businessProfileId;
}

const read = (handler, whenOff) => async (req, res) => {
    try {
        const prisma = getPrisma(req);
        const bpId = requireBusiness(req);
        if (!(await isPresenceEnabled(prisma))) {
            return res.json({ success: true, enabled: false, ...(await whenOff(prisma, bpId, req)) });
        }
        return res.json({ success: true, enabled: true, ...(await handler(prisma, bpId, req)) });
    } catch (err) {
        return send(res, err);
    }
};

const write = (handler, status = 200) => async (req, res) => {
    try {
        const prisma = getPrisma(req);
        const bpId = requireBusiness(req);
        if (!(await isPresenceEnabled(prisma))) {
            return res.status(409).json({
                success: false,
                code: 'PRESENCE_DISABLED',
                message: 'Presence is not switched on for Azaman yet. Nothing was changed.',
            });
        }
        const body = await handler(prisma, bpId, req);
        return res.status(status).json({ success: true, ...body });
    } catch (err) {
        return send(res, err);
    }
};

const auditBeacon = (prisma, req, action, targetId, metadata) => audit(prisma, {
    actorId: req.user?.id || null,
    actorName: req.user?.username || null,
    action,
    targetType: 'PRESENCE_BEACON',
    targetId,
    metadata,
    ipAddress: req.ip,
});

// GET /api/business-os/presence/beacons?locationId=
router.get('/presence/beacons', protect, requirePermission(MANAGE), read(
    (prisma, bpId, req) => registry.listBeacons(prisma, bpId, { locationId: req.query.locationId || null }),
    async (prisma, bpId) => ({
        platformIbeaconUuid: platformUuid(),
        platformEddystoneNamespace: platformEddystoneNamespace(),
        locations: [],
        beacons: [],
    }),
));

// POST /api/business-os/presence/beacons
router.post('/presence/beacons', protect, checkBan, requirePermission(MANAGE), write(async (prisma, bpId, req) => {
    const beacon = await registry.registerBeacon(prisma, bpId, req.body || {}, { actorId: req.user?.id || null });
    await auditBeacon(prisma, req, 'PRESENCE_BEACON_REGISTERED', beacon.id, {
        businessProfileId: bpId, locationId: beacon.locationId, beaconKey: beacon.beaconKey,
    });
    return { beacon };
}, 201));

// PATCH /api/business-os/presence/beacons/:id
router.patch('/presence/beacons/:id', protect, checkBan, requirePermission(MANAGE), write(async (prisma, bpId, req) => {
    const beacon = await registry.updateBeacon(prisma, bpId, req.params.id, req.body || {});
    return { beacon };
}));

// POST /api/business-os/presence/beacons/:id/rotate
router.post('/presence/beacons/:id/rotate', protect, checkBan, requirePermission(MANAGE), write(async (prisma, bpId, req) => {
    const result = await registry.rotateBeacon(prisma, bpId, req.params.id, req.body || {}, { actorId: req.user?.id || null });
    await auditBeacon(prisma, req, 'PRESENCE_BEACON_ROTATED', result.beacon.id, {
        businessProfileId: bpId, retiredId: result.retiredId, beaconKey: result.beacon.beaconKey,
    });
    return result;
}));

// DELETE /api/business-os/presence/beacons/:id — soft retire.
router.delete('/presence/beacons/:id', protect, checkBan, requirePermission(MANAGE), write(async (prisma, bpId, req) => {
    const result = await registry.retireBeacon(prisma, bpId, req.params.id);
    await auditBeacon(prisma, req, 'PRESENCE_BEACON_RETIRED', result.retiredId, { businessProfileId: bpId });
    return result;
}));

// GET /api/business-os/presence/present-now?locationId=
router.get('/presence/present-now', protect, requirePermission(VIEW), read(
    (prisma, bpId, req) => presentNow(prisma, bpId, { locationId: req.query.locationId || null }),
    async () => ({
        generatedAt: new Date().toISOString(),
        locations: [],
        customers: [],
        staff: [],
        counts: { customers: 0, staff: 0 },
    }),
));

module.exports = router;
