// routes/businessOSStayFolioRoutes.js
// =============================================================================
// The hotel's side of the room bill — mounted at /api/business-os
// (src/routes/index.js). services/stayFolioService.
//
//   GET  /hotel/stays/:reservationId/bill          hotel.folio.view
//   POST /hotel/stays/:reservationId/open          hotel.folio.view and hotel.folio.post
//   POST /hotel/stays/:reservationId/charges       hotel.folio.post
//        { productId } or { name, priceGhs }, quantity
//   POST /hotel/stays/:reservationId/charges/reviewed   hotel.folio.view and hotel.folio.post
//        Idempotency-Key, manual charge and the room, tab, item ids and total shown to the desk
//   POST /hotel/stays/:reservationId/charge-table  hotel.folio.post
//        { tabId } a restaurant table's open cedi tab, moved onto the room
//   POST /hotel/stays/:reservationId/finalize      hotel.folio.settle
//        bring the bill: the guests pay it in the app (split or not)
//   POST /hotel/stays/:reservationId/settle-cash   hotel.folio.settle
//        { cashReceived, tipAmount, idempotencyKey, expectedTotalGhs? } paid in cash at the desk
//
//   GET  /hotel/stay-extras    hotel.rates.manage or hotel.front_desk.manage
//   PUT  /hotel/stay-extras    hotel.rates.manage
//        { lateCheckout: { priceGhs, until } | null,
//          earlyCheckIn: { priceGhs, from } | null }
//        the hotel's own prices for late checkout and early check-in, which
//        guests take in the app (services/stayRequestService). null stops
//        offering one.
//
// Every right here can be given to any member of staff (Team), within the
// giver's own rights. Writes refuse with STAY_FOLIO_DISABLED while
// GlobalSettings.stayFolioEnabled is off; the read answers enabled: false.
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { idempotency } = require('../middleware/idempotency');
const { audit } = require('../utils/audit');
const logger = require('../src/config/logger');
const folio = require('../services/stayFolioService');
const stayRequests = require('../services/stayRequestService');

const router = express.Router();

// Signed in and an active account, as every Business OS router.
router.use('/hotel/stays', protect, protectActive);
router.use('/hotel/stay-extras', protect, protectActive);

const getPrisma = (req) => req.app.get('prisma');
const getIo = (req) => (req.app && typeof req.app.get === 'function' ? (req.app.get('socketio') || req.app.get('io')) : undefined);

// The till's cash-close codes (services/businessOS/dineInCashCloseService).
const CASH_CLOSE_STATUS = Object.freeze({
    INVALID_INPUT: 400,
    INSUFFICIENT_CASH: 400,
    TAB_NOT_FOUND: 404,
    TAB_ALREADY_CLOSED: 409,
    BILL_TOTAL_CHANGED: 409,
    BILL_CHANGED: 409,
    STAY_CHANGED: 409,
    IDEMPOTENCY_KEY_FOREIGN: 409,
    IDEMPOTENCY_KEY_CONFLICT: 409,
    CURRENCY_MISMATCH: 409,
    GHS_PRICE_UNAVAILABLE: 422,
});

function send(res, err) {
    const status = err?.httpStatus || err?.statusCode || CASH_CLOSE_STATUS[err?.code];
    if (status && status < 500) {
        return res.status(status).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err }, '[hotel/stays] room bill request failed');
    return res.status(500).json({ success: false, code: 'ROOM_BILL_FAILED', message: 'The room bill is unavailable right now.' });
}

function businessOf(req) {
    if (!req.businessProfileId) {
        throw Object.assign(new Error('No business context found for this account.'), { httpStatus: 403, code: 'NO_BUSINESS' });
    }
    return req.businessProfileId;
}

const handle = (fn) => async (req, res) => {
    try {
        return await fn(req, res, getPrisma(req), businessOf(req));
    } catch (err) {
        return send(res, err);
    }
};

const record = (prisma, req, action, bpId, details) => audit(prisma, {
    actorId: req.user.id,
    action,
    targetType: 'Reservation',
    targetId: req.params.reservationId,
    metadata: { businessProfileId: bpId, ...details },
    ipAddress: req.ip || null,
}).catch(() => null);

router.get('/hotel/stays/:reservationId/bill', requirePermission('hotel.folio.view'), handle(async (req, res, prisma, bpId) => {
    const bill = await folio.getStaffBill(prisma, { reservationId: req.params.reservationId, businessProfileId: bpId, includeCashRecord: true });
    return res.json({ success: true, data: bill });
}));

router.post('/hotel/stays/:reservationId/open', requirePermission('hotel.folio.view'), requirePermission('hotel.folio.post'), handle(async (req, res, prisma, bpId) => {
    const stay = { reservationId: req.params.reservationId, businessProfileId: bpId };
    const { opened, tabId } = await folio.openStaffBill(prisma, { ...stay, actorId: req.user.id, roomId: req.body?.roomId });
    if (opened) {
        await record(prisma, req, 'ROOM_BILL_OPENED', bpId, { tabId });
        await folio.announceBillChange(prisma, getIo(req), { tabId });
    }
    return res.json({ success: true, data: await folio.getStaffBill(prisma, { ...stay, includeCashRecord: true }) });
}));

// The old portal posts directly to /charges. A desk that reviewed the bill
// uses a distinct route so a missing key can never select the legacy write.
router.post('/hotel/stays/:reservationId/charges/reviewed',
    requirePermission('hotel.folio.view'),
    requirePermission('hotel.folio.post'),
    (req, res, next) => {
        const key = req.get('Idempotency-Key');
        if (key && !/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
            return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'Check the request key.' });
        }
        // The authority fingerprints params and body. Bind it to the actual
        // workplace too, so switching hotels cannot replay a former receipt.
        req.body = { ...req.body, businessProfileId: req.businessProfileId };
        next();
    },
    idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true }),
    handle(async (req, res, prisma, bpId) => {
        const { productId, name, priceGhs, quantity } = req.body;
        const result = await folio.postCharge(prisma, {
            reservationId: req.params.reservationId, businessProfileId: bpId, actorId: req.user.id,
            productId, name, priceGhs, quantity, review: req.body, financialOperation: res.locals.financialOperation,
        });
        await record(prisma, req, 'ROOM_BILL_CHARGE', bpId, {
            tabId: result.tabId, itemId: result.item.id, lineTotalGhs: String(result.item.lineTotalGhs),
        });
        await folio.announceBillChange(prisma, getIo(req), { tabId: result.tabId, item: result.item });
        return res.status(201).json(result.receipt);
    }));

router.post('/hotel/stays/:reservationId/charges', requirePermission('hotel.folio.post'), handle(async (req, res, prisma, bpId) => {
    const { productId, name, priceGhs, quantity } = req.body || {};
    const result = await folio.postCharge(prisma, {
        reservationId: req.params.reservationId,
        businessProfileId: bpId,
        actorId: req.user.id,
        productId: productId || null,
        name: name ?? null,
        priceGhs: priceGhs ?? null,
        quantity: quantity ?? 1,
    });
    await record(prisma, req, 'ROOM_BILL_CHARGE', bpId, { tabId: result.tabId, itemId: result.item.id, lineTotalGhs: String(result.item.lineTotalGhs) });
    await folio.announceBillChange(prisma, getIo(req), { tabId: result.tabId, item: result.item });
    return res.status(201).json({ success: true, data: await folio.getStaffBill(prisma, { reservationId: req.params.reservationId, businessProfileId: bpId }) });
}));

router.post('/hotel/stays/:reservationId/charge-table', requirePermission('hotel.folio.post'), handle(async (req, res, prisma, bpId) => {
    const result = await folio.chargeTableToRoom(prisma, {
        reservationId: req.params.reservationId,
        businessProfileId: bpId,
        actorId: req.user.id,
        tabId: req.body?.tabId,
    });
    await record(prisma, req, 'ROOM_BILL_CHARGE_TABLE', bpId, { tabId: result.tabId, fromTabId: result.fromTabId, moved: result.moved });
    await folio.announceBillChange(prisma, getIo(req), { tabId: result.tabId });
    return res.json({ success: true, moved: result.moved, data: await folio.getStaffBill(prisma, { reservationId: req.params.reservationId, businessProfileId: bpId }) });
}));

router.post('/hotel/stays/:reservationId/finalize', requirePermission('hotel.folio.settle'), handle(async (req, res, prisma, bpId) => {
    const { expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs } = req.body || {};
    const { tabId } = await folio.finalizeRoomBill(prisma, {
        expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs,
        reservationId: req.params.reservationId,
        businessProfileId: bpId,
        actorId: req.user.id,
        io: getIo(req),
    });
    await record(prisma, req, 'ROOM_BILL_FINALIZED', bpId, { tabId });
    return res.json({ success: true, data: await folio.getStaffBill(prisma, { reservationId: req.params.reservationId, businessProfileId: bpId }) });
}));

router.post('/hotel/stays/:reservationId/settle-cash', requirePermission('hotel.folio.settle'), handle(async (req, res, prisma, bpId) => {
    const { cashReceived, tipAmount, idempotencyKey, expectedTotalGhs, expectedRoomId, expectedTabId, expectedItemIds } = req.body || {};
    const { tabId, result } = await folio.settleRoomBillCash(prisma, {
        reservationId: req.params.reservationId,
        businessProfileId: bpId,
        actorId: req.user.id,
        cashReceived,
        tipAmount,
        expectedTotalGhs, expectedRoomId, expectedTabId, expectedItemIds,
        idempotencyKey: idempotencyKey || req.get('Idempotency-Key') || null,
    });
    if (!result.duplicate) await record(prisma, req, 'ROOM_BILL_SETTLED_CASH', bpId, { tabId, grandTotal: String(result.grandTotal) });
    await folio.announceBillChange(prisma, getIo(req), { tabId });
    return res.json({
        success: true,
        currency: result.currency,
        subtotal: result.subtotal,
        taxTotal: result.taxTotal,
        grandTotal: result.grandTotal,
        change: result.change,
        ...(result.duplicate ? { message: 'Duplicate (idempotent)' } : {}),
        data: await folio.getStaffBill(prisma, { reservationId: req.params.reservationId, businessProfileId: bpId, includeCashRecord: true }),
    });
}));

router.get('/hotel/stay-extras', requirePermission(['hotel.rates.manage', 'hotel.front_desk.manage']), handle(async (req, res, prisma, bpId) => {
    const extras = await stayRequests.getHotelExtras(prisma, bpId);
    return res.json({ success: true, data: extras });
}));

router.put('/hotel/stay-extras', requirePermission('hotel.rates.manage'), handle(async (req, res, prisma, bpId) => {
    const before = await stayRequests.getHotelExtras(prisma, bpId);
    const extras = await stayRequests.setHotelExtras(prisma, {
        businessProfileId: bpId,
        lateCheckout: req.body?.lateCheckout ?? null,
        earlyCheckIn: req.body?.earlyCheckIn ?? null,
    });
    await audit(prisma, {
        actorId: req.user.id,
        action: 'HOTEL_STAY_EXTRAS_SET',
        targetType: 'BusinessProfile',
        targetId: bpId,
        metadata: { businessProfileId: bpId, before, after: extras },
        ipAddress: req.ip || null,
    }).catch(() => null);
    return res.json({ success: true, data: extras });
}));

module.exports = router;
