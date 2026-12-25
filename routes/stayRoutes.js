// routes/stayRoutes.js
// =============================================================================
// A hotel guest's room bill — mounted at /api/stays (src/routes/index.js).
//
//   GET  /:reservationId/bill        the live bill (the guest who booked, or a
//                                    companion on it). Status NONE before
//                                    check-in or while the switch is off.
//   POST /:reservationId/companions  { userId } the guest who booked adds an
//                                    Azaman friend staying with them.
//
// What the guest asks for during the stay (services/stayRequestService):
//   GET  /:reservationId/requests        their requests and where each is
//   POST /:reservationId/requests        { kind, note } towels, a clean,
//                                        something to fix, something brought
//   GET  /:reservationId/extras          late checkout, early check-in and
//                                        staying on: offered, taken, possible
//   GET  /:reservationId/extension?nights=1  the price of staying on
//   POST /:reservationId/extension       { nights, totalGhs } stay on; the
//                                        nights go on the room bill
//   POST /:reservationId/late-checkout   { priceGhs } on the room bill
//   POST /:reservationId/early-check-in  { priceGhs } before arriving; on the
//                                        room bill when it opens
//   GET  /:reservationId/front-desk      the conversation with the hotel
//   POST /:reservationId/front-desk      { text } message the front desk
// Anything that costs money: the guest who booked, at the price they saw
// (409 PRICE_CHANGED with the new price otherwise).
//
// Ordering room service and paying are not here: the room bill is a dine-in
// tab, so the app uses /api/dine-in/tabs/:tabId/customer-items to order and
// /api/shared-bills/dine-in/:tabId to split and pay, with their own gates.
// services/stayFolioService.
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { checkBan } = require('../middleware/banGuardMiddleware');
const refuseStickers = require('../middleware/refuseStickers');
const logger = require('../src/config/logger');
const folio = require('../services/stayFolioService');
const requests = require('../services/stayRequestService');

const router = express.Router();

const getPrisma = (req) => req.app.get('prisma');

function send(res, err) {
    const status = err?.httpStatus || err?.statusCode || (Number.isInteger(err?.status) ? err.status : null);
    if (status && status < 500) {
        const extra = {};
        if (err.quote) extra.quote = err.quote;
        if (err.offer) extra.offer = err.offer;
        return res.status(status).json({ success: false, code: err.code, message: err.message, ...extra });
    }
    logger.error({ err }, '[stays] room bill request failed');
    return res.status(500).json({ success: false, code: 'ROOM_BILL_FAILED', message: 'The room bill is unavailable right now.' });
}

router.get('/:reservationId/bill', protect, async (req, res) => {
    try {
        const bill = await folio.getGuestBill(getPrisma(req), {
            reservationId: req.params.reservationId,
            userId: req.user.id,
        });
        return res.json({ success: true, data: bill });
    } catch (err) {
        return send(res, err);
    }
});

router.post('/:reservationId/companions', protect, checkBan, async (req, res) => {
    try {
        const prisma = getPrisma(req);
        const bill = await folio.addCompanion(prisma, {
            reservationId: req.params.reservationId,
            hostId: req.user.id,
            companionId: req.body?.userId,
        });
        return res.status(201).json({ success: true, data: bill });
    } catch (err) {
        return send(res, err);
    }
});

const getIo = (req) => (req.app && typeof req.app.get === 'function' ? (req.app.get('socketio') || req.app.get('io')) : undefined);
const guest = (fn, status = 200) => async (req, res) => {
    try {
        const data = await fn(getPrisma(req), { reservationId: req.params.reservationId, userId: req.user.id, body: req.body || {}, req });
        return res.status(typeof status === 'function' ? status(data) : status).json({ success: true, data });
    } catch (err) {
        return send(res, err);
    }
};

router.get('/:reservationId/requests', protect, guest((prisma, a) => requests.listRequests(prisma, a)));
router.post('/:reservationId/requests', protect, checkBan, guest(async (prisma, a) => requests.createRequest(prisma, {
    ...a, username: a.req.user.username || null, kind: a.body.kind, note: a.body.note, io: getIo(a.req), app: a.req.app,
}), (d) => (d.duplicate ? 200 : 201)));
router.get('/:reservationId/extras', protect, guest((prisma, a) => requests.stayExtras(prisma, a)));
router.get('/:reservationId/extension', protect, guest((prisma, a) => requests.quoteExtension(prisma, { ...a, nights: a.req.query.nights })));
router.post('/:reservationId/extension', protect, checkBan, guest((prisma, a) => requests.extendStay(prisma, {
    ...a, nights: a.body.nights, totalGhs: a.body.totalGhs, from: a.body.from, io: getIo(a.req),
})));
router.post('/:reservationId/late-checkout', protect, checkBan, guest((prisma, a) => requests.takeLateCheckout(prisma, {
    ...a, priceGhs: a.body.priceGhs, io: getIo(a.req),
})));
router.post('/:reservationId/early-check-in', protect, checkBan, guest((prisma, a) => requests.askEarlyCheckIn(prisma, {
    ...a, priceGhs: a.body.priceGhs, io: getIo(a.req),
})));

const { BusinessDirectMessageService } = require('../services/businessOS/businessDirectMessageService');
const messages = (req) => new BusinessDirectMessageService(getPrisma(req), getIo(req) || null, req.app);
router.get('/:reservationId/front-desk', protect, guest((prisma, a) => requests.frontDeskThread(prisma, { ...a, service: messages(a.req) })));
router.post('/:reservationId/front-desk', protect, checkBan, refuseStickers, guest((prisma, a) => requests.messageFrontDesk(prisma, {
    ...a, text: a.body.text, service: messages(a.req),
}), 201));

module.exports = router;
