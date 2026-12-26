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
const board = require('../services/businessOS/fuelBoardService');
const { resolveOutletScope } = require('../services/access/outletScope');

const RIGHT = 'fuel.board.manage';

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
    const here = requirePermission(RIGHT, { outlet: 'param:locationId' });
    // Somebody who works at some stations sees those; null is all of them.
    const stationsOf = async (req) => {
        const scope = await resolveOutletScope(getPrisma(req), { userId: req.user.id, businessProfileId: req.businessProfileId, isOwner: req.businessContext.isBusinessOwner });
        return scope.limited ? scope.outletIds.filter((id) => scope.can(RIGHT, id)) : null;
    };

    router.get('/fuel/stations', requirePermission(RIGHT, {
        outlet: async (req) => {
            req.fuelStations = await stationsOf(req);
            return req.fuelStations ? req.fuelStations[0] : null;
        },
    }), route(async (prisma, { businessProfileId }, req) => ({
        ...await board.listStations(prisma, { businessProfileId, only: req.fuelStations || null }),
        // Whether one price for all of them is theirs to set.
        everyStation: !req.fuelStations,
    })));
    router.put('/fuel/stations/:locationId/grades/:grade', here, route(board.sayGrade));
    router.delete('/fuel/stations/:locationId/grades/:grade', here, route(board.dropGrade));
    router.post('/fuel/stations/:locationId/still-right', here, route(board.stillRight));
    router.put('/fuel/grades/:grade/price', requirePermission(RIGHT, { outlet: 'business' }), route(board.priceEverywhere));
};
