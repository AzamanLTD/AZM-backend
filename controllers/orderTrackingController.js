// controllers/orderTrackingController.js
// =============================================================================
// AZAMAN — Order Tracking Controller (Phase 3)
//
// Real-time order tracking with live courier location, ETA, and status timeline.
// Socket.IO events: 'order:location', 'order:status', 'order:eta'
// =============================================================================

const logger = require('../src/config/logger');
const { withOrderTrackingMutation } = require('../services/orderTrackingMutationSafeService');
const { isTillOrder } = require('../src/lib/tillOrder');

const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
        logger.error(`[orderTrackingCtrl] ${fn.name}:`, err.message);
        res.status(400).json({ success: false, message: err.message });
    }
};

// What the customer reads when the business adds no note of its own.
const TRACKING_NOTICES = {
    PREPARING: 'Your order is being prepared.',
    READY: 'Your order is ready.',
    OUT_FOR_DELIVERY: 'Your order is on its way.',
    DELIVERED: 'Your order was delivered.',
};
const trackingNotice = (status) => TRACKING_NOTICES[status.toUpperCase()] || 'There is news about your order.';

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isValidLatitude = (value) => isFiniteNumber(value) && value >= -90 && value <= 90;
const isValidLongitude = (value) => isFiniteNumber(value) && value >= -180 && value <= 180;

const assertOrderParticipant = async (prisma, orderId, userId) => {
    const order = await prisma.businessOrder.findUnique({
        where: { id: orderId },
        select: { customerId: true, businessProfileId: true, status: true, orderRef: true }
    });

    if (!order) return { order: null, authorized: false };
    // A till sale is nobody's purchase: the person an old till sale was
    // recorded against (the cashier) is not its customer.
    if (order.customerId === userId && !isTillOrder(order)) return { order, authorized: true };

    // The business's side: the owner, or staff with an orders right
    // (services/businessActor). It used to select BusinessProfile.ownerId,
    // which does not exist, so every business-side call failed.
    const { resolveBusinessActor } = require('../services/businessActor');
    const actor = await resolveBusinessActor(prisma, { id: userId }, { anyOf: ['orders.view', 'orders.manage'] });
    return { order, authorized: Boolean(actor && actor.businessProfileId === order.businessProfileId) };
};

// The business updates tracking: its owner, or staff with orders.manage (the
// people delivering). Each update used to select BusinessProfile.ownerId,
// which does not exist, so no business could ever update tracking.
const _businessCanUpdate = async (prisma, userId, businessProfileId) => {
    const { resolveBusinessActor } = require('../services/businessActor');
    const actor = await resolveBusinessActor(prisma, { id: userId }, { anyOf: ['orders.manage'] });
    return Boolean(actor && actor.businessProfileId === businessProfileId);
};

const ensureTracking = async (prisma, orderId, businessProfileId) => {
    return prisma.orderTracking.upsert({
        where: { orderId },
        create: { orderId, businessProfileId },
        update: {},
    });
};

// GET /api/orders/:orderId/tracking — get tracking info for an order
exports.getTracking = wrap(async function getTracking(req, res) {
    const prisma = req.app.get('prisma');
    const { orderId } = req.params;
    const userId = req.user.id;

    const { order, authorized } = await assertOrderParticipant(prisma, orderId, userId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!authorized) return res.status(403).json({ success: false, message: 'Not authorized' });

    let tracking = await prisma.orderTracking.findUnique({
        where: { orderId },
    });

    if (!tracking) {
        if (order.status === 'PAID' || order.status === 'DELIVERED') {
            tracking = await ensureTracking(prisma, orderId, order.businessProfileId);
        } else {
            return res.json({ success: true, tracking: null, message: 'Tracking not available yet' });
        }
    }

    res.json({ success: true, tracking });
});

// PUT /api/orders/:orderId/tracking/location — update courier location (business/driver only)
exports.updateLocation = wrap(async function updateLocation(req, res) {
    const prisma = req.app.get('prisma');
    const { orderId } = req.params;
    const userId = req.user.id;
    const { latitude, longitude, heading, speedKmh } = req.body;

    if (!isValidLatitude(latitude) || !isValidLongitude(longitude)) {
        return res.status(400).json({ success: false, message: 'valid latitude and longitude required' });
    }
    if (heading != null && (!isFiniteNumber(heading) || heading < 0 || heading >= 360)) {
        return res.status(400).json({ success: false, message: 'invalid heading' });
    }
    if (speedKmh != null && (!isFiniteNumber(speedKmh) || speedKmh < 0)) {
        return res.status(400).json({ success: false, message: 'invalid speedKmh' });
    }

    const order = await prisma.businessOrder.findUnique({
        where: { id: orderId },
        select: { businessProfileId: true }
    });

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!(await _businessCanUpdate(prisma, userId, order.businessProfileId))) {
        return res.status(403).json({ success: false, message: 'Only the business can update location' });
    }

    await ensureTracking(prisma, orderId, order.businessProfileId);

    const eventTimestamp = new Date().toISOString();
    const tracking = await prisma.orderTracking.update({
        where: { orderId },
        data: {
            courierLatitude: latitude,
            courierLongitude: longitude,
            courierHeading: heading ?? null,
            courierSpeedKmh: speedKmh ?? null,
            lastPingAt: new Date(eventTimestamp),
        },
    });

    const io = req.app.get('io');
    if (io) {
        io.to(`order:${orderId}`).emit('order:location', {
            orderId,
            latitude,
            longitude,
            heading: heading ?? null,
            speedKmh: speedKmh ?? null,
            timestamp: eventTimestamp,
        });
    }

    res.json({ success: true, tracking });
});

// PUT /api/orders/:orderId/tracking/eta — update ETA
exports.updateEta = wrap(async function updateEta(req, res) {
    const prisma = req.app.get('prisma');
    const { orderId } = req.params;
    const userId = req.user.id;
    const { estimatedArrival } = req.body;

    if (typeof estimatedArrival !== 'string' || Number.isNaN(Date.parse(estimatedArrival))) {
        return res.status(400).json({ success: false, message: 'valid estimatedArrival required' });
    }

    const order = await prisma.businessOrder.findUnique({
        where: { id: orderId },
        select: { businessProfileId: true }
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!(await _businessCanUpdate(prisma, userId, order.businessProfileId))) {
        return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    await ensureTracking(prisma, orderId, order.businessProfileId);

    const tracking = await prisma.orderTracking.update({
        where: { orderId },
        data: { estimatedArrival: new Date(estimatedArrival) },
    });

    const io = req.app.get('io');
    if (io) {
        io.to(`order:${orderId}`).emit('order:eta', {
            orderId, estimatedArrival,
        });
    }

    res.json({ success: true, tracking });
});

// POST /api/orders/:orderId/tracking/status — update tracking status (add to timeline)
exports.updateStatus = wrap(async function updateStatus(req, res) {
    const prisma = req.app.get('prisma');
    const { orderId } = req.params;
    const userId = req.user.id;
    const { status, note, driverName, driverPhone, vehiclePlate, deliveryAddress, deliveryLat, deliveryLng } = req.body;

    if (typeof status !== 'string' || status.trim().length === 0 || status.length > 64) {
        return res.status(400).json({ success: false, message: 'invalid status' });
    }
    if (note != null && (typeof note !== 'string' || note.length > 1000)) {
        return res.status(400).json({ success: false, message: 'invalid note' });
    }

    const order = await prisma.businessOrder.findUnique({
        where: { id: orderId },
        select: { businessProfileId: true, customerId: true, status: true, orderRef: true }
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!(await _businessCanUpdate(prisma, userId, order.businessProfileId))) {
        return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    if (deliveryLat != null && !isValidLatitude(deliveryLat)) {
        return res.status(400).json({ success: false, message: 'invalid deliveryLat' });
    }
    if (deliveryLng != null && !isValidLongitude(deliveryLng)) {
        return res.status(400).json({ success: false, message: 'invalid deliveryLng' });
    }

    let eventTimestamp;
    let updatedTracking;

    await withOrderTrackingMutation(
        prisma,
        orderId,
        order.businessProfileId,
        async (tx, tracking) => {
            eventTimestamp = new Date().toISOString();
            const timeline = Array.isArray(tracking.timeline) ? [...tracking.timeline] : [];
            timeline.push({ status: status.trim(), note: note || '', timestamp: eventTimestamp });

            const updateData = { timeline };
            if (driverName) updateData.driverName = driverName;
            if (driverPhone) updateData.driverPhone = driverPhone;
            if (vehiclePlate) updateData.vehiclePlate = vehiclePlate;
            if (deliveryAddress) updateData.deliveryAddress = deliveryAddress;
            if (deliveryLat != null) updateData.deliveryLatitude = deliveryLat;
            if (deliveryLng != null) updateData.deliveryLongitude = deliveryLng;
            if (status.trim() === 'DELIVERED') updateData.actualArrival = new Date(eventTimestamp);

            updatedTracking = await tx.orderTracking.update({
                where: { orderId },
                data: updateData,
            });

            return updatedTracking;
        },
    );

    const notificationService = req.app.get('notificationService');
    // A walk-in sale (customerId NULL) has no customer to notify, and an old
    // till sale's recorded customer is the cashier, not a customer.
    if (notificationService && order.customerId != null && !isTillOrder(order)) {
        // The update is saved; a notice that fails must not turn it into an error.
        await notificationService.sendNotification({
            userId: order.customerId,
            category: 'STOREFRONT',
            title: `Order ${order.orderRef}`,
            body: note || trackingNotice(status.trim()),
            actionPayload: {
                action: 'OPEN_ORDER',
                type: 'ORDER_TRACKING',
                orderId,
                orderRef: order.orderRef,
                status: status.trim(),
            },
        }).catch((err) => logger.error({ err, orderId }, '[orderTracking] the customer was not notified'));
    }

    const io = req.app.get('io');
    if (io) {
        io.to(`order:${orderId}`).emit('order:status', {
            orderId, status: status.trim(), note: note || '', timestamp: eventTimestamp,
            tracking: updatedTracking,
        });
    }

    res.json({ success: true, tracking: updatedTracking });
});

// GET /api/orders/:orderId/tracking/timeline — get status timeline only
exports.getTimeline = wrap(async function getTimeline(req, res) {
    const prisma = req.app.get('prisma');
    const { orderId } = req.params;
    const userId = req.user.id;

    const { order, authorized } = await assertOrderParticipant(prisma, orderId, userId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!authorized) return res.status(403).json({ success: false, message: 'Not authorized' });

    const tracking = await prisma.orderTracking.findUnique({
        where: { orderId },
        select: { timeline: true }
    });

    if (!tracking) return res.json({ success: true, timeline: [] });
    res.json({ success: true, timeline: tracking.timeline || [] });
});
