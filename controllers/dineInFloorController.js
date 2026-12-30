// controllers/dineInFloorController.js
// =============================================================================
// The waiter's phone: /api/dine-in/floor (services/dineInFloorService.js).
//
// Every route runs after requirePermission, which resolved the caller's own
// business (req.businessProfileId: the owner's business or the active
// employment, never a value the client sends) and rights
// (req.resolvedPermissions). Refusals carry a code.
// =============================================================================
'use strict';

const floor = require('../services/dineInFloorService');
const { isAdminLookingIn } = require('../services/testingBusiness');
const dineInTabService = require('../services/dineInTabService');
const logger = require('../src/config/logger');

const prismaOf = (req) => req.prisma || req.app.get('prisma');
const ioOf = (req) => (req.app && typeof req.app.get === 'function' ? (req.app.get('socketio') || req.app.get('io')) : undefined);

function refuse(res, err, where) {
    if (err && err.code && err.statusCode) {
        return res.status(err.statusCode).json({
            success: false,
            code: err.code,
            message: err.message,
            ...(err.waiter !== undefined ? { waiter: err.waiter } : {}),
        });
    }
    logger.error({ err }, `[dineInFloor.${where}] failed`);
    return res.status(500).json({ success: false, message: 'The floor could not be reached just now. Try again.' });
}

const handle = (where, fn) => async (req, res) => {
    try {
        await fn(req, res, prismaOf(req));
    } catch (err) {
        refuse(res, err, where);
    }
};

exports.attention = handle('attention', async (req, res, prisma) => {
    res.set('Cache-Control', 'private, no-store');
    // An admin working in a testing business is named by its own header, which
    // requirePermission has already turned into req.businessProfileId.
    const chosen = req.adminBusinessScope ? req.adminBusinessScope.businessProfileId : req.get('x-azaman-business');
    if (isAdminLookingIn(req) || chosen !== req.businessProfileId) {
        return res.status(403).json({ success: false, code: 'WORKPLACE_REQUIRED', message: 'Select your workplace.' });
    }
    const result = await require('../services/floorAttention').attention(prisma, req.businessProfileId, req.user.id);
    res.json({ success: true, ...result });
});

const handover = operation => handle(operation, async (req, res, db) => {
    res.set('Cache-Control', 'private, no-store');
    const business = req.businessProfileId;
    if (!business || isAdminLookingIn(req) || req.get('x-azaman-business') !== business) {
        return res.status(403).json({ success: false, code: 'WORKPLACE_REQUIRED', message: 'Select your workplace.' });
    }
    const result = await require('../services/floorHandover')[operation](db, business, req.user.id, {
        canAssign: floor.canAssign(req.resolvedPermissions || []),
        tabId: req.body?.tabId, toUserId: req.body?.toUserId, id: req.params.id, decision: req.body?.decision,
    });
    res.json({ success: true, ...result });
});
exports.handovers = handover('list');
exports.offerHandover = handover('offer');
exports.decideHandover = handover('decide');

exports.getFloor = handle('getFloor', async (req, res, prisma) => {
    const out = await floor.readFloor(prisma, {
        businessProfileId: req.businessProfileId,
        userId: req.user.id,
        permissions: req.resolvedPermissions || [],
        locationId: typeof req.query.locationId === 'string' ? req.query.locationId : null,
    });
    res.json({ success: true, floor: out });
});

exports.getMenu = handle('getMenu', async (req, res, prisma) => {
    const menu = await floor.readMenu(prisma, {
        businessProfileId: req.businessProfileId,
        locationId: typeof req.query.locationId === 'string' ? req.query.locationId : null,
    });
    res.json({ success: true, menu });
});

exports.getTable = handle('getTable', async (req, res, prisma) => {
    const table = await floor.readTable(prisma, req.businessProfileId, req.params.tabId, req.user.id);
    res.json({ success: true, table });
});

// Seat guests from the waiter's phone: opens a cedi tab at a table (or a
// walk-in tab) and makes the caller its waiter.
exports.openTable = handle('openTable', async (req, res, prisma) => {
    const body = req.body || {};
    // The phone calls it guestCount.
    const partySize = body.partySize ?? body.guestCount ?? null;
    if (partySize != null && (!Number.isInteger(partySize) || partySize < 1 || partySize > floor.MAX_PARTY)) {
        return res.status(422).json({ success: false, code: 'INVALID_PARTY_SIZE', message: `A party is 1 to ${floor.MAX_PARTY} people.` });
    }
    // The phone names the table; its branch is the table's own.
    let locationId = typeof body.locationId === 'string' ? body.locationId : undefined;
    if (!locationId && typeof body.tableId === 'string' && body.tableId) {
        const table = await prisma.businessTable.findFirst({
            where: { id: body.tableId, location: { businessProfileId: req.businessProfileId } },
            select: { locationId: true },
        });
        if (!table) return res.status(404).json({ success: false, code: 'TABLE_NOT_FOUND', message: 'Table not found.' });
        locationId = table.locationId;
    }
    let opened;
    try {
        opened = await dineInTabService.openTab(prisma, {
            businessProfileId: req.businessProfileId,
            customerAzamanId: body.customerAzamanId,
            locationId,
            tableId: body.tableId,
            currency: 'GHS',
            walkIn: body.walkIn === true ? true : undefined,
            guestLabel: body.guestLabel,
            io: ioOf(req),
        });
    } catch (err) {
        const status = err.code === 'TABLE_NOT_CLEARED' ? 409 : 400;
        return res.status(status).json({ success: false, code: err.code || 'TAB_NOT_OPENED', message: err.message });
    }
    const tabId = opened?.id || opened?.tab?.id;
    if (!tabId) return res.status(201).json({ success: true, table: null });
    let table = await floor.claim(prisma, { businessProfileId: req.businessProfileId, tabId, userId: req.user.id });
    if (partySize != null) {
        table = await floor.setPartySize(prisma, { businessProfileId: req.businessProfileId, tabId, partySize, userId: req.user.id });
    }
    res.status(201).json({ success: true, table });
});

// How many people sit at the table (covers for the reports).
exports.setParty = handle('setParty', async (req, res, prisma) => {
    const table = await floor.setPartySize(prisma, {
        businessProfileId: req.businessProfileId,
        tabId: req.params.tabId,
        partySize: (req.body || {}).partySize ?? (req.body || {}).guestCount,
        userId: req.user.id,
    });
    res.json({ success: true, table });
});

// The restaurant's reports: covers, table turns, best and worst sellers,
// sales per waiter. Cedi bills only (services/restaurantReportService.js).
exports.getReport = handle('getReport', async (req, res, prisma) => {
    const report = await require('../services/restaurantReportService').readReport(prisma, {
        businessProfileId: req.businessProfileId,
        from: req.query.from,
        to: req.query.to,
        locationId: typeof req.query.locationId === 'string' && req.query.locationId ? req.query.locationId : null,
    });
    res.json({ success: true, report });
});

exports.claim = handle('claim', async (req, res, prisma) => {
    const table = await floor.claim(prisma, { businessProfileId: req.businessProfileId, tabId: req.params.tabId, userId: req.user.id });
    res.json({ success: true, table });
});

exports.release = handle('release', async (req, res, prisma) => {
    const table = await floor.release(prisma, { businessProfileId: req.businessProfileId, tabId: req.params.tabId, userId: req.user.id });
    res.json({ success: true, table });
});

exports.assign = handle('assign', async (req, res, prisma) => {
    const body = req.body || {};
    if (!Object.prototype.hasOwnProperty.call(body, 'waiterUserId')) {
        return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'waiterUserId is required (a user id, or null for nobody).' });
    }
    const table = await floor.assign(prisma, {
        businessProfileId: req.businessProfileId,
        tabId: req.params.tabId,
        waiterUserId: body.waiterUserId,
        expectedWaiterUserId: body.expectedWaiterUserId,
        actorId: req.user.id,
    });
    res.json({ success: true, table });
});

// Add a dish for the table (the waiter takes the order). Cedi tabs price it
// from the dish's confirmed cedi price; the kitchen routing then applies.
exports.addItem = handle('addItem', async (req, res, prisma) => {
    const body = req.body || {};
    if (typeof body.productId !== 'string' || !body.productId) {
        return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'productId is required.' });
    }
    try {
        await dineInTabService.addItem(prisma, {
            businessProfileId: req.businessProfileId,
            tabId: req.params.tabId,
            userId: req.user.id,
            productId: body.productId,
            selection: body.selection ?? body.variants,
            note: body.note ?? body.notes,
            quantity: body.quantity,
            io: ioOf(req),
        });
    } catch (err) {
        const code = err.code || (/not found/i.test(err.message) ? 'TAB_NOT_FOUND' : 'ITEM_NOT_ADDED');
        const status = code === 'TAB_NOT_FOUND' ? 404
            : (code === 'GHS_PRICE_UNAVAILABLE' || code === 'GHS_OPTION_PRICE_UNAVAILABLE') ? 422
                : (err.statusCode || 400);
        return res.status(status).json({ success: false, code, message: err.message });
    }
    const table = await floor.readTable(prisma, req.businessProfileId, req.params.tabId, req.user.id);
    res.status(201).json({ success: true, table });
});

// Take a wrong dish off the bill: { reason }. Once the kitchen has started on
// it, only someone who runs the floor (restaurant.floor.assign) can.
exports.takeOff = handle('takeOff', async (req, res, prisma) => {
    const removed = await dineInTabService.takeOffBill(prisma, {
        businessProfileId: req.businessProfileId,
        tabId: req.params.tabId,
        itemId: req.params.lineId,
        reason: req.body?.reason,
        mayTakeCooked: floor.canAssign(req.resolvedPermissions),
        actor: { id: req.user.id, name: req.user.username, ip: req.ip },
    });
    const table = await floor.readTable(prisma, req.businessProfileId, req.params.tabId, req.user.id);
    res.json({ success: true, removed, table });
});

// Hold a dish back for a later course, and fire it when the table is ready.
// { cancel: true } on hold fires it too.
const course = (where, on) => handle(where, async (req, res, prisma) => {
    const move = on && req.body?.cancel !== true ? 'holdCourse' : 'fireCourse';
    await require('../services/businessOS/kitchenRoutingService')[move](prisma, req.businessProfileId, {
        tabId: req.params.tabId, lineId: req.params.lineId, actorId: req.user.id,
    });
    const table = await floor.readTable(prisma, req.businessProfileId, req.params.tabId, req.user.id);
    res.json({ success: true, table });
});
exports.holdCourse = course('holdCourse', true);
exports.fireCourse = course('fireCourse', false);

exports.confirm = handle('confirm', async (req, res, prisma) => {
    const out = await floor.confirmToKitchen(prisma, {
        businessProfileId: req.businessProfileId,
        tabId: req.params.tabId,
        orderIds: req.body?.orderIds,
        actorId: req.user.id,
    });
    res.json({ success: true, ...out });
});

exports.decline = handle('decline', async (req, res, prisma) => {
    const out = await floor.declineTicket(prisma, {
        businessProfileId: req.businessProfileId,
        tabId: req.params.tabId,
        orderId: req.params.orderId,
        actorId: req.user.id,
    });
    res.json({ success: true, ...out });
});

exports.serve = handle('serve', async (req, res, prisma) => {
    const out = await floor.serve(prisma, {
        businessProfileId: req.businessProfileId,
        tabId: req.params.tabId,
        items: req.body?.items,
        actorId: req.user.id,
        authority: { actor: req.user, context: req.businessContext },
    });
    res.json({ success: true, ...out });
});
