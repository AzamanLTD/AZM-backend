// routes/tillLiveRoutes.js
// =============================================================================
// The basket and the receipt on the customer's phone (docs/till-on-the-phone.md).
//
// The till, mounted at /api/business-os/pos/live with a limit of its own, because a
// change is sent for every item (orders.manage; the caller's own business, and only
// a basket this person opened):
//   POST /pos/live {code, locationId?}      the customer's code, its QR, or an Azaman number
//   GET  /pos/live/:basketId
//   PUT  /pos/live/:basketId {items, change} the whole basket as it is now
//   POST /pos/live/:basketId/let-go
// and at /api/business-os (orders.view or orders.manage):
//   GET  /pos/orders/:orderId/receipt       { url, kept }
// The sale itself is POST /pos/order with liveBasketId (routes/businessOSPosRoutes.js).
//
// The customer, mounted at /api/me:
//   POST   /shopping-code                   { code, qr, expiresAt }
//   GET    /till-baskets                    { baskets, codes }: whether to offer the code
//   GET    /till-baskets/:basketId
//   POST   /till-baskets/:basketId/yes, POST /till-baskets/:basketId/not-mine
//   GET    /till-receipts?q=&before=        { receipts, next }
//   POST   /till-receipts/keep {link}
//   GET    /till-receipts/:orderId, DELETE /till-receipts/:orderId
//
// Anybody with the link, mounted at /api/public:
//   GET /receipts/:token
// =============================================================================
'use strict';

const express = require('express');
const logger = require('../src/config/logger');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const { applyPosErrorResponse, isPosOrderError } = require('../services/businessOS/posOrderService');
const { newShoppingCode, codesFor } = require('../services/till/shoppingCode');
const live = require('../services/till/liveBasket');
const receipts = require('../services/till/receipts');
const tillAccess = require('../services/businessOS/tillAccess');

const prismaOf = (req) => req.app.get('prisma');
const handle = (fn) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        res.json({ success: true, ...await fn(req, res) });
    } catch (err) {
        if (isPosOrderError(err)) return applyPosErrorResponse(res, err);
        logger.error({ err }, '[tillLive] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
    }
};

// ── The till ─────────────────────────────────────────────────────────────────
const till = express.Router();
till.use(protect, protectActive);
const atTill = (req) => ({ basketId: req.params.basketId, businessProfileId: req.businessProfileId, cashierId: req.user.id });

till.post('/', requirePermission('orders.manage', tillAccess.sale), handle(async (req) => ({
    basket: await live.connect(req.app, { businessProfileId: req.businessProfileId, cashierId: req.user.id, authority: { role: req.user.role, context: req.businessContext }, code: req.body?.code, locationId: tillAccess.branchId(req.body?.locationId) }),
})));
till.use('/:basketId', requirePermission('orders.manage', tillAccess.basket));
till.get('/:basketId', handle(async (req) => ({ basket: await live.show(prismaOf(req), atTill(req)) })));
till.put('/:basketId', handle(async (req) => live.change(prismaOf(req), { ...atTill(req), items: req.body?.items, change: req.body?.change })));
till.post('/:basketId/let-go', handle(async (req) => ({ basket: await live.letGo(prismaOf(req), atTill(req)) })));

const sales = express.Router();
sales.get('/pos/orders/:orderId/receipt', protect, protectActive, requirePermission(['orders.view', 'orders.manage'], tillAccess.receipt), handle(async (req) => (
    { receipt: await receipts.linkForSale(prismaOf(req), { businessProfileId: req.businessProfileId, orderId: req.params.orderId }) }
)));

// ── The customer ─────────────────────────────────────────────────────────────
const customer = express.Router();
customer.use(['/shopping-code', '/till-baskets', '/till-receipts'], protect, protectActive);
const onPhone = (req) => ({ basketId: req.params.basketId, userId: req.user.id });
const theirs = (req) => ({ orderId: req.params.orderId, userId: req.user.id });

customer.post('/shopping-code', handle(async (req) => newShoppingCode(prismaOf(req), req.user.id)));
customer.get('/till-baskets', handle(async (req) => ({
    baskets: await live.openForCustomer(prismaOf(req), req.user.id), codes: await codesFor(prismaOf(req), req.user),
})));
customer.get('/till-baskets/nearby', handle(req => live.nearbyPreference(prismaOf(req), req.user.id, req.query.sessionId)));
customer.post('/till-baskets/nearby', handle(req => live.nearbyPreference(prismaOf(req), req.user.id, req.body?.sessionId, req.body?.enabled ?? null)));
customer.get('/till-baskets/:basketId', handle(async (req) => ({ basket: await live.showTo(prismaOf(req), onPhone(req)) })));
customer.post('/till-baskets/:basketId/yes', handle(async (req) => ({ basket: await live.sayYes(prismaOf(req), onPhone(req)) })));
customer.post('/till-baskets/:basketId/not-mine', handle(async (req) => ({ basket: await live.notMine(prismaOf(req), onPhone(req)) })));
customer.get('/till-receipts', handle(async (req) => receipts.listMine(prismaOf(req), { userId: req.user.id, q: req.query.q, before: req.query.before })));
customer.post('/till-receipts/keep', handle(async (req) => ({ receipt: await receipts.keep(prismaOf(req), { userId: req.user.id, link: req.body?.link }) })));
customer.get('/till-receipts/:orderId', handle(async (req) => ({ receipt: await receipts.mine(prismaOf(req), theirs(req)) })));
customer.delete('/till-receipts/:orderId', handle(async (req) => { await receipts.putAway(prismaOf(req), theirs(req)); return {}; }));

// ── Whoever holds the link ───────────────────────────────────────────────────
const open = express.Router();
open.get('/receipts/:token', handle(async (req, res) => {
    // A receipt is for whoever was given it, not for a search engine.
    res.set('X-Robots-Tag', 'noindex');
    return { receipt: await receipts.readByLink(prismaOf(req), req.params.token) };
}));

module.exports = { tillRouter: till, salesRouter: sales, customerRouter: customer, publicRouter: open };
