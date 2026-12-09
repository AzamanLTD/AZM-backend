'use strict';

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { PosOrderService, applyPosErrorResponse } = require('../services/businessOS/posOrderService');
const { TillQrSaleService, applyTillQrErrorResponse } = require('../services/businessOS/tillQrSaleService');
const tillSettings = require('../services/businessOS/tillSettings');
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

function wrapQr(handler) {
    return async (req, res) => {
        try { await handler(req, res); }
        catch (err) { applyTillQrErrorResponse(res, err); }
    };
}

router.use(protect, protectActive);

// GET /api/business-os/pos/settlement — can this till record a sale, how can
// the customer pay, and why is a way to pay off? From the settlement contract,
// the installed schema, the admin switches and the business's own till
// settings (services/businessOS/tillSettings), so a client asks instead of
// hard-coding it:
//   { success, available: true, currency: 'GHS', methods: ['CASH', 'AZAMAN_QR'],
//     why: { cash: null, qr: null } }
//   { success, available: false, currency: 'GHS', methods: [],
//     why: { cash: 'OFF_PLATFORM'|'OFF_ADMIN'|'OFF_BUSINESS', qr: 'OFF_PLATFORM'|'OFF_BUSINESS' } }
// Same right as ringing up a sale.
router.get('/pos/settlement', requirePermission('orders.manage'), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    const settlement = await new PosOrderService(getPrisma(req)).getSettlement(businessProfileId);
    res.json({ success: true, ...settlement });
}));

// GET /api/business-os/pos/settings — the business's own till switches and
// what Azaman (the platform and the admin) allows:
//   { success, settings: { cash, qr }, allowed: { cash, qr } }
router.get('/pos/settings', requirePermission(['orders.view', 'orders.manage']), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    res.json({ success: true, ...(await tillSettingsAnswer(getPrisma(req), businessProfileId)) });
}));

// PATCH /api/business-os/pos/settings { cash?, qr? } — the business turns a way
// to pay at its till on or off. Turning one on that Azaman has not allowed is
// stored (it takes effect when Azaman allows it) and `allowed` says so.
router.patch('/pos/settings', requirePermission(['retail.manage', 'storefront.manage', 'settings.manage']), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    const body = req.body || {};
    const patch = {};
    for (const key of ['cash', 'qr']) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== 'boolean') {
            return res.status(400).json({ success: false, code: 'POS_VALIDATION_ERROR', message: `${key} must be true or false.` });
        }
        patch[key] = body[key];
    }
    if (Object.keys(patch).length === 0) {
        return res.status(400).json({ success: false, code: 'POS_VALIDATION_ERROR', message: 'Send cash and/or qr as true or false.' });
    }
    const prisma = getPrisma(req);
    await tillSettings.mergeBusinessMeta(prisma, businessProfileId, 'till', patch);
    res.json({ success: true, ...(await tillSettingsAnswer(prisma, businessProfileId)) });
}));

async function tillSettingsAnswer(prisma, businessProfileId) {
    const till = await require('../services/businessOS/posOrderService').tillMethodsFor(prisma, businessProfileId);
    return { settings: till.settings, allowed: till.allowed };
}

// POST /api/business-os/pos/qr-sale — ring up a sale the customer pays with
// the Azaman app (services/businessOS/tillQrSaleService).
// Body { items: [{ productId, quantity }], idempotencyKey, locationId? }.
// 201 (200 on a replay of the same key):
//   { success, sale: { id, orderRef, status: 'WAITING', amountGhs, lines,
//     taxGhs, expiresAt, qrText: 'azaman-till:v1:<token>', ... }, duplicate }
// Refused with 409 POS_QR_OFF while QR pay is off for this till.
router.post('/pos/qr-sale', requirePermission(['orders.manage']), wrapQr(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    const body = req.body || {};
    const result = await new TillQrSaleService(getPrisma(req)).createSale({
        businessProfileId,
        actorId: req.user.id,
        items: body.items,
        idempotencyKey: body.idempotencyKey,
        locationId: body.locationId ?? null,
    });
    res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
}));

// GET /api/business-os/pos/qr-sale/:id — what the till polls (every 2 s):
//   { success, sale: { ..., status: 'WAITING'|'PAID'|'EXPIRED'|'CANCELLED', paidAt, customerName } }
router.get('/pos/qr-sale/:id', requirePermission(['orders.view', 'orders.manage']), wrapQr(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    res.json({ success: true, ...(await new TillQrSaleService(getPrisma(req)).getSale({ businessProfileId, id: req.params.id })) });
}));

// POST /api/business-os/pos/qr-sale/:id/cancel — the cashier stops waiting.
// A paid sale cannot be cancelled (409 TILL_SALE_ALREADY_PAID).
router.post('/pos/qr-sale/:id/cancel', requirePermission(['orders.manage']), wrapQr(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    res.json({ success: true, ...(await new TillQrSaleService(getPrisma(req)).cancelSale({ businessProfileId, id: req.params.id, actorId: req.user.id })) });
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
