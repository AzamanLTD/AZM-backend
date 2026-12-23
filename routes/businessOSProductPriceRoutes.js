'use strict';
// =============================================================================
// Business OS: the merchant's cedi price (2026-12-07).
//
// Mounted under /api/business-os (src/routes/index.js).
//
//   PUT  /products/:productId/price-ghs   { priceGhs, expectedPriceGhs? }
//   POST /products/price-ghs/bulk         { items: [{ productId, priceGhs, expectedPriceGhs? }] }
//
// The right is the one that guards product edits everywhere else: changing
// the menu (restaurant.menu.manage) or the stock list (retail.manage). The
// owner holds every right; an admin looking in on the business is decided by
// requirePermission as on every other business-os route.
//
// A price the merchant types is their confirmation: the BusinessPrice row is
// written confirmed (businessPriceService.setPrice, confirm: true), by the
// person who typed it, as BUSINESS (or ADMIN for an admin looking in). It is
// eligible at once: the till, the storefront cedi checkout and the menus read
// it through resolveEffectiveGhsPrice(s). Amounts are exact 2dp strings (a
// JSON number is accepted only when its decimal text is already exact).
//
// expectedPriceGhs, when sent, must equal the current price (null for "no
// price yet"); otherwise PRICE_CHANGED (409) and nothing is written. The bulk
// change is all or nothing, at most 200 items, and a refusal names the item.
// Every change writes one business audit row.
// =============================================================================

const express = require('express');
const router = express.Router();
const logger = require('../src/config/logger');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { logBusinessAudit } = require('../utils/businessAudit');
const productService = require('../services/businessProductService');

const PRODUCT_WORK = ['restaurant.menu.manage', 'retail.manage'];

function getPrisma(req) { return req.app.get('prisma'); }

// The confirming person. requirePermission has set req.businessContext.
function actorOf(req) {
    const asAdmin = Boolean(req.businessContext?.isAdminImpersonation);
    return { type: asAdmin ? 'ADMIN' : 'BUSINESS', id: String(req.user.id) };
}

function wrap(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (err) {
            const code = typeof err?.code === 'string' && !/^P\d{4}$/.test(err.code) ? err.code : undefined;
            const status = err?.status || err?.statusCode || (code ? 400 : 500);
            if (status >= 500) {
                logger.error({ err }, '[businessOSProductPrice]');
                return res.status(500).json({ success: false, message: 'The price could not be saved. Try again.' });
            }
            return res.status(status).json({
                success: false,
                ...(code ? { code } : {}),
                message: err.message,
                ...(err.productId !== undefined ? { productId: err.productId } : {}),
            });
        }
    };
}

// Auth on each route, not router.use: every other /api/business-os request
// falls through this router and must not pay for a second auth pass here.
const guard = [protect, protectActive, requirePermission(PRODUCT_WORK)];

// PUT /api/business-os/products/:productId/price-ghs
router.put('/products/:productId/price-ghs', ...guard, wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const businessProfileId = req.businessProfileId;
    const body = req.body || {};
    const result = await productService.setProductGhsPrice(prisma, {
        businessProfileId,
        productId: req.params.productId,
        priceGhs: body.priceGhs,
        expectedPriceGhs: Object.prototype.hasOwnProperty.call(body, 'expectedPriceGhs') ? body.expectedPriceGhs : undefined,
        actor: actorOf(req),
    });
    await logBusinessAudit(prisma, {
        businessProfileId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'PRODUCT_PRICE_GHS_SET',
        targetType: 'BusinessProduct',
        targetId: result.productId,
        metadata: { name: result.name, priceGhs: result.priceGhs, previousPriceGhs: result.previousPriceGhs },
        ipAddress: req.ip,
    });
    res.json({ success: true, price: result });
}));

// POST /api/business-os/products/price-ghs/bulk
router.post('/products/price-ghs/bulk', ...guard, wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const businessProfileId = req.businessProfileId;
    const results = await productService.setProductGhsPricesBulk(prisma, {
        businessProfileId,
        items: req.body?.items,
        actor: actorOf(req),
    });
    await logBusinessAudit(prisma, {
        businessProfileId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'PRODUCT_PRICES_GHS_BULK_SET',
        targetType: 'BusinessProduct',
        targetId: null,
        metadata: {
            count: results.length,
            changes: results.map((r) => ({ productId: r.productId, priceGhs: r.priceGhs, previousPriceGhs: r.previousPriceGhs })),
        },
        ipAddress: req.ip,
    });
    res.json({ success: true, changed: results.length, prices: results });
}));

module.exports = router;
