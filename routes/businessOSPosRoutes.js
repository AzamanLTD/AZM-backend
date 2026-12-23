'use strict';

const express = require('express');
const { computeDefaultSaleTax } = require('../services/businessOS/saleTax');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { PosOrderService, applyPosErrorResponse } = require('../services/businessOS/posOrderService');
const { findOwnedBusiness } = require('../services/ownedBusiness');

function getPrisma(req) { return req.app.get('prisma'); }

async function getBusinessProfileId(req) {
    if (!req.user?.id) throw new Error('Authentication required.');
    if (req.businessProfileId) return req.businessProfileId;
    const profile = await findOwnedBusiness(getPrisma(req), req.user.id, { select: { id: true } });
    if (!profile) throw new Error('Business profile not found.');
    return profile.id;
}

// The response contract is decided by the service's typed errors, not by
// "everything unexpected is a 400". A typed POS refusal keeps its own stable
// code and status (GHS_PRICE_UNAVAILABLE / 422, POS_INSUFFICIENT_CASH / 400,
// ...), a validation problem keeps 400 with its pinned message, and an
// infrastructure or database failure answers 500 — a broken database is not a
// client mistake, and it must not be mistaken for a contractual refusal.
function wrap(handler) {
    return async (req, res) => {
        try { await handler(req, res); }
        catch (err) { applyPosErrorResponse(res, err); }
    };
}

router.use(protect, protectActive);

// GET /api/business-os/pos/settlement — can this till record a sale, and in what?
// The answer comes from the service's settlement contract and the installed
// schema, so a client asks instead of hard-coding it:
//   { success: true, available: true,  currency: 'GHS', methods: ['CASH'] }
//   { success: true, available: false, currency: null,  methods: [] }
// Same right as ringing up a sale.
router.get('/pos/settlement', requirePermission('orders.manage'), wrap(async (req, res) => {
    const settlement = await new PosOrderService(getPrisma(req)).getSettlement();
    // Only the rates used at this till are needed for the pre-sale estimate.
    // The charge still reads the current defaults inside its own transaction.
    if (req.query.includeTax === '1' && settlement.available) {
        res.set('Cache-Control', 'private, no-store');
        const id = await getBusinessProfileId(req);
        const db = getPrisma(req);
        if (!db.businessTaxPreset?.findMany) throw new Error('Till tax data unavailable.');
        const { lines } = await computeDefaultSaleTax(db, id, '0.00', settlement.currency);
        settlement.taxRules = lines.filter(line => line.applied)
            .map(line => ({ type: line.type, value: line.value.toFixed() }));
    }
    res.json({ success: true, ...settlement });
}));

// POST /api/business-os/pos/order — a walk-in CASH sale, recorded in cedis.
// 201 (200 on an idempotent replay):
//   { success, order, duplicate, currency, computedSubtotal, computedTax,
//     computedGrand, change, taxLines, lines }
// Every money value is an exact decimal string in `currency`. The request must
// carry an idempotencyKey, and must not name a customerId: the sale belongs to
// no one (order.customerId is null).
router.post('/pos/order', requirePermission('orders.manage'), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    const result = await new PosOrderService(getPrisma(req)).createOrder({
        businessProfileId,
        actorId: req.user.id,
        items: req.body.items,
        paymentMethod: req.body.paymentMethod,
        cashGiven: req.body.cashGiven,
        azmAmount: req.body.azmAmount,
        idempotencyKey: req.body.idempotencyKey,
        source: req.body.source,
        locationId: req.body.locationId,
        tableId: req.body.tableId,
        customerId: req.body.customerId,
        // Passed through so a tip is REFUSED (POS_TIP_UNSUPPORTED), never
        // dropped from the sale without the cashier knowing.
        tipAmount: req.body.tipAmount,
    });
    res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
}));

module.exports = router;
