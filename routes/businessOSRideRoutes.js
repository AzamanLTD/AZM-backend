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
const trips = require('../services/businessOS/rideTripService');
const crew = require('../services/businessOS/crewService');
const cargo = require('../services/businessOS/cargoService');
const { setAtWorkshop } = require('../services/businessOS/repairWorkshop');
const { TransitOpsService } = require('../services/businessOS/transitOpsService');

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    // A refusal keeps its code and what the page needs beside it. Anything
    // else is logged and answered without its inside.
    const failed = (res, err) => {
        const status = err && (err.statusCode || err.httpStatus);
        if (status) return res.status(status).json({ success: false, ...(err.code ? { code: err.code } : {}), message: err.message, ...(err.detail || {}) });
        logger.error({ err: { message: err && err.message, stack: err && err.stack } }, '[ride] request failed');
        return res.status(500).json({ success: false, message: 'That did not work. Try again.' });
    };
    const route = (act) => async (req, res) => {
        try {
            const out = await act(req, { prisma: getPrisma(req), businessProfileId: await getBusinessProfileId(req) });
            const { status = 200, ...body } = out || {};
            return res.status(status).json({ success: true, ...body });
        } catch (err) { return failed(res, err); }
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

    // ── Repairs: gone to the workshop, and back ──────────────────────────────
    const runRepairs = requirePermission('transit.maintenance.manage');
    for (const [path, gone] of [['workshop', true], ['back', false]]) {
        router.post(`/transit/fleet/maintenance/:id/${path}`, runRepairs, route((req, { prisma, businessProfileId }) => setAtWorkshop(prisma, {
            businessProfileId, maintenanceId: req.params.id, gone,
        })));
    }

    // ── Trips and regular routes ─────────────────────────────────────────────
    const seeTrips = requirePermission('transit.trips.view');
    const runTrips = requirePermission('transit.trips.manage');

    // ?date=YYYY-MM-DD: that day's trips, soonest first, with seats and crew.
    // Without it, the plain list older pages read: today and after first.
    router.get('/transit/trips', seeTrips, async (req, res, next) => {
        if (req.query.date !== undefined) return next();
        try {
            return res.json(await trips.tripList(getPrisma(req), { businessProfileId: await getBusinessProfileId(req) }));
        } catch (err) {
            return failed(res, err);
        }
    }, route(async (req, { prisma, businessProfileId }) => ({
        date: req.query.date, trips: await trips.tripsOfDay(prisma, { businessProfileId, date: req.query.date }),
    })));

    router.post('/transit/routes', runTrips, route(async (req, { prisma, businessProfileId }) => ({
        status: 201, template: await trips.createRoute(prisma, { businessProfileId, body: req.body || {} }),
    })));
    router.patch('/transit/routes/:id', runTrips, route(async (req, { prisma, businessProfileId }) => ({
        template: await trips.changeRoute(prisma, { businessProfileId, routeId: req.params.id, body: req.body || {} }),
    })));
    router.post('/transit/routes/generate-trips', runTrips, route(async (req, { prisma, businessProfileId }) => {
        const { templateId, startDate, daysAhead } = req.body || {};
        if (!templateId || !startDate) throw refusal(400, 'ROUTE_REQUIRED', 'Choose the route and the first day.');
        return { status: 201, ...await trips.generateTrips(prisma, { businessProfileId, templateId, startDate, daysAhead }) };
    }));

    // ── The crew ─────────────────────────────────────────────────────────────
    const runCrew = requirePermission('transit.drivers.manage');

    // Body { employeeId | asOwner: true, tripId, role: DRIVER | CONDUCTOR }.
    router.post('/transit/drivers/assign', runCrew, route(async (req, { prisma, businessProfileId }) => {
        const assignment = await new TransitOpsService(prisma).assignDriver({ ...req.body, businessProfileId });
        const told = await crew.tellCrew(req.app, { rows: [assignment], kind: 'NEW', except: req.user.id });
        return { status: 201, assignment, told: told > 0 };
    }));
    router.delete('/transit/drivers/:id', runCrew, route(async (req, { prisma, businessProfileId }) => {
        const { row, removed } = await crew.takeOff(prisma, { businessProfileId, assignmentId: req.params.id });
        const told = removed ? await crew.tellCrew(req.app, { rows: [row], kind: 'REMOVED', except: req.user.id }) : 0;
        return { removed, told: told > 0 };
    }));
    // One's own journey: being signed in is the right, the row must be one's own.
    router.post('/transit/drivers/my-schedule/:id/check-in', async (req, res) => {
        try {
            return res.json({ success: true, assignment: await crew.checkIn(getPrisma(req), { userId: req.user.id, assignmentId: req.params.id }) });
        } catch (err) { return failed(res, err); }
    });

    // ── Parcels ──────────────────────────────────────────────────────────────
    const seeCargo = requirePermission('transit.cargo.view');
    const runCargo = requirePermission('transit.cargo.manage');
    const limits = require('../services/businessOS/parcelLimits');
    router.get('/transit/parcel-limits', runCargo, route(async (req, { prisma, businessProfileId }) => ({
        parcelLimits: await limits.settings(prisma, businessProfileId),
    })));
    router.put('/transit/parcel-limits', runCargo, route(async (req, { prisma, businessProfileId }) => ({
        parcelLimits: await limits.settings(prisma, businessProfileId, req.body || {}, { actor: req.user, context: req.businessContext }),
    })));
    // What was saved, then the two people told, then the parcel as pages see it.
    const saved = async (req, { parcel, changed = true, ...more }, kind) => {
        if (changed && kind) await cargo.tellParcels(req.app.get('notificationService'), [parcel], kind);
        return { parcel: cargo.parcelView(parcel), changed, ...more };
    };

    // ?tripId= ?status= ?waybill= (a scanned or typed number)
    router.post('/transit/parcel-requests/:id/decline', runCargo, route(async (req, { prisma, businessProfileId }) => {
        req.res.set('Cache-Control', 'private, no-store');
        const request = await require('../services/businessOS/parcelRequests').decline(prisma, {
            businessProfileId, actor: req.user, context: req.businessContext, id: req.params.id, reason: req.body?.reason, app: req.app,
        });
        return { request };
    }));
    router.get('/transit/parcel-requests', runCargo, (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        next();
    }, route((req, { prisma, businessProfileId }) =>
        require('../services/businessOS/parcelRequests').waiting(prisma, businessProfileId, req.query.tripId, req.query.cursor)));
    // Both intake and renewal can return a collection code. Keep all staff
    // parcel responses, including the manifest, out of shared device caches.
    router.use('/transit/cargo', (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        next();
    });
    router.get('/transit/cargo', seeCargo, route(async (req, { prisma, businessProfileId }) => ({
        parcels: await cargo.listParcels(prisma, { businessProfileId, tripId: req.query.tripId, status: req.query.status, waybill: req.query.waybill }),
    })));
    router.get('/transit/cargo/:id', seeCargo, route((req, { prisma, businessProfileId }) => {
        const priceHistory = req.resolvedPermissions?.some(key => key === '*' || key === 'transit.cargo.manage') === true;
        return cargo.openParcel(prisma, { businessProfileId, parcelId: req.params.id, actor: req.user, priceHistory });
    }));
    router.post('/transit/cargo/:id/review', runCargo, route((req, { prisma, businessProfileId }) => {
        return cargo.reviewHandover(prisma, {
            businessProfileId, parcelId: req.params.id, body: req.body || {}, actor: req.user, context: req.businessContext,
        });
    }));
    router.post('/transit/cargo/:id/transfer', runCargo, route(async (req, { prisma, businessProfileId }) => {
        return saved(req, await cargo.transferParcel(prisma, {
            businessProfileId, parcelId: req.params.id, body: req.body || {}, actor: req.user, context: req.businessContext,
        }), 'TRANSFER');
    }));
    router.post('/transit/cargo', runCargo, route(async (req, { prisma, businessProfileId }) => {
        const { parcel, handoverCode } = await cargo.addParcel(prisma, {
            businessProfileId, body: req.body || {}, actor: req.user, context: req.businessContext,
        });
        const { changed, ...out } = await saved(req, { parcel, handoverCode }, 'CREATED');
        void changed;
        return out;
    }));
    router.post('/transit/cargo/move', runCargo, route(async (req, { prisma, businessProfileId }) => {
        const { parcelIds, tripId } = req.body || {};
        const { trip, parcels } = await cargo.moveParcels(prisma, {
            businessProfileId, parcelIds, tripId, actor: req.user, context: req.businessContext, body: req.body || {},
        });
        await cargo.tellParcels(req.app.get('notificationService'), parcels, 'MOVED');
        return { moved: parcels.length, trip, parcels: parcels.map(cargo.parcelView) };
    }));
    router.patch('/transit/cargo/:id', runCargo, route(async (req, { prisma, businessProfileId }) => ({
        parcel: await cargo.setPrice(prisma, {
            businessProfileId, parcelId: req.params.id, priceGhs: req.body?.priceGhs,
            actor: req.user, context: req.businessContext, body: req.body || {},
        }),
    })));
    router.patch('/transit/cargo/:id/status', runCargo, route(async (req, { prisma, businessProfileId }) => {
        const { status, reason } = req.body || {};
        const out = await cargo.setStatus(prisma, {
            businessProfileId, parcelId: req.params.id, status, reason, actor: req.user, context: req.businessContext, body: req.body || {},
        });
        return saved(req, out, ['IN_TRANSIT', 'DELIVERED', 'RETURNED', 'LOST'].includes(status) ? status : null);
    }));
    router.patch('/transit/cargo/:id/proof', runCargo, route(async (req, { prisma, businessProfileId }) => {
        const out = await saved(req, await cargo.attachProof(prisma, {
            businessProfileId, parcelId: req.params.id, url: (req.body || {}).proofOfDeliveryUrl, actor: req.user,
            context: req.businessContext, body: req.body || {},
        }), 'DELIVERED');
        return { ...out, cargo: out.parcel };
    }));
    router.post('/transit/cargo/:id/handover', runCargo, route(async (req, { prisma, businessProfileId }) => saved(req, await cargo.handOver(prisma, {
        businessProfileId, parcelId: req.params.id, code: (req.body || {}).code, actor: req.user,
        context: req.businessContext, body: req.body || {},
    }), 'DELIVERED')));
    router.post('/transit/cargo/:id/code', runCargo, route(async (req, { prisma, businessProfileId }) => {
        return saved(req, await cargo.renewCode(prisma, {
            businessProfileId, parcelId: req.params.id, actor: req.user, context: req.businessContext, body: req.body || {},
        }), 'NEW_CODE');
    }));
};
