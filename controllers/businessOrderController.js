// controllers/businessOrderController.js
// =============================================================================
// AZAMAN — BUSINESS ORDER CONTROLLER (2026-06-16)
//
// HTTP layer for the Business Portal order management. Mirrors the conventions
// in businessController.js / escrowController.js:
//   prisma = req.app.get('prisma'); io = req.app.get('socketio');
//   userId = req.user.id;
//   success → { success: true, ... }; error → { success: false, message }.
//
// This controller NEVER moves USDC. Order state transitions that require fund
// movement (PAID/COMPLETED/REFUNDED) are driven by escrowService hooks, not here.
// =============================================================================

const logger = require('../src/config/logger');
const businessOrderService = require('../services/businessOrderService');
const { isTillOrder } = require('../src/lib/tillOrder');

// ── helpers ───────────────────────────────────────────────────────────────────

// The business the caller acts for: the owner, or staff holding the right
// (services/businessActor). Reading orders needs orders.view or
// orders.manage; handing an order over needs orders.manage.
const ORDER_READ = ['orders.view', 'orders.manage'];
const ORDER_WORK = ['orders.manage'];
async function _ownedProfile(prisma, user, anyOf) {
    const { actorProfile } = require('../services/businessActor');
    return actorProfile(prisma, user, anyOf, { id: true, businessName: true, kybStatus: true });
}

// =============================================================================
// 1. GET /api/business/orders/stats — dashboard aggregates (owner only).
//    MUST be declared before /:orderId in the route file.
// =============================================================================
exports.getBusinessStats = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const profile = await _ownedProfile(prisma, req, ORDER_READ);
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You do not have permission for this business\'s orders.' });
        }

        const stats = await businessOrderService.getBusinessStats(prisma, {
            businessProfileId: profile.id
        });

        return res.status(200).json({ success: true, stats });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 2. GET /api/business/orders — list orders for the caller's business.
// =============================================================================
exports.listBusinessOrders = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const profile = await _ownedProfile(prisma, req, ORDER_READ);
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You do not have permission for this business\'s orders.' });
        }

        const { status, customerId, productId, dateFrom, dateTo, limit, cursor } = req.query;

        const result = await businessOrderService.listOrdersForBusiness(prisma, {
            businessProfileId: profile.id,
            status,
            customerId,
            productId,
            dateFrom,
            dateTo,
            limit,
            cursor
        });

        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 3. GET /api/business/orders/:orderId — order detail (owner OR customer).
// =============================================================================
exports.getOrder = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { orderId } = req.params;

        const order = await businessOrderService.getOrder(prisma, { orderId });
        const profile = order ? await _ownedProfile(prisma, req, ORDER_READ) : null;
        const isOwner = Boolean(order && profile && profile.id === order.businessProfileId);
        // An old till sale carries the cashier's id: it is not their purchase.
        const isCustomer = Boolean(order && userId === order.customerId && !isTillOrder(order));
        // Someone who may not see the order is answered exactly as if it did
        // not exist: a 403 for a real order and a 404 for a missing one told
        // anyone which order ids exist.
        if (!isOwner && !isCustomer) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }

        return res.status(200).json({ success: true, order });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 4. PATCH /api/business/orders/:orderId/delivered — mark delivered (owner only).
// =============================================================================
exports.markDelivered = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const userId = req.user.id;
        const { orderId } = req.params;
        const { deliveryNotes } = req.body;

        const profile = await _ownedProfile(prisma, req, ORDER_WORK);
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You do not have permission for this business\'s orders.' });
        }

        const order = await businessOrderService.markDelivered(prisma, {
            orderId,
            businessProfileId: profile.id,
            // The general order desk cannot verify a storefront code.
            legacyOnly: true,
            deliveryNotes
        });

        // A walk-in sale (customerId NULL) has no one to tell.
        if (io && order.customerId != null) {
            io.to(`user_${order.customerId}`).emit('business_order_delivered', { order });
        }

        // Did the hand-over settle it (the buyer had already confirmed)?
        let settledNow = false;
        if (order.escrowId) {
            try {
                const e = await prisma.smartEscrow.findUnique({ where: { id: order.escrowId }, select: { status: true } });
                settledNow = !!e && e.status === 'SETTLED';
            } catch (_) { /* the notice falls back to the window wording */ }
        }
        const notificationService = req.app.get('notificationService');
        if (notificationService && order.customerId != null) {
            setImmediate(() => {
                // An escrow-paid order: the buyer has the release window to
                // confirm or report a problem (businessOrderService).
                const hours = Math.round(businessOrderService.ORDER_RELEASE_AFTER_DELIVERY_MS / 3600000);
                notificationService.sendNotification({
                    userId:   order.customerId,
                    title:    'Order handed over',
                    body:     !order.escrowId
                        ? `${profile.businessName} has marked your order "${order.title}" as delivered.`
                        : (settledNow
                            ? `${profile.businessName} handed over "${order.title}". You had already confirmed, so the store has been paid.`
                            : `${profile.businessName} says "${order.title}" was handed over. Tap Got it, or report a problem within ${Math.round(hours / 24)} days. After that the store is paid.`),
                    category: 'GENERAL',
                    actionPayload: {
                        route:   '/my-orders',
                        orderId: order.id
                    }
                }).catch((e) => logger.error({ err: e }, '[markDelivered] notification'));
            });
        }

        return res.status(200).json({ success: true, order });
    } catch (err) {
        const status = err && err.code === 'STORE_SUSPENDED' ? 403
            : (['ORDER_NOT_PAID', 'ORDER_HANDOVER_REQUIRED'].includes(err?.code) ? 409 : 400);
        return res.status(status).json({ success: false, code: err && err.code, message: err.message });
    }
};

// =============================================================================
// 5. GET /api/business/my-orders — caller's own purchase history (any user).
// =============================================================================
exports.listMyOrders = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { status, limit, cursor } = req.query;

        const result = await businessOrderService.listOrdersForCustomer(prisma, {
            customerId: userId,
            status,
            limit,
            cursor
        });

        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};
