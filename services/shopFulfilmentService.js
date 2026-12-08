// services/shopFulfilmentService.js
// =============================================================================
// Shop fulfilment: how a store order gets from "paid" to "in the customer's
// hands", and what the customer sees on the way.
//
//   • Fulfilment is PICKUP or DELIVERY, chosen at checkout. A delivery order
//     carries a copy of one of the customer's own saved addresses
//     (CustomerAddress), so editing or deleting the address later never
//     changes the order.
//   • Staff move the order forward through the steps the customer sees:
//       ACCEPTED -> PACKED -> READY (pickup) / OUT_FOR_DELIVERY (delivery)
//     and finally HANDED_OVER, which only the handover call sets. Steps only
//     go forward; a step may be skipped.
//   • Handover needs the customer's pickup code (six digits, or the QR the
//     app shows). The code is never stored: it is an HMAC of the order id
//     under a server secret, so a staff read can never leak it and a database
//     copy cannot produce it. Only the customer's own read returns it.
//   • An escrow order must be PAID to be worked on, and its handover goes
//     through businessOrderService.markDelivered (the escrow's store side).
//     A pay-at-the-store order (no escrow, still AWAITING_PAYMENT) can be
//     worked on at once; at handover staff confirm the money was collected,
//     and the order completes.
//
// Rights (routes/shopFulfilmentRoutes.js): reading the orders list needs
// orders.view or orders.manage; moving a step or handing over needs
// orders.manage. Every write is scoped to the caller's own business.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const { excludingTillOrders } = require('../src/lib/tillOrder');
const { emitBusinessOrder, EVENTS } = require('../src/sockets/liveChannels');
const logger = require('../src/config/logger');

const FULFILMENTS = Object.freeze(['PICKUP', 'DELIVERY']);
const STAGES = Object.freeze(['ACCEPTED', 'PACKED', 'READY', 'OUT_FOR_DELIVERY', 'HANDED_OVER']);
const STAGE_RANK = Object.freeze({ ACCEPTED: 1, PACKED: 2, READY: 3, OUT_FOR_DELIVERY: 3, HANDED_OVER: 4 });
const MAX_ADDRESSES = 10;
const QR_PREFIX = 'azaman-pickup:v1:';

class ShopFulfilmentError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
const fail = (status, code, message) => { throw new ShopFulfilmentError(status, code, message); };

// ── Pickup code ──────────────────────────────────────────────────────────────

function codeSecret() {
    const secret = process.env.PICKUP_CODE_SECRET || process.env.JWT_SECRET;
    if (!secret) fail(503, 'PICKUP_CODE_UNAVAILABLE', 'Pickup codes are not available right now.');
    return secret;
}

/** The order's six-digit pickup code. Derived, never stored. */
function pickupCodeFor(orderId) {
    const digest = crypto.createHmac('sha256', codeSecret()).update(`pickup:${orderId}`).digest();
    return String(digest.readUInt32BE(0) % 1000000).padStart(6, '0');
}

/** What the customer's QR carries: the order and its code. */
function pickupQrFor(orderId) {
    return `${QR_PREFIX}${orderId}:${pickupCodeFor(orderId)}`;
}

/** A scanned QR or a typed code -> { orderId?, code }. Null when neither. */
function readPickupInput(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (text.startsWith(QR_PREFIX)) {
        const rest = text.slice(QR_PREFIX.length);
        const cut = rest.lastIndexOf(':');
        if (cut <= 0) return null;
        const orderId = rest.slice(0, cut);
        const code = rest.slice(cut + 1);
        if (!/^\d{6}$/.test(code) || orderId.length > 64) return null;
        return { orderId, code };
    }
    const digits = text.replace(/\s+/g, '');
    return /^\d{6}$/.test(digits) ? { code: digits } : null;
}

function codeMatches(orderId, code) {
    const expected = Buffer.from(pickupCodeFor(orderId));
    const given = Buffer.from(String(code));
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// ── Shapes ───────────────────────────────────────────────────────────────────

const fulfilmentOf = (order) => (order.fulfilment === 'DELIVERY' ? 'DELIVERY' : 'PICKUP');

/** The steps this order shows, in order, each done or not. */
function stepsFor(order) {
    const fulfilment = fulfilmentOf(order);
    const third = fulfilment === 'DELIVERY' ? 'OUT_FOR_DELIVERY' : 'READY';
    const reached = order.shopStage ? STAGE_RANK[order.shopStage] || 0 : 0;
    const placed = { stage: 'PLACED', done: true, at: order.createdAt };
    const list = ['ACCEPTED', 'PACKED', third, 'HANDED_OVER'].map((stage) => ({
        stage,
        done: reached >= STAGE_RANK[stage],
        at: order.shopStage === stage ? order.shopStageAt : null,
    }));
    return [placed, ...list];
}

/** The steps staff may move this order to next (never HANDED_OVER). */
function nextStagesFor(order) {
    const third = fulfilmentOf(order) === 'DELIVERY' ? 'OUT_FOR_DELIVERY' : 'READY';
    const reached = order.shopStage ? STAGE_RANK[order.shopStage] || 0 : 0;
    return ['ACCEPTED', 'PACKED', third].filter((stage) => STAGE_RANK[stage] > reached);
}

/** Who pays where: 'PAID' (held by Azaman), 'AT_STORE' or 'WAITING'. */
function paymentOf(order) {
    if (order.status === 'PAID') return 'PAID';
    if (order.status === 'AWAITING_PAYMENT' && !order.escrowId) return 'AT_STORE';
    return 'WAITING';
}

const workable = (order) =>
    !order.isSuspendedStore &&
    order.shopStage !== 'HANDED_OVER' &&
    (order.status === 'PAID' || (order.status === 'AWAITING_PAYMENT' && !order.escrowId));

function moneyOf(order) {
    // Merchants see cedis only. A USDC-kept order shows no amount here; the
    // portal and app show its cedi text from the order read instead.
    if (order.currency === 'GHS' && order.amountGhs != null) {
        return { currency: 'GHS', amount: new Prisma.Decimal(String(order.amountGhs)).toFixed(2) };
    }
    return { currency: null, amount: null };
}

const ORDER_SELECT = Object.freeze({
    id: true,
    orderRef: true,
    title: true,
    status: true,
    escrowId: true,
    currency: true,
    amountGhs: true,
    customerId: true,
    businessProfileId: true,
    fulfilment: true,
    shopStage: true,
    shopStageAt: true,
    deliveryAddress: true,
    deliveryNotes: true,
    customerNotes: true,
    createdAt: true,
    items: { select: { id: true, name: true, quantity: true, productId: true } },
    customer: { select: { id: true, displayName: true } },
});

function staffView(order) {
    return {
        id: order.id,
        orderRef: order.orderRef,
        title: order.title,
        status: order.status,
        payment: paymentOf(order),
        fulfilment: fulfilmentOf(order),
        stage: order.shopStage || null,
        stageAt: order.shopStageAt || null,
        steps: stepsFor(order),
        nextStages: workable(order) ? nextStagesFor(order) : [],
        canHandOver: workable(order),
        deliveryAddress: order.deliveryAddress || null,
        deliveryNotes: order.deliveryNotes || null,
        customerNotes: order.customerNotes || null,
        customer: order.customer ? { id: order.customer.id, displayName: order.customer.displayName || null } : null,
        items: (order.items || []).map((i) => ({ id: i.id, name: i.name, quantity: i.quantity, productId: i.productId })),
        ...moneyOf(order),
        createdAt: order.createdAt,
        // Never the pickup code: staff ask the customer for it.
    };
}

function customerView(order) {
    const view = staffView(order);
    delete view.customer;
    delete view.nextStages;
    delete view.canHandOver;
    const handedOver = order.shopStage === 'HANDED_OVER';
    const open = !handedOver && ['PAID', 'AWAITING_PAYMENT'].includes(order.status);
    return {
        ...view,
        // Only while there is something to collect.
        pickupCode: open ? pickupCodeFor(order.id) : null,
        pickupQr: open ? pickupQrFor(order.id) : null,
    };
}

// ── Saved addresses ──────────────────────────────────────────────────────────

const clean = (value, max) => {
    if (value == null) return null;
    const text = String(value).trim().slice(0, max);
    return text === '' ? null : text;
};
const coordinate = (value, limit) => {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && Math.abs(n) <= limit ? n : undefined;
};

function addressInput(body, { partial = false } = {}) {
    const data = {};
    const has = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);
    if (!partial || has('line1')) {
        const line1 = clean(body?.line1, 200);
        if (!line1) fail(400, 'ADDRESS_LINE_REQUIRED', 'Enter the street or house address.');
        data.line1 = line1;
    }
    for (const [key, max] of [['label', 40], ['area', 100], ['city', 100], ['landmark', 200]]) {
        if (!partial || has(key)) data[key] = clean(body?.[key], max);
    }
    if (!partial || has('phone')) {
        const phone = clean(body?.phone, 20);
        if (phone && !/^\+?[0-9 ()-]{7,20}$/.test(phone)) fail(400, 'ADDRESS_PHONE_INVALID', 'Enter a valid phone number.');
        data.phone = phone;
    }
    for (const [key, limit] of [['latitude', 90], ['longitude', 180]]) {
        if (!partial || has(key)) {
            const n = coordinate(body?.[key], limit);
            if (n === undefined) fail(400, 'ADDRESS_LOCATION_INVALID', 'That map location is not valid.');
            data[key] = n;
        }
    }
    if (has('isDefault')) data.isDefault = body.isDefault === true;
    return data;
}

const ADDRESS_SELECT = Object.freeze({
    id: true, label: true, line1: true, area: true, city: true, landmark: true,
    phone: true, latitude: true, longitude: true, isDefault: true, createdAt: true, updatedAt: true,
});

async function listAddresses(prisma, userId) {
    return prisma.customerAddress.findMany({
        where: { userId },
        orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
        select: ADDRESS_SELECT,
    });
}

async function createAddress(prisma, userId, body) {
    const data = addressInput(body);
    return prisma.$transaction(async (tx) => {
        const count = await tx.customerAddress.count({ where: { userId } });
        if (count >= MAX_ADDRESSES) fail(409, 'ADDRESS_LIMIT', `You can keep up to ${MAX_ADDRESSES} addresses.`);
        // The first address is the default.
        const isDefault = count === 0 ? true : data.isDefault === true;
        if (isDefault && count > 0) await tx.customerAddress.updateMany({ where: { userId }, data: { isDefault: false } });
        return tx.customerAddress.create({ data: { ...data, userId, isDefault }, select: ADDRESS_SELECT });
    });
}

async function updateAddress(prisma, userId, addressId, body) {
    const data = addressInput(body, { partial: true });
    return prisma.$transaction(async (tx) => {
        const existing = await tx.customerAddress.findFirst({ where: { id: String(addressId), userId }, select: { id: true } });
        if (!existing) fail(404, 'ADDRESS_NOT_FOUND', 'Address not found.');
        if (data.isDefault === true) {
            await tx.customerAddress.updateMany({ where: { userId, id: { not: existing.id } }, data: { isDefault: false } });
        }
        return tx.customerAddress.update({ where: { id: existing.id }, data, select: ADDRESS_SELECT });
    });
}

async function deleteAddress(prisma, userId, addressId) {
    return prisma.$transaction(async (tx) => {
        const existing = await tx.customerAddress.findFirst({ where: { id: String(addressId), userId }, select: { id: true, isDefault: true } });
        if (!existing) fail(404, 'ADDRESS_NOT_FOUND', 'Address not found.');
        await tx.customerAddress.delete({ where: { id: existing.id } });
        if (existing.isDefault) {
            const next = await tx.customerAddress.findFirst({ where: { userId }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
            if (next) await tx.customerAddress.update({ where: { id: next.id }, data: { isDefault: true } });
        }
        return { id: existing.id };
    });
}

/** The address copy kept on the order. */
const addressSnapshot = (a) => ({
    addressId: a.id,
    label: a.label || null,
    line1: a.line1,
    area: a.area || null,
    city: a.city || null,
    landmark: a.landmark || null,
    phone: a.phone || null,
    latitude: a.latitude ?? null,
    longitude: a.longitude ?? null,
});

/**
 * Checkout's fulfilment fields -> the order's columns. Omitted fulfilment is
 * a pickup. DELIVERY needs one of the customer's own saved addresses, and a
 * store that has turned delivery off refuses it.
 */
async function fulfilmentForCheckout(prisma, { userId, business, fulfilment, addressId }) {
    const wanted = fulfilment == null || fulfilment === '' ? 'PICKUP' : String(fulfilment).trim().toUpperCase();
    if (!FULFILMENTS.includes(wanted)) fail(400, 'INVALID_FULFILMENT', 'Choose pickup or delivery.');
    const options = storeFulfilmentOptions(business);
    if (wanted === 'PICKUP') {
        if (!options.pickup) fail(409, 'PICKUP_UNAVAILABLE', 'This store does not offer pickup.');
        return { fulfilment: 'PICKUP', deliveryAddress: undefined };
    }
    if (!options.delivery) fail(409, 'DELIVERY_UNAVAILABLE', 'This store does not deliver.');
    if (addressId == null || addressId === '') fail(400, 'ADDRESS_REQUIRED', 'Choose where to deliver.');
    const address = await prisma.customerAddress.findFirst({ where: { id: String(addressId), userId } });
    if (!address) fail(404, 'ADDRESS_NOT_FOUND', 'Address not found.');
    return { fulfilment: 'DELIVERY', deliveryAddress: addressSnapshot(address) };
}

/** What the store offers. Both, unless the store turned one off. */
function storeFulfilmentOptions(business) {
    const meta = business && business.businessMeta && typeof business.businessMeta === 'object' ? business.businessMeta : {};
    const own = meta.shopFulfilment && typeof meta.shopFulfilment === 'object' ? meta.shopFulfilment : {};
    const pickup = own.pickup !== false;
    const delivery = own.delivery !== false;
    // A store cannot switch both off: then it still offers pickup.
    return pickup || delivery ? { pickup, delivery } : { pickup: true, delivery: false };
}

/** The store's own pickup/delivery switches, for the public and staff reads. */
async function readStoreOptions(prisma, businessProfileId) {
    const business = await prisma.businessProfile.findUnique({
        where: { id: String(businessProfileId) },
        select: { id: true, isSuspended: true, businessMeta: true },
    });
    if (!business || business.isSuspended) fail(404, 'STORE_NOT_FOUND', 'Store not found.');
    return storeFulfilmentOptions(business);
}

/** Staff turn pickup or delivery on or off. At least one stays on. */
async function writeStoreOptions(prisma, businessProfileId, body) {
    const want = {};
    for (const key of ['pickup', 'delivery']) {
        if (body && Object.prototype.hasOwnProperty.call(body, key)) {
            if (typeof body[key] !== 'boolean') fail(400, 'INVALID_OPTION', `${key} must be true or false.`);
            want[key] = body[key];
        }
    }
    return prisma.$transaction(async (tx) => {
        // businessMeta holds other settings too: lock, re-read, merge.
        const [row] = await tx.$queryRaw`SELECT "businessMeta" FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
        if (!row) fail(404, 'STORE_NOT_FOUND', 'Store not found.');
        const meta = row.businessMeta && typeof row.businessMeta === 'object' ? row.businessMeta : {};
        const current = storeFulfilmentOptions({ businessMeta: meta });
        const next = { ...current, ...want };
        if (!next.pickup && !next.delivery) fail(409, 'FULFILMENT_NEEDS_ONE', 'Keep pickup or delivery on.');
        await tx.businessProfile.update({
            where: { id: businessProfileId },
            data: { businessMeta: { ...meta, shopFulfilment: { pickup: next.pickup, delivery: next.delivery, updatedAt: new Date().toISOString() } } },
        });
        return next;
    });
}

// ── Staff: list, step, hand over ─────────────────────────────────────────────

const OPEN_WHERE = Object.freeze({
    OR: [
        { status: 'PAID' },
        { status: 'AWAITING_PAYMENT', escrowId: null },
    ],
});

async function listStaffOrders(prisma, { businessProfileId, view = 'open', limit = 50 }) {
    const take = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
    const where = view === 'done'
        ? { businessProfileId, shopStage: 'HANDED_OVER', ...excludingTillOrders() }
        : {
            businessProfileId,
            ...excludingTillOrders(),
            AND: [OPEN_WHERE, { OR: [{ shopStage: null }, { shopStage: { not: 'HANDED_OVER' } }] }],
        };
    const rows = await prisma.businessOrder.findMany({
        where,
        orderBy: view === 'done' ? { shopStageAt: 'desc' } : { createdAt: 'asc' },
        take,
        select: ORDER_SELECT,
    });
    return rows.map(staffView);
}

async function loadOwnOrder(prisma, businessProfileId, orderId) {
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const order = await prisma.businessOrder.findFirst({
        where: { id: orderId, businessProfileId, ...excludingTillOrders() },
        select: { ...ORDER_SELECT, businessProfile: { select: { isSuspended: true } } },
    });
    if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    order.isSuspendedStore = Boolean(order.businessProfile?.isSuspended);
    return order;
}

function assertWorkable(order) {
    if (order.isSuspendedStore) fail(409, 'STORE_SUSPENDED', 'This store is suspended.');
    if (order.shopStage === 'HANDED_OVER') fail(409, 'ALREADY_HANDED_OVER', 'This order was already handed over.');
    if (order.status === 'AWAITING_PAYMENT' && order.escrowId) {
        fail(409, 'ORDER_NOT_PAID', 'This order is not paid yet.');
    }
    if (!['PAID', 'AWAITING_PAYMENT'].includes(order.status)) {
        fail(409, 'ORDER_CLOSED', 'This order is no longer open.');
    }
}

function notify(order, event) {
    try {
        emitBusinessOrder(order.businessProfileId, order.customerId, event, {
            orderId: order.id,
            orderRef: order.orderRef,
            fulfilment: fulfilmentOf(order),
            stage: order.shopStage || null,
            stageAt: order.shopStageAt || null,
            status: order.status,
        });
    } catch (err) {
        logger.warn({ err: err && err.message }, '[shopFulfilment] emit failed');
    }
}

async function moveStage(prisma, { businessProfileId, orderId, stage }) {
    const target = String(stage || '').trim().toUpperCase();
    if (!STAGES.includes(target) || target === 'HANDED_OVER') {
        fail(400, 'INVALID_STAGE', 'Choose accepted, packed, ready or out for delivery.');
    }
    const order = await loadOwnOrder(prisma, businessProfileId, orderId);
    assertWorkable(order);
    if (!nextStagesFor(order).includes(target)) {
        if (target === 'READY' && fulfilmentOf(order) === 'DELIVERY') fail(409, 'WRONG_STAGE_FOR_FULFILMENT', 'A delivery goes out for delivery, not ready for pickup.');
        if (target === 'OUT_FOR_DELIVERY' && fulfilmentOf(order) === 'PICKUP') fail(409, 'WRONG_STAGE_FOR_FULFILMENT', 'A pickup is ready for pickup, not out for delivery.');
        fail(409, 'STAGE_NOT_FORWARD', 'An order only moves forward.');
    }
    // Claimed against the step read above, so two staff moving the same order
    // at once cannot move it backwards.
    const now = new Date();
    const claimed = await prisma.businessOrder.updateMany({
        where: { id: order.id, businessProfileId, shopStage: order.shopStage, status: order.status },
        data: { shopStage: target, shopStageAt: now },
    });
    if (claimed.count === 0) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
    const updated = { ...order, shopStage: target, shopStageAt: now };
    notify(updated, EVENTS.SHOP_ORDER_UPDATED);
    return staffView(updated);
}

/**
 * Hand the order over. `code` is the six digits or the scanned QR; for a
 * pay-at-the-store order `collected` must be true (staff took the money).
 */
async function handOver(prisma, { businessProfileId, orderId, code, collected, actorId }) {
    const input = readPickupInput(code);
    if (!input) fail(400, 'PICKUP_CODE_REQUIRED', 'Enter the customer’s six-digit code or scan their QR.');
    const id = orderId || input.orderId;
    if (input.orderId && orderId && input.orderId !== orderId) fail(409, 'PICKUP_CODE_WRONG_ORDER', 'That code is for a different order.');
    const order = await loadOwnOrder(prisma, businessProfileId, id);
    assertWorkable(order);
    if (!codeMatches(order.id, input.code)) fail(409, 'PICKUP_CODE_MISMATCH', 'That code does not match this order.');

    const now = new Date();
    if (order.status === 'PAID') {
        const { markDelivered } = require('./businessOrderService');
        await markDelivered(prisma, { orderId: order.id, businessProfileId, deliveryNotes: order.deliveryNotes });
        await prisma.businessOrder.updateMany({
            where: { id: order.id, businessProfileId },
            data: { shopStage: 'HANDED_OVER', shopStageAt: now, handedOverById: actorId ?? null },
        });
    } else {
        if (collected !== true) fail(409, 'PAYMENT_NOT_COLLECTED', 'This order is paid at the store. Take the payment, then confirm.');
        const claimed = await prisma.businessOrder.updateMany({
            where: { id: order.id, businessProfileId, status: 'AWAITING_PAYMENT', escrowId: null },
            data: {
                status: 'COMPLETED',
                completedAt: now,
                deliveredAt: now,
                shopStage: 'HANDED_OVER',
                shopStageAt: now,
                handedOverById: actorId ?? null,
            },
        });
        if (claimed.count === 0) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
    }
    const fresh = await loadOwnOrder(prisma, businessProfileId, order.id);
    notify(fresh, EVENTS.SHOP_ORDER_UPDATED);
    return staffView(fresh);
}

// ── Customer ─────────────────────────────────────────────────────────────────

async function customerOrder(prisma, { userId, orderId }) {
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const order = await prisma.businessOrder.findFirst({
        where: { id: orderId, customerId: userId, ...excludingTillOrders() },
        select: { ...ORDER_SELECT, businessProfile: { select: { id: true, businessName: true } } },
    });
    if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    return { ...customerView(order), store: { id: order.businessProfile.id, name: order.businessProfile.businessName } };
}

async function customerOrders(prisma, { userId, limit = 20 }) {
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const rows = await prisma.businessOrder.findMany({
        where: { customerId: userId, fulfilment: { not: null }, ...excludingTillOrders() },
        orderBy: { createdAt: 'desc' },
        take,
        select: { ...ORDER_SELECT, businessProfile: { select: { id: true, businessName: true } } },
    });
    return rows.map((o) => ({ ...customerView(o), store: { id: o.businessProfile.id, name: o.businessProfile.businessName } }));
}

function sendError(res, err) {
    if (err instanceof ShopFulfilmentError) {
        return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    if (err && /must be in PAID status|not paid/i.test(err.message || '')) {
        return res.status(409).json({ success: false, code: 'ORDER_NOT_PAID', message: 'This order is not paid yet.' });
    }
    logger.error({ err }, '[shopFulfilment] request failed');
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
}

module.exports = {
    FULFILMENTS,
    STAGES,
    MAX_ADDRESSES,
    ShopFulfilmentError,
    pickupCodeFor,
    pickupQrFor,
    readPickupInput,
    stepsFor,
    nextStagesFor,
    paymentOf,
    storeFulfilmentOptions,
    readStoreOptions,
    writeStoreOptions,
    fulfilmentForCheckout,
    listAddresses,
    createAddress,
    updateAddress,
    deleteAddress,
    listStaffOrders,
    moveStage,
    handOver,
    customerOrder,
    customerOrders,
    sendError,
};
