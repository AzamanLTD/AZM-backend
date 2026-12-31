// routes/businessOSHotelStaffRoutes.js
// =============================================================================
// A hotel's staff on their phones — mounted at /api/business-os
// (src/routes/index.js), ahead of the main Business OS router.
// services/hotelStaffService.
//
//   GET  /hotel/housekeeping/mine        hotel.housekeeping.manage
//        { mine, open, doneToday }: my tasks, ones nobody has, done today
//   POST /hotel/housekeeping/:id/take    hotel.housekeeping.manage
//        take a task nobody has, and start it (409 TASK_TAKEN otherwise)
//   POST /hotel/housekeeping/:id/done        hotel.housekeeping.manage
//        { note, photoUrl, checklistReview? } finish my task with an optional
//        { version, roomId, items: [{ task, done: true }] } review
//   POST /hotel/rooms/:id/problem        hotel.housekeeping.manage or hotel.front_desk.manage
//        { note, photoUrl } a repair task for the room, photo as "before"
//
// Every right can be given to any member of staff (Team).
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const logger = require('../src/config/logger');
const staff = require('../services/hotelStaffService');

const router = express.Router();
router.use('/hotel/housekeeping/mine', protect, protectActive);
router.use(/^\/hotel\/housekeeping\/[^/]+\/(take|done)$/, protect, protectActive);
router.use(/^\/hotel\/rooms\/[^/]+\/problem$/, protect, protectActive);

const getPrisma = (req) => req.app.get('prisma');
const getIo = (req) => (req.app && typeof req.app.get === 'function' ? (req.app.get('socketio') || req.app.get('io')) : undefined);

const { testingOwnerId } = require('../services/businessActor');
const asOwner = async (req, prisma, bpId) => Boolean(await testingOwnerId(prisma, req, bpId));

const handle = (fn) => async (req, res) => {
    try {
        if (!req.businessProfileId) {
            return res.status(403).json({ success: false, code: 'NO_BUSINESS', message: 'No business context found for this account.' });
        }
        return await fn(req, res, getPrisma(req), req.businessProfileId);
    } catch (err) {
        const status = err?.httpStatus || err?.statusCode;
        if (status && status < 500) return res.status(status).json({ success: false, code: err.code, message: err.message });
        logger.error({ err }, '[hotel/staff] request failed');
        return res.status(500).json({ success: false, code: 'HOTEL_STAFF_FAILED', message: 'This is unavailable right now.' });
    }
};

const CLEAN = 'hotel.housekeeping.manage';
const FRONT_DESK = 'hotel.front_desk.manage';
const assigned = { useAssignedRights: true, strictAssignments: true };
const authority = req => ({ actor: req.user, context: req.businessContext, locationId: req.access?.outletId });

router.get('/hotel/housekeeping/mine', requirePermission(CLEAN, {
    ...assigned,
    outlet: (req, scope) => {
        // A business-wide front desk role cannot widen an outlet-only cleaning role.
        req.cleaningOutlets = scope.outletsFor(CLEAN);
        return req.cleaningOutlets ? (req.cleaningOutlets[0] || scope.outletIds?.[0]) : null;
    },
}), handle(async (req, res, prisma, bpId) => {
    res.set('Cache-Control', 'no-store');
    const data = await staff.myRooms(prisma, {
        userId: req.user.id, businessProfileId: bpId, asOwner: await asOwner(req, prisma, bpId),
        locationIds: req.cleaningOutlets,
    });
    return res.json({ success: true, data });
}));

async function taskOutlet(req) {
    const task = await getPrisma(req).hotelHousekeepingTask.findFirst({
        where: { id: req.params.id, businessProfileId: req.businessProfileId },
        select: { room: { select: { locationId: true } } },
    });
    return task?.room?.locationId ?? null;
}

const taskAccess = requirePermission(CLEAN, { ...assigned, outlet: taskOutlet });
router.post('/hotel/housekeeping/:id/take', taskAccess, handle(async (req, res, prisma, bpId) => {
    const task = await staff.takeTask(prisma, {
        taskId: req.params.id, userId: req.user.id, businessProfileId: bpId, asOwner: await asOwner(req, prisma, bpId),
        authority: authority(req),
    });
    return res.json({ success: true, data: task });
}));

router.post('/hotel/housekeeping/:id/done', taskAccess, handle(async (req, res, prisma, bpId) => {
    const task = await staff.finishTask(prisma, {
        taskId: req.params.id, userId: req.user.id, businessProfileId: bpId, asOwner: await asOwner(req, prisma, bpId),
        note: req.body?.note, photoUrl: req.body?.photoUrl, checklistReview: req.body?.checklistReview,
        app: req.app, authority: authority(req),
    });
    return res.json({ success: true, data: task });
}));

router.post('/hotel/rooms/:id/problem', requirePermission([CLEAN, FRONT_DESK], {
    ...assigned,
    outlet: async req => {
        const room = await getPrisma(req).hotelRoom.findFirst({
            where: { id: req.params.id, businessProfileId: req.businessProfileId }, select: { locationId: true },
        });
        return room?.locationId ?? null;
    },
}), handle(async (req, res, prisma, bpId) => {
    const task = await staff.reportProblem(prisma, {
        roomId: req.params.id,
        userId: req.user.id,
        username: req.user.username || null,
        businessProfileId: bpId,
        authority: authority(req),
        viaFrontDesk: req.resolvedPermissions?.includes(FRONT_DESK) === true,
        note: req.body?.note,
        photoUrl: req.body?.photoUrl,
        io: getIo(req),
    });
    return res.status(201).json({ success: true, data: task });
}));

module.exports = router;
