// routes/businessOSFuelRoutes.js
// =============================================================================
// Fuel for the people at the station: what there is and what it costs. Mounted
// inside businessOSRoutes, so every path is under /api/business-os and passes
// its sign-in and rights. The rules are in services/businessOS/fuelBoardService.
//
// Each station's routes name their outlet, so a person who works at one
// station changes only that one. One price for all stations needs the right for
// the whole business.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const requests = require('../services/businessOS/fuelRequests');
const board = require('../services/businessOS/fuelBoardService');

const { RIGHT } = require('../services/access/fuelBoardAccess');

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    router.use('/fuel', (_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    const route = (act) => async (req, res) => {
        try {
            const out = await act(getPrisma(req), {
                businessProfileId: await getBusinessProfileId(req),
                locationId: req.params.locationId, grade: req.params.grade, body: req.body || {},
                actor: { id: req.user.id, username: req.user.username, role: req.user.role },
                context: req.businessContext, ipAddress: req.ip,
            }, req);
            return res.json({ success: true, ...out });
        } catch (err) {
            if (err && err.statusCode) return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
            logger.error({ err: { message: err && err.message, stack: err && err.stack } }, '[fuel] request failed');
            return res.status(500).json({ success: false, message: 'That did not work. Try again.' });
        }
    };
    const rights = { useAssignedRights: true, strictAssignments: true };
    const here = requirePermission(RIGHT, { ...rights, outlet: 'param:locationId' });
    const accessible = requirePermission(RIGHT, {
        ...rights,
        outlet: (req, scope) => {
            req.fuelStations = scope.outletsFor(RIGHT);
            // A worker with no Fuel rights still has an assignment. Let the
            // permission check reject that assignment instead of asking for an outlet.
            return req.fuelStations ? (req.fuelStations[0] || scope.outletIds?.[0]) : null;
        },
    });
    router.get('/fuel/requests', accessible, route(requests.queue));
    router.get('/fuel/stations/:locationId/requests/:id', here, route(requests.readRequest));
    router.post('/fuel/stations/:locationId/requests/:id/acknowledge', here, route(requests.acknowledge));
    router.get('/fuel/stations', accessible, route(async (prisma, { businessProfileId }, req) => ({
        ...await board.listStations(prisma, { businessProfileId, only: req.fuelStations || null }),
        // Whether one price for all of them is theirs to set.
        everyStation: !req.fuelStations,
    })));
    router.put('/fuel/stations/:locationId/grades/:grade', here, route(board.sayGrade));
    router.delete('/fuel/stations/:locationId/grades/:grade', here, route(board.dropGrade));
    router.post('/fuel/stations/:locationId/still-right', here, route(board.stillRight));
    router.put('/fuel/grades/:grade/price', requirePermission(RIGHT, { ...rights, outlet: 'business' }), route(board.priceEverywhere));
};
