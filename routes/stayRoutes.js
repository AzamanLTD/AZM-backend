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
// Ordering room service and paying are not here: the room bill is a dine-in
// tab, so the app uses /api/dine-in/tabs/:tabId/customer-items to order and
// /api/shared-bills/dine-in/:tabId to split and pay, with their own gates.
// services/stayFolioService.
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { checkBan } = require('../middleware/banGuardMiddleware');
const logger = require('../src/config/logger');
const folio = require('../services/stayFolioService');

const router = express.Router();

const getPrisma = (req) => req.app.get('prisma');

function send(res, err) {
    const status = err?.httpStatus || err?.statusCode;
    if (status && status < 500) {
        return res.status(status).json({ success: false, code: err.code, message: err.message });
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

module.exports = router;
