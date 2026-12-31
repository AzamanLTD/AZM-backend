'use strict';

const express = require('express');
const { computeDefaultSaleTax } = require('../services/businessOS/saleTax');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { PosOrderService, applyPosErrorResponse } = require('../services/businessOS/posOrderService');
const { undoTillSale } = require('../services/businessOS/tillUndoService');
const tillAccess = require('../services/businessOS/tillAccess');
const { listForWork } = require('../services/productListService');
const tillUnits = require('../services/businessOS/tillUnits');
const impersonating = req => Boolean(req.adminBusinessScope || req.businessContext?.isAdminImpersonation);
const { announceSale } = require('../services/till/liveBasket');
const logger = require('../src/config/logger');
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
// `testing: true` beside them at the till of a testing business.
// Same right as ringing up a sale.
router.get('/pos/settlement', requirePermission('orders.manage', tillAccess.settlement), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    const settlement = await new PosOrderService(getPrisma(req)).getSettlement(businessProfileId);
    if (settlement.available && (req.query.includeBranches === '1' || req.query.includeTax === '1')) {
        if (typeof getPrisma(req).$queryRaw === 'function') {
            settlement.serialSaleReady = !impersonating(req) && await tillUnits.enabled(getPrisma(req));
        }
    }
    if (req.query.includeBranches === '1') {
        res.set('Cache-Control', 'private, no-store');
        Object.assign(settlement, await tillAccess.listBranches(req, getPrisma(req), businessProfileId));
    }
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
// no one (order.customerId is null). Each item: { productId, quantity, variants? },
// `variants` naming the size and add-ons as the basket does. `locationId`: the branch.
// `liveBasketId`: the basket the customer is watching (routes/tillLiveRoutes.js); the
// receipt then goes to their phone. `receipt`: { url, kept }, for the Receipt QR.
router.post('/pos/order', requirePermission('orders.manage', tillAccess.sale), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    const result = await new PosOrderService(getPrisma(req), tillAccess.guard(req, 'orders.manage')).createOrder({
        businessProfileId,
        actorId: req.user.id,
        items: req.body.items,
        impersonating: impersonating(req),
        paymentMethod: req.body.paymentMethod,
        cashGiven: req.body.cashGiven,
        azmAmount: req.body.azmAmount,
        idempotencyKey: req.body.idempotencyKey,
        source: req.body.source,
        locationId: tillAccess.branchId(req.body.locationId),
        tableId: req.body.tableId,
        customerId: req.body.customerId,
        // Passed through so a tip is REFUSED (POS_TIP_UNSUPPORTED), never
        // dropped from the sale without the cashier knowing.
        tipAmount: req.body.tipAmount,
        liveBasketId: req.body.liveBasketId,
    });
    // The customer's page turns into the receipt. The sale stands whatever comes of it.
    if (req.body.liveBasketId && !result.duplicate) {
        await announceSale(req.app, { basketId: req.body.liveBasketId, orderId: result.order.id })
            .catch((err) => logger.warn({ err, orderId: result.order.id }, '[POS] the customer was not shown the sale'));
    }
    res.status(result.duplicate ? 200 : 201).json({ success: true, ...result });
}));

// GET /api/business-os/pos/products?branchId&q&sectionId&limit&cursor — what the till
// can sell at that branch, with sizes, options and what is left of each.
router.get('/pos/products', requirePermission('orders.manage', tillAccess.products), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    res.set('Cache-Control', 'private, no-store');
    const id = tillAccess.branchId(req.query.branchId);
    if (id && !await getPrisma(req).businessLocation.findFirst({
        where: { id, businessProfileId, isActive: true }, select: { id: true },
    })) tillAccess.forbidden();
    try {
        const db = getPrisma(req);
        const result = await listForWork(db, { businessProfileId, query: req.query, view: 'TILL' });
        const required = await tillUnits.requirements(db, businessProfileId, result.products.map(product => product.id));
        const ready = !impersonating(req) && await tillUnits.enabled(db);
        res.json({ success: true, ...result, products: result.products.map(product => ({
            ...product, serialRequired: required.has(product.id), serialSaleReady: ready,
        })) });
    } catch (err) {
        if (err.status !== 400) throw err;
        res.status(400).json({ success: false, code: err.code, message: err.message });
    }
}));

// POST /api/business-os/pos/orders/:orderId/undo { reason } — a cash sale taken back,
// once, by somebody who may give refunds (services/businessOS/tillUndoService).
router.post('/pos/orders/:orderId/undo', requirePermission('orders.refund', tillAccess.refund), wrap(async (req, res) => {
    const businessProfileId = await getBusinessProfileId(req);
    res.json({ success: true, ...await undoTillSale(getPrisma(req), {
        businessProfileId, orderId: req.params.orderId, reason: req.body?.reason, actor: req.user,
        returnedSerialNumbers: req.body?.returnedSerialNumbers, impersonating: impersonating(req),
        ip: req.ip, app: req.app, checkBranch: tillAccess.guard(req, 'orders.refund'),
    }) });
}));

module.exports = router;
