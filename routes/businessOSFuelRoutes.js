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
const meters = require('../services/businessOS/fuelMeterService');
const board = require('../services/businessOS/fuelBoardService');

const { RIGHT } = require('../services/access/fuelBoardAccess');

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    const route = (act) => async (req, res) => {
        try {
            const out = await act(getPrisma(req), {
                businessProfileId: await getBusinessProfileId(req),
                locationId: req.params.locationId, grade: req.params.grade, body: req.body || {},
                actor: { id: req.user.id, username: req.user.username }, ipAddress: req.ip,
            }, req);
            return res.json({ success: true, ...out });
        } catch (err) {
            if (err && err.statusCode) return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
            logger.error({ err: { message: err && err.message, stack: err && err.stack } }, '[fuel] request failed');
            return res.status(500).json({ success: false, message: 'That did not work. Try again.' });
        }
    };
    const here = requirePermission(RIGHT, { outlet: 'param:locationId', useAssignedRights: true });
    router.get('/fuel/stations', requirePermission(RIGHT, {
        useAssignedRights: true,
        outlet: (req, scope) => {
            req.fuelStations = scope.outletsFor(RIGHT);
            return req.fuelStations ? req.fuelStations[0] : null;
        },
    }), route(async (prisma, { businessProfileId }, req) => ({
        ...await board.listStations(prisma, { businessProfileId, only: req.fuelStations || null }),
        // Whether one price for all of them is theirs to set.
        everyStation: !req.fuelStations,
    })));
    router.get('/fuel/stations/:locationId/grades/:grade/readings', here, route(meters.history));
    router.post('/fuel/stations/:locationId/grades/:grade/readings', here, route(meters.open));
    router.post('/fuel/stations/:locationId/grades/:grade/readings/:readingId/close', here, route((db, input, req) =>
        meters.close(db, { ...input, readingId: req.params.readingId })));
    router.put('/fuel/stations/:locationId/grades/:grade', here, route(board.sayGrade));
    router.delete('/fuel/stations/:locationId/grades/:grade', here, route(board.dropGrade));
    router.post('/fuel/stations/:locationId/still-right', here, route(board.stillRight));
    router.put('/fuel/grades/:grade/price', requirePermission(RIGHT, { outlet: 'business', useAssignedRights: true }), route(board.priceEverywhere));
};
