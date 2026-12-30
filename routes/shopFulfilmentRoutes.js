// routes/shopFulfilmentRoutes.js
// =============================================================================
// Shop fulfilment (services/shopFulfilmentService.js).
//
// Staff, mounted at /api/business-os (the caller's own business only):
//   GET  /shop/orders?view=open|done&branchId=  orders.view | orders.manage
//   GET  /shop/orders/:orderId                  orders.view | orders.manage
//   POST /shop/orders/:orderId/stage {stage}    orders.manage
//   POST /shop/orders/:orderId/stage/back {from} orders.manage; a wrong tap, until
//        it is handed over
//   POST /shop/orders/:orderId/branch {locationId} orders.manage
//   POST /shop/orders/:orderId/cancel {reason}  orders.manage
//   POST /shop/orders/cancel {orderIds, reason} orders.manage
//   POST /shop/orders/:orderId/handover {code, collected}
//                                               orders.manage
//   POST /shop/orders/handover {code, collected}
//        the scanned QR names the order        orders.manage
//   GET  /shop/problems?view=open|done          orders.view | orders.manage
//   POST /shop/problems/:problemId/answer {answer, note?, amountGhs?}
//        EXCHANGE, REFUSED: orders.manage; MONEY_BACK: also orders.refund
//   POST /shop/problems/:problemId/goods {back, given?}   once; orders.manage
//   GET  /shop/fulfilment-settings              orders.view | orders.manage |
//                                               retail.manage | storefront.manage
//   PATCH /shop/fulfilment-settings {pickup?, delivery?, deliveryPlan?: {inHouse, couriers}}
//                                               retail.manage | storefront.manage
//
// Public, mounted at /api/storefront:
//   GET /:businessProfileId/fulfilment-options   { options: { pickup, delivery },
//        askBranch, branches: [{ id, label, address, phone }] }
//
// Customer, mounted at /api/me:
//   GET    /addresses, POST /addresses, PATCH /addresses/:id,
//   DELETE /addresses/:id                       the customer's own
//   GET    /shop-orders, GET /shop-orders/:orderId
//        steps, fulfilment and (while open) the pickup code and QR
//   POST   /shop-orders/:orderId/cancel {reason?}   nobody accepted it, nothing paid
//   POST   /shop-orders/:orderId/problem {what, wants, note?, lines?}
//   DELETE /shop-orders/:orderId/problem?problemId=...   take back the reviewed report
//   POST   /shop-orders/:orderId/pickup-code   a new code; unlocks a handover
//        locked after five wrong codes
// =============================================================================
'use strict';

const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const service = require('../services/shopFulfilmentService');
const notices = require('../services/shopOrderNotices');
const cancelling = require('../services/shopOrderCancelService');
const problems = require('../services/shopOrderProblemService');
const { branchChoice } = require('../services/shopOrderBranch');

const prismaOf = (req) => req.app.get('prisma');
const handle = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { service.sendError(res, err); }
};

// ── Staff ────────────────────────────────────────────────────────────────────
const staff = express.Router();
staff.use('/shop', protect, protectActive);

staff.get('/shop/orders', requirePermission(['orders.view', 'orders.manage']), handle(async (req, res) => {
    const orders = await service.listStaffOrders(prismaOf(req), {
        businessProfileId: req.businessProfileId,
        view: req.query.view === 'done' ? 'done' : 'open',
        limit: req.query.limit,
        branchId: req.query.branchId,
    });
    res.json({ success: true, orders });
}));

staff.get('/shop/orders/:orderId', requirePermission(['orders.view', 'orders.manage']), handle(async (req, res) => {
    res.json({ success: true, order: await service.staffOrder(prismaOf(req), { businessProfileId: req.businessProfileId, orderId: req.params.orderId }) });
}));

staff.post('/shop/orders/handover', requirePermission(['orders.manage']), handle(async (req, res) => {
    const order = await service.handOver(prismaOf(req), {
        businessProfileId: req.businessProfileId,
        orderId: null,
        code: req.body?.code,
        collected: req.body?.collected,
        requireExternalReceipt: true,
        actorId: req.user.id,
    });
    res.json({ success: true, order });
}));

const actorOf = (req) => ({ id: req.user.id, username: req.user.username });

staff.post('/shop/orders/cancel', requirePermission(['orders.manage']), handle(async (req, res) => {
    const results = await cancelling.cancelByShop(req.app, {
        businessProfileId: req.businessProfileId, orderIds: req.body?.orderIds, reason: req.body?.reason, actor: actorOf(req), ip: req.ip,
    });
    res.json({ success: true, results: results.map(({ status, ...result }) => result) });
}));

staff.post('/shop/orders/:orderId/cancel', requirePermission(['orders.manage']), handle(async (req, res) => {
    const [{ status, cancelled, code, message, orderId, orderRef, ...rest }] = await cancelling.cancelByShop(req.app, {
        businessProfileId: req.businessProfileId, orderIds: [req.params.orderId], reason: req.body?.reason, actor: actorOf(req), ip: req.ip,
    });
    if (!cancelled) return res.status(status || 500).json({ success: false, code, message });
    return res.json({ success: true, ...rest, order: await service.staffOrder(prismaOf(req), { businessProfileId: req.businessProfileId, orderId }) });
}));

// ── Something is wrong with an order ─────────────────────────────────────────
staff.get('/shop/problems', requirePermission(['orders.view', 'orders.manage']), handle(async (req, res) => {
    res.json({ success: true, problems: await problems.listForShop(prismaOf(req), { businessProfileId: req.businessProfileId, view: req.query.view, limit: req.query.limit }) });
}));
const answered = async (req, res, { already, orderId }) => res.json({
    success: true, already, order: await service.staffOrder(prismaOf(req), { businessProfileId: req.businessProfileId, orderId }),
});
staff.post('/shop/problems/:problemId/answer', requirePermission(['orders.manage']), handle(async (req, res) => {
    const held = req.resolvedPermissions || [];
    await answered(req, res, await problems.answer(req.app, {
        businessProfileId: req.businessProfileId, problemId: req.params.problemId, actor: actorOf(req), input: req.body || {},
        mayGiveBack: held.includes('*') || held.includes('orders.refund'),
    }));
}));
staff.post('/shop/problems/:problemId/goods', requirePermission(['orders.manage']), handle(async (req, res) => {
    await answered(req, res, await problems.goods(req.app, {
        businessProfileId: req.businessProfileId, problemId: req.params.problemId, actor: actorOf(req), ip: req.ip, input: req.body || {},
    }));
}));

staff.post('/shop/orders/:orderId/stage', requirePermission(['orders.manage']), handle(async (req, res) => {
    const order = await service.moveStage(prismaOf(req), {
        businessProfileId: req.businessProfileId,
        orderId: req.params.orderId,
        stage: req.body?.stage,
        expectedCourier: req.body?.expectedCourier,
        expectedDeliveryFeeVersion: req.body?.expectedDeliveryFeeVersion,
        actorId: req.user.id,
        onMoved: (moved) => setImmediate(() => notices.stageReached(req.app, moved, moved.businessProfile?.businessName)),
    });
    res.json({ success: true, order });
}));

staff.post('/shop/orders/:orderId/stage/back', requirePermission(['orders.manage']), handle(async (req, res) => {
    const from = String(req.body?.from ?? '').trim().toUpperCase();
    const order = await service.stepBack(prismaOf(req), {
        businessProfileId: req.businessProfileId, orderId: req.params.orderId, from, actorId: req.user.id,
        onMoved: (moved) => setImmediate(() => notices.stageTakenBack(req.app, moved, { from, shopName: moved.businessProfile?.businessName })),
    });
    res.json({ success: true, order });
}));

const feeAction = deciding => handle(async (req, res) => {
    if (req.adminBusinessScope) return res.status(403).json({ success: false, message: 'Use a member account.' });
    const { fee, repeated, order } = await service.deliveryFee(prismaOf(req), {
        orderId: req.params.orderId, businessProfileId: req.businessProfileId,
        userId: req.user.id, input: req.body, deciding,
    });
    if (!repeated) setImmediate(() => notices.deliveryFee(req.app, order, fee.status));
    res.json({ success: true, orderId: order.id, fee });
});

staff.post('/shop/orders/:orderId/delivery-fee', requirePermission(['orders.manage']), feeAction(false));

staff.post('/shop/orders/:orderId/courier', requirePermission(['orders.manage']), handle(async (req, res) => {
    const order = await service.chooseCourier(prismaOf(req), {
        businessProfileId: req.businessProfileId, orderId: req.params.orderId,
        courier: req.body?.courier, previous: req.body?.previous,
        expectedDeliveryFeeVersion: req.body?.expectedDeliveryFeeVersion,
    });
    res.json({ success: true, order });
}));

staff.post('/shop/orders/:orderId/branch', requirePermission(['orders.manage']), handle(async (req, res) => {
    const order = await service.setBranch(prismaOf(req), {
        businessProfileId: req.businessProfileId, orderId: req.params.orderId, locationId: req.body?.locationId,
        onMoved: (moved) => setImmediate(() => notices.branchSet(req.app, moved)),
    });
    res.json({ success: true, order });
}));

staff.post('/shop/orders/:orderId/handover', requirePermission(['orders.manage']), handle(async (req, res) => {
    const order = await service.handOver(prismaOf(req), {
        businessProfileId: req.businessProfileId,
        orderId: req.params.orderId,
        code: req.body?.code,
        collected: req.body?.collected,
        requireExternalReceipt: true,
        actorId: req.user.id,
    });
    res.json({ success: true, order });
}));


staff.get('/shop/fulfilment-settings', requirePermission(['orders.view', 'orders.manage', 'retail.manage', 'storefront.manage']), handle(async (req, res) => {
    res.json({ success: true, options: await service.readStoreOptions(prismaOf(req), req.businessProfileId, true) });
}));

staff.patch('/shop/fulfilment-settings', requirePermission(['retail.manage', 'storefront.manage']), handle(async (req, res) => {
    res.json({ success: true, options: await service.writeStoreOptions(prismaOf(req), req.businessProfileId, req.body) });
}));

// ── Public ───────────────────────────────────────────────────────────────────
const publicRouter = express.Router();
publicRouter.get('/:businessProfileId/fulfilment-options', handle(async (req, res) => {
    const options = await service.readStoreOptions(prismaOf(req), req.params.businessProfileId);
    res.json({ success: true, options, ...await branchChoice(prismaOf(req), req.params.businessProfileId) });
}));

// ── Customer ─────────────────────────────────────────────────────────────────
const customer = express.Router();
customer.use(protect, protectActive);

customer.get('/addresses', handle(async (req, res) => {
    res.json({ success: true, addresses: await service.listAddresses(prismaOf(req), req.user.id) });
}));
customer.post('/addresses', handle(async (req, res) => {
    res.status(201).json({ success: true, address: await service.createAddress(prismaOf(req), req.user.id, req.body) });
}));
customer.patch('/addresses/:id', handle(async (req, res) => {
    res.json({ success: true, address: await service.updateAddress(prismaOf(req), req.user.id, req.params.id, req.body) });
}));
customer.delete('/addresses/:id', handle(async (req, res) => {
    res.json({ success: true, ...(await service.deleteAddress(prismaOf(req), req.user.id, req.params.id)) });
}));
customer.post('/shop-orders/:orderId/delivery-fee', feeAction(true));
customer.get('/shop-orders', handle(async (req, res) => {
    res.json({ success: true, orders: await service.customerOrders(prismaOf(req), { userId: req.user.id, limit: req.query.limit }) });
}));
customer.get('/shop-orders/:orderId', handle(async (req, res) => {
    res.json({ success: true, order: await service.customerOrder(prismaOf(req), { userId: req.user.id, orderId: req.params.orderId }) });
}));
// Before anybody at the shop accepted it and before any money was sent.
customer.post('/shop-orders/:orderId/cancel', handle(async (req, res) => {
    const { already } = await cancelling.cancelByCustomer(req.app, { userId: req.user.id, orderId: req.params.orderId, reason: req.body?.reason });
    res.json({ success: true, already, order: await service.customerOrder(prismaOf(req), { userId: req.user.id, orderId: req.params.orderId }) });
}));
const asked = async (req, res, { already }) => res.json({
    success: true, already, order: await service.customerOrder(prismaOf(req), { userId: req.user.id, orderId: req.params.orderId }),
});
customer.post('/shop-orders/:orderId/problem', handle(async (req, res) => {
    await asked(req, res, await problems.ask(req.app, { userId: req.user.id, orderId: req.params.orderId, input: req.body || {} }));
}));
customer.delete('/shop-orders/:orderId/problem', handle(async (req, res) => {
    // Inspect the original query so duplicate, nested or truncated parameters
    // cannot fall through to the unguarded request made by older clients.
    const start = req.originalUrl.indexOf('?');
    let problemId;
    if (start >= 0) {
        const query = new URLSearchParams(req.originalUrl.slice(start + 1));
        if (query.size !== 1 || !query.has('problemId')) {
            throw new service.ShopFulfilmentError(400, 'PROBLEM_ID_INVALID', 'Choose one request to take back.');
        }
        problemId = query.get('problemId');
    }
    await asked(req, res, await problems.withdraw(req.app, { userId: req.user.id, orderId: req.params.orderId, problemId }));
}));
// A new pickup code: the old one stops working, and a handover locked after
// five wrong codes opens again.
customer.post('/shop-orders/:orderId/pickup-code', handle(async (req, res) => {
    res.json({ success: true, order: await service.refreshPickupCode(prismaOf(req), { userId: req.user.id, orderId: req.params.orderId }) });
}));

module.exports = { staffRouter: staff, customerRouter: customer, publicRouter };
