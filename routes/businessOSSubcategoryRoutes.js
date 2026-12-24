'use strict';
// =============================================================================
// Business OS: sorting a shop's things into subcategories.
//
// Mounted under /api/business-os (src/routes/index.js).
//
//   GET  /subcategories                    what can be chosen, per marketplace
//   GET  /products/subcategories/suggest   ?name=&sectionId=&category=
//   GET  /products/unsorted                ?limit=&cursor=   with suggestions
//   POST /products/subcategories           { items: [{ productId, subcategory }] }
//
// Reading needs the right to see the menu or the stock list, saving the right
// to change it, as everywhere else products are read and changed. One product's
// subcategory is also an ordinary field of POST and PATCH /api/business/products.
// Not behind the discovery switch: shops sort first, people browse later.
// =============================================================================

const express = require('express');
const logger = require('../src/config/logger');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { logBusinessAudit } = require('../utils/businessAudit');
const { PRODUCT_FULL_READ } = require('../services/productMedia');
const subcategories = require('../services/marketplace/productSubcategoryService');

const router = express.Router();
const PRODUCT_WORK = ['restaurant.menu.manage', 'retail.manage'];
// Auth on each route, not router.use: other /api/business-os requests fall
// through this router and must not pay for a second auth pass here.
const mayRead = [protect, protectActive, requirePermission(PRODUCT_FULL_READ)];
const mayChange = [protect, protectActive, requirePermission(PRODUCT_WORK)];

const wrap = (handler) => async (req, res) => {
    try {
        await handler(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err?.status && err.status < 500) {
            return res.status(err.status).json({
                success: false, code: err.code, message: err.message, ...(err.productId ? { productId: err.productId } : {}),
            });
        }
        logger.error({ err }, '[businessOSSubcategory]');
        return res.status(500).json({ success: false, message: 'Something went wrong on our side. Try again.' });
    }
};
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

router.get('/subcategories', ...mayRead, wrap(async (req, res, prisma) => {
    const [categories, business] = await Promise.all([
        subcategories.choices(prisma),
        prisma.businessProfile.findUnique({ where: { id: req.businessProfileId }, select: { category: true } }),
    ]);
    res.json({ success: true, businessCategory: business?.category ?? null, categories });
}));

router.get('/products/subcategories/suggest', ...mayRead, wrap(async (req, res, prisma) => {
    const suggestion = await subcategories.suggestFor(prisma, {
        businessProfileId: req.businessProfileId,
        name: text(req.query.name, 200),
        sectionId: text(req.query.sectionId, 64) || null,
        category: text(req.query.category, 40) || null,
    });
    res.json({ success: true, suggestion });
}));

router.get('/products/unsorted', ...mayRead, wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await subcategories.unsorted(prisma, req.businessProfileId, req.query) });
}));

router.post('/products/subcategories', ...mayChange, wrap(async (req, res, prisma) => {
    const businessProfileId = req.businessProfileId;
    const result = await subcategories.setSubcategories(prisma, businessProfileId, req.body?.items);
    if (result.saved.length) {
        await logBusinessAudit(prisma, {
            businessProfileId,
            actorId: req.user.id,
            actorName: req.user.username,
            action: 'PRODUCT_SUBCATEGORIES_SET',
            targetType: 'BusinessProduct',
            targetId: null,
            metadata: { count: result.saved.length, changes: result.saved },
            ipAddress: req.ip,
        });
    }
    res.json({ success: true, ...result });
}));

module.exports = router;
