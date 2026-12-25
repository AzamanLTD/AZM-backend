// routes/businessOSRideRoutes.js
// =============================================================================
// Ride for the people running coaches: a vehicle's page and papers, trips by
// day, the crew, the workshop and parcels. Mounted inside businessOSRoutes, so
// every path is under /api/business-os and passes its sign-in and rights.
//
// Thin on purpose: the rules are in services/businessOS/. Who acts comes from
// the session and which business from getBusinessProfileId, never the body.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { isAdminLookingIn } = require('../services/testingBusiness');
const { uploadPaperPhoto } = require('../middleware/receiptImage');
const { refusal } = require('../services/businessOS/rideTrips');
const vehicles = require('../services/businessOS/vehicleService');
const papers = require('../services/businessOS/vehiclePapers');

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    // A refusal keeps its code and what the page needs beside it. Anything
    // else is logged and answered without its inside.
    const route = (act) => async (req, res) => {
        try {
            const out = await act(req, { prisma: getPrisma(req), businessProfileId: await getBusinessProfileId(req) });
            const { status = 200, ...body } = out || {};
            return res.status(status).json({ success: true, ...body });
        } catch (err) {
            const status = err && (err.statusCode || err.httpStatus);
            if (status && err.code) {
                return res.status(status).json({ success: false, code: err.code, message: err.message, ...(err.detail || {}) });
            }
            logger.error({ err: { message: err && err.message, stack: err && err.stack } }, '[ride] request failed');
            return res.status(500).json({ success: false, message: 'That did not work. Try again.' });
        }
    };

    // ── Vehicles ─────────────────────────────────────────────────────────────
    const seeVehicles = requirePermission('transit.fleet.view');
    const runVehicles = requirePermission('transit.fleet.manage');

    router.post('/transit/fleet', runVehicles, route(async (req, { prisma, businessProfileId }) => ({
        status: 201, vehicle: await vehicles.createVehicle(prisma, { businessProfileId, body: req.body || {} }),
    })));
    router.get('/transit/vehicles/:id', seeVehicles, route((req, { prisma, businessProfileId }) => vehicles.vehiclePage(prisma, {
        businessProfileId, vehicleId: req.params.id,
    })));

    router.patch('/transit/vehicles/:id', runVehicles, route(async (req, { prisma, businessProfileId }) => {
        // Off and back on the road has its own route, which answers the coming trips.
        const { isActive, ...body } = req.body || {};
        void isActive;
        return { vehicle: await vehicles.updateVehicle(prisma, { businessProfileId, vehicleId: req.params.id, body, versionRequired: true }) };
    }));

    // ACTIVE is on the road, anything else is off it. The answer has the coming
    // trips with passengers, for the owner to move, cancel or keep.
    router.patch('/transit/vehicles/:id/status', runVehicles, route((req, { prisma, businessProfileId }) => {
        const { status } = req.body || {};
        if (!status) throw refusal(400, 'STATUS_REQUIRED', 'Say whether the vehicle is on the road.');
        return vehicles.setOnRoad(prisma, { businessProfileId, vehicleId: req.params.id, onRoad: String(status).toUpperCase() === 'ACTIVE' });
    }));

    // ── Papers. The photo is private: never cached, never for an admin looking in.
    const paperOf = (req, businessProfileId) => ({ businessProfileId, vehicleId: req.params.id, paperId: req.params.paperId });
    const privately = (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        if (isAdminLookingIn(req)) return res.status(403).json({ success: false, message: 'Use a workplace account.' });
        return next();
    };

    router.post('/transit/vehicles/:id/papers', runVehicles, route(async (req, { prisma, businessProfileId }) => ({
        status: 201, paper: await papers.addPaper(prisma, { businessProfileId, vehicleId: req.params.id, body: req.body || {} }),
    })));
    router.patch('/transit/vehicles/:id/papers/:paperId', runVehicles, route(async (req, { prisma, businessProfileId }) => ({
        paper: await papers.changePaper(prisma, { ...paperOf(req, businessProfileId), body: req.body || {} }),
    })));
    router.delete('/transit/vehicles/:id/papers/:paperId', runVehicles, route(async (req, { prisma, businessProfileId }) => {
        await papers.removePaper(prisma, paperOf(req, businessProfileId));
    }));
    router.get('/transit/vehicles/:id/papers/:paperId/photo', privately, runVehicles, route((req, { prisma, businessProfileId }) => papers.openPhoto(prisma, paperOf(req, businessProfileId))));
    router.post('/transit/vehicles/:id/papers/:paperId/photo', privately, runVehicles, uploadPaperPhoto, route((req, { prisma, businessProfileId }) => papers.savePhoto(prisma, {
        ...paperOf(req, businessProfileId), file: req.file, userId: req.user.id,
    })));
};
