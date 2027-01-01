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
//     app shows). The code is never stored: it is an HMAC of the order id and
//     its code version under a server secret, so a staff read can never leak
//     it and a database copy cannot produce it. Only the customer's own read
//     returns it. Five wrong codes lock the order's handover (each failure is
//     logged); the customer asking for a new code (version + 1) unlocks it.
//   • Only shop orders are worked on here: an order with a fulfilment, made
//     by the storefront checkout, never a till sale. A PAID order's handover
//     goes through businessOrderService.markDelivered (the escrow's store
//     side) and sets the handover step in that same write. An unpaid order
//     is pay-at-the-store only when checkout stored paymentMode DIRECT on it;
//     a cedi ESCROW order waiting for its escrow is never treated as one.
//     At a pay-at-the-store handover staff confirm the money was collected,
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
const liveChannels = require('../src/sockets/liveChannels');
const { emitBusinessOrder, EVENTS } = liveChannels;
const logger = require('../src/config/logger');
const { isTesting, testingTag } = require('./testingBusiness');
const { PROBLEM_SELECT, problemView } = require('./shopOrderProblemView');
const work = require('./shopOrderWork');

const FULFILMENTS = Object.freeze(['PICKUP', 'DELIVERY']);
const STAGES = Object.freeze(['ACCEPTED', 'PACKED', 'READY', 'OUT_FOR_DELIVERY', 'HANDED_OVER']);
const STAGE_RANK = Object.freeze({ ACCEPTED: 1, PACKED: 2, READY: 3, OUT_FOR_DELIVERY: 3, HANDED_OVER: 4 });
const MAX_ADDRESSES = 10;
const MAX_PICKUP_ATTEMPTS = 5;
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

/**
 * The order's six-digit pickup code. Derived, never stored. A new version
 * (the customer asked for a new code) gives a different code.
 */
function pickupCodeFor(orderId, version = 0) {
    const material = version ? `pickup:${orderId}:${version}` : `pickup:${orderId}`;
    const digest = crypto.createHmac('sha256', codeSecret()).update(material).digest();
    return String(digest.readUInt32BE(0) % 1000000).padStart(6, '0');
}

/** What the customer's QR carries: the order and its code. */
function pickupQrFor(orderId, version = 0) {
    return `${QR_PREFIX}${orderId}:${pickupCodeFor(orderId, version)}`;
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

function codeMatches(order, code) {
    const expected = Buffer.from(pickupCodeFor(order.id, order.pickupCodeVersion || 0));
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
    const taken = new Map(work.standingSteps(order).map((step) => [step.step, step]));
    const placed = { stage: 'PLACED', done: true, at: order.createdAt };
    const list = ['ACCEPTED', 'PACKED', third, 'HANDED_OVER'].map((stage) => ({
        stage,
        done: reached >= STAGE_RANK[stage],
        at: reached >= STAGE_RANK[stage] ? taken.get(stage)?.at ?? (order.shopStage === stage ? order.shopStageAt : null) : null,
    }));
    return [placed, ...list];
}

/** The step before the present one: from the history, else the one just before it in order. Null: only placed. */
function stageBefore(order) {
    const standing = work.standingSteps(order).map((step) => step.step);
    if (standing.length) return standing.filter((step) => STAGE_RANK[step] < STAGE_RANK[order.shopStage]).pop() ?? null;
    return { PACKED: 'ACCEPTED', READY: 'PACKED', OUT_FOR_DELIVERY: 'PACKED' }[order.shopStage] ?? null;
}

/** The steps staff may move this order to next (never HANDED_OVER). */
function nextStagesFor(order) {
    if (order.awaitingShop) return ['ACCEPTED'];
    const third = fulfilmentOf(order) === 'DELIVERY' ? 'OUT_FOR_DELIVERY' : 'READY';
    const reached = order.shopStage ? STAGE_RANK[order.shopStage] || 0 : 0;
    return ['ACCEPTED', 'PACKED', third].filter((stage) => STAGE_RANK[stage] > reached);
}

/**
 * Paid at the store: checkout said DIRECT and nothing is held. Read from the
 * stored paymentMode, never from a missing escrowId: a cedi ESCROW order has
 * no escrow for a moment after it is written.
 */
const paysAtStore = (order) =>
    order.status === 'AWAITING_PAYMENT' && order.paymentMode === 'DIRECT' && !order.escrowId;

/** Who pays where: 'PAID' (held by Azaman), 'AT_STORE' or 'WAITING'. */
function paymentOf(order) {
    if (order.status === 'PAID') return 'PAID';
    if (paysAtStore(order)) return 'AT_STORE';
    return 'WAITING';
}

const workable = (order) =>
    !order.isSuspendedStore &&
    order.shopStage !== 'HANDED_OVER' &&
    (order.status === 'PAID' || paysAtStore(order));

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
    discountAmount: true,
    customerId: true,
    businessProfileId: true,
    fulfilment: true,
    paymentMode: true,
    pickupCodeVersion: true,
    pickupLockedAt: true,
    awaitingShop: true,
    shopAcceptedAt: true,
    shopStage: true,
    shopStageAt: true,
    shopCourier: true,
    deliveryFees: { orderBy: { version: 'desc' }, take: 1 },
    deliveryAddress: true,
    deliveryNotes: true,
    customerNotes: true,
    createdAt: true,
    cancelledAt: true,
    cancelReason: true,
    cancelNote: true,
    items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: work.LINE_SELECT },
    steps: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: work.STEP_SELECT },
    location: { select: work.BRANCH_SELECT },
    customer: { select: { id: true, displayName: true } },
    problems: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: PROBLEM_SELECT },
    businessProfile: { select: { isTesting: true } },
});

// Null means no plan at checkout. A configured shop starts unassigned.
// Never present that marker as a real rider or expose it to customers.
const selectedCourier = order => order.shopCourier?.kind === 'UNASSIGNED' ? null : order.shopCourier ?? null;
const needsDispatch = order => order.fulfilment === 'DELIVERY' && order.shopCourier != null &&
    order.shopStage !== 'HANDED_OVER' && (order.shopStage !== 'OUT_FOR_DELIVERY' || !selectedCourier(order));

function requireDispatch(order) {
    if (needsDispatch(order)) fail(409, 'DISPATCH_REQUIRED', 'Mark the order out for delivery before handover.');
}

function staffView(order) {
    // A return or dispute does not reopen permission to contact the driver
    // or customer at the original drop-off. Keep the order and receipt intact.
    const delivery = fulfilmentOf(order) === 'DELIVERY';
    const showDestination = delivery && workable(order);
    return {
        id: order.id,
        orderRef: order.orderRef,
        title: order.title,
        status: order.status,
        awaitingShop: order.awaitingShop === true,
        payment: paymentOf(order),
        // NOT_PAID, PROOF_TO_CHECK or CONFIRMED (services/shopOrderWork).
        paymentState: work.paymentState(order),
        // A testing business is never paid, so nothing has to be confirmed.
        externalReceiptRequired: order.currency === 'GHS' && paysAtStore(order) && !isTesting(order.businessProfile),
        fulfilment: fulfilmentOf(order),
        stage: order.shopStage || null,
        stageAt: order.shopStageAt || null,
        courier: selectedCourier(order),
        // Clients use canHandOver to enable assignment and cancellation too.
        dispatchRequired: needsDispatch(order),
        ...(order.deliveryFees?.length ? { deliveryFee: feeView(order) } : {}),
        steps: stepsFor(order),
        nextStages: workable(order) ? nextStagesFor(order) : [],
        // The step a wrong tap goes back to; canStepBack until it is handed over.
        canStepBack: workable(order) && Boolean(order.shopStage) && !(order.shopAcceptedAt && order.shopStage === 'ACCEPTED'),
        stageBefore: order.shopStage ? stageBefore(order) : null,
        history: work.historyOf(order),
        cancelled: work.cancelledOf(order),
        branch: work.branchOf(order),
        // The shop has several branches and nobody said which.
        branchNeeded: workable(order) && !order.location && order.branchCount > 1,
        canHandOver: workable(order) && !order.awaitingShop,
        // Five wrong codes: the customer must ask for a new code first.
        pickupLocked: Boolean(order.pickupLockedAt),
        deliveryAddress: showDestination ? order.deliveryAddress || null : null,
        deliveryNotes: showDestination ? order.deliveryNotes || null : null,
        customerNotes: delivery && !showDestination ? null : order.customerNotes || null,
        customer: order.customer ? { id: order.customer.id, displayName: order.customer.displayName || null } : null,
        items: (order.items || []).map(work.lineOf),
        ...moneyOf(order),
        // What offers or a code took off; `amount` is already without it.
        discountGhs: order.currency === 'GHS' && order.discountAmount != null ? cediText(order.discountAmount) : null,
        createdAt: order.createdAt,
        // What the customer said is wrong, newest first (services/shopOrderProblemService).
        problems: (order.problems || []).map((problem) => problemView(problem, order.items)),
        // Never the pickup code: staff ask the customer for it.
    };
}

// A cedi amount as the exact 2dp text, or null when the line has none. Only a
// cedi order carries line prices: a USDC-kept order shows none here (never a
// conversion, never a USDC figure), so its lines read as unknown.
const cediText = (value) => (value == null ? null : new Prisma.Decimal(String(value)).toFixed(2));

/**
 * What the customer's own order read says about the store besides its name: the
 * store's colour, so a receipt the customer shares can wear it. It is the
 * colour the store set for its card (adAccentColor); null when the store never
 * chose one, and no colour is substituted. Nothing else of the profile goes out.
 */
function storeOf(profile) {
    return { id: profile.id, name: profile.businessName, accentColor: profile.adAccentColor || null, ...testingTag(profile) };
}

const STORE_SELECT = Object.freeze({ id: true, businessName: true, isTesting: true, adAccentColor: true });

function customerView(order) {
    const view = staffView(order);
    // The customer can still review their own original delivery instructions.
    view.deliveryAddress = order.deliveryAddress || null;
    view.deliveryNotes = order.deliveryNotes || null;
    view.customerNotes = order.customerNotes || null;
    delete view.courier;
    delete view.dispatchRequired;
    delete view.customer;
    delete view.nextStages;
    for (const field of ['canHandOver', 'canStepBack', 'stageBefore', 'history', 'branchNeeded']) delete view[field];
    // The customer's own lines carry their cedi prices (the app's receipt shows
    // them). Staff and portal reads of the same order are unchanged.
    const cedis = order.currency === 'GHS';
    view.items = (order.items || []).map((i) => ({
        ...work.lineOf(i),
        unitPriceGhs: cedis ? cediText(i.unitPriceGhs) : null,
        lineTotalGhs: cedis ? cediText(i.lineTotalGhs) : null,
    }));
    const handedOver = order.shopStage === 'HANDED_OVER';
    const open = !order.awaitingShop && !handedOver && ['PAID', 'AWAITING_PAYMENT'].includes(order.status);
    const version = order.pickupCodeVersion || 0;
    return {
        ...view,
        // Only while there is something to collect.
        pickupCode: open ? pickupCodeFor(order.id, version) : null,
        pickupQr: open ? pickupQrFor(order.id, version) : null,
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

const ADDRESS_LINE_MAX = 200;
const isBlank = (value) => value == null || String(value).trim() === '';

/**
 * How a food order that does not say so is to be received. The app's basket for
 * a restaurant sends no choice: a delivery has its address in the delivery note
 * and "Delivery" on the dishes, a pickup has neither.
 */
function foodFulfilment({ addressId, deliveryNotes, items }) {
    const saysDelivery = (Array.isArray(items) ? items : []).some((i) => String(i?.notes ?? '').trim().toLowerCase() === 'delivery');
    return saysDelivery || !isBlank(addressId) || !isBlank(deliveryNotes) ? 'DELIVERY' : 'PICKUP';
}

/**
 * Checkout's fulfilment fields -> the order's columns. A shop's order that does
 * not say how is a pickup; a food order is worked out (foodFulfilment), so one
 * with an address is never kept as a pickup. DELIVERY needs one of the
 * customer's own saved addresses, or, for such a food order, the address they
 * typed; a store that has turned delivery off refuses it.
 */
async function fulfilmentForCheckout(prisma, { userId, business, fulfilment, addressId, deliveryNotes = null, items = null }) {
    const unsaid = isBlank(fulfilment);
    const food = business?.category === 'FOOD_BEVERAGE';
    const wanted = unsaid ? (food ? foodFulfilment({ addressId, deliveryNotes, items }) : 'PICKUP') : String(fulfilment).trim().toUpperCase();
    if (!FULFILMENTS.includes(wanted)) fail(400, 'INVALID_FULFILMENT', 'Choose pickup or delivery.');
    requireFulfilment(business, wanted);
    if (wanted === 'PICKUP') {
        return { fulfilment: 'PICKUP', deliveryAddress: undefined };
    }
    if (unsaid && isBlank(addressId) && !isBlank(deliveryNotes)) {
        // The typed text is the address. When it is too long for the address
        // line, the whole of it stays the delivery note as well.
        const typed = String(deliveryNotes).trim().slice(0, 500);
        return {
            fulfilment: 'DELIVERY',
            deliveryAddress: addressSnapshot({ id: null, line1: typed.slice(0, ADDRESS_LINE_MAX) }),
            deliveryNotes: typed.length > ADDRESS_LINE_MAX ? typed : null,
        };
    }
    if (isBlank(addressId)) fail(400, 'ADDRESS_REQUIRED', 'Choose where to deliver.');
    const address = await prisma.customerAddress.findFirst({ where: { id: String(addressId), userId } });
    if (!address) fail(404, 'ADDRESS_NOT_FOUND', 'Address not found.');
    return { fulfilment: 'DELIVERY', deliveryAddress: addressSnapshot(address) };
}

/** A restaurant can turn both off. Pausing QR orders later must not reopen either one. */
function storeFulfilmentOptions(business) {
    const meta = business && business.businessMeta && typeof business.businessMeta === 'object' ? business.businessMeta : {};
    const own = meta.shopFulfilment && typeof meta.shopFulfilment === 'object' ? meta.shopFulfilment : {};
    const pickup = own.pickup !== false;
    const delivery = own.delivery !== false;
    // Keep the existing pickup fallback for a malformed Shop setting.
    if (!pickup && !delivery && business?.category !== 'FOOD_BEVERAGE') return { pickup: true, delivery: false };
    return { pickup, delivery };
}

function requireFulfilment(business, wanted) {
    const options = storeFulfilmentOptions(business);
    if (wanted === 'PICKUP' && !options.pickup) fail(409, 'PICKUP_UNAVAILABLE', 'This store does not offer pickup.');
    if (wanted === 'DELIVERY' && !options.delivery) fail(409, 'DELIVERY_UNAVAILABLE', 'This store does not deliver.');
}

// Checkout can wait on a dish or stock hold after reading the settings. Take
// the same profile lock as the settings writer, shared until this order commits.
async function confirmFoodFulfilment(tx, business, wanted) {
    if (business.category !== 'FOOD_BEVERAGE') return;
    const [current] = await tx.$queryRaw`
        SELECT "category"::text, "businessMeta", "isSuspended", "isPausedByOwner"
        FROM "BusinessProfile" WHERE "id" = ${business.id} FOR SHARE`;
    if (!current || current.category !== business.category || current.isSuspended || current.isPausedByOwner) {
        fail(409, 'STORE_UNAVAILABLE', 'This restaurant is no longer taking this order.');
    }
    requireFulfilment(current, wanted);
}

// Snapshot the routing requirement under the settings lock for new Shop
// deliveries only. Later settings changes must not block legacy handovers.
async function checkoutRouting(tx, business, wanted) {
    if (wanted !== 'DELIVERY' || business.category !== 'RETAIL') {
        await confirmFoodFulfilment(tx, business, wanted);
        return {};
    }
    const [shop] = await tx.$queryRaw`
        SELECT "category"::text, "businessMeta", "isSuspended", "isPausedByOwner"
        FROM "BusinessProfile" WHERE "id" = ${business.id} FOR SHARE`;
    if (!shop || shop.category !== business.category || shop.isSuspended || shop.isPausedByOwner) {
        fail(409, 'STORE_UNAVAILABLE', 'This store is no longer taking this order.');
    }
    requireFulfilment(shop, wanted);
    return staffOptions(shop).deliveryPlan ? { shopCourier: { kind: 'UNASSIGNED' } } : {};
}

// Only store names of delivery services. Never put credentials, addresses or
// personal rider details in businessMeta. Staff arrange collection manually.
function deliveryPlan(plan) {
    if (!plan || typeof plan.inHouse !== 'boolean' || !Array.isArray(plan.couriers) ||
        plan.couriers.length > 2 || plan.couriers.some(name =>
            typeof name !== 'string' || !name.trim() || name.length > 60 || /[\x00-\x1f]/.test(name))) {
        fail(400, 'INVALID_DELIVERY_PLAN', 'Choose store riders or up to two delivery services.');
    }
    const couriers = plan.couriers.map(name => name.trim());
    if ((!plan.inHouse && !couriers.length) ||
        new Set(couriers.map(name => name.toLowerCase())).size !== couriers.length) {
        fail(400, 'INVALID_DELIVERY_PLAN', 'Choose at least one delivery option and avoid duplicate services.');
    }
    return { inHouse: plan.inHouse, couriers };
}

function staffOptions(business) {
    const options = storeFulfilmentOptions(business);
    const plan = business?.businessMeta?.shopFulfilment?.deliveryPlan;
    if (plan) {
        try { options.deliveryPlan = deliveryPlan(plan); }
        catch (error) { if (error.code !== 'INVALID_DELIVERY_PLAN') throw error; }
    }
    return options;
}

/** The store's own pickup/delivery switches, for the public and staff reads. */
async function readStoreOptions(prisma, businessProfileId, staff = false) {
    const business = await prisma.businessProfile.findUnique({
        where: { id: String(businessProfileId) },
        select: { id: true, category: true, isSuspended: true, businessMeta: true },
    });
    if (!business || business.isSuspended) fail(404, 'STORE_NOT_FOUND', 'Store not found.');
    return staff ? staffOptions(business) : storeFulfilmentOptions(business);
}

/** Only a restaurant taking table QR orders can turn off the last off-site option. */
async function writeStoreOptions(prisma, businessProfileId, body) {
    const want = {};
    if (body && Object.hasOwn(body, 'deliveryPlan')) want.deliveryPlan = deliveryPlan(body.deliveryPlan);
    for (const key of ['pickup', 'delivery']) {
        if (body && Object.prototype.hasOwnProperty.call(body, key)) {
            if (typeof body[key] !== 'boolean') fail(400, 'INVALID_OPTION', `${key} must be true or false.`);
            want[key] = body[key];
        }
    }
    return prisma.$transaction(async (tx) => {
        // businessMeta holds other settings too: lock, re-read, merge.
        const [row] = await tx.$queryRaw`
            SELECT "category"::text, "selfServiceDineIn", "businessMeta"
            FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
        if (!row) fail(404, 'STORE_NOT_FOUND', 'Store not found.');
        const meta = row.businessMeta && typeof row.businessMeta === 'object' ? row.businessMeta : {};
        const current = staffOptions(row);
        const next = { ...current, ...want };
        if (!next.pickup && !next.delivery && (current.pickup || current.delivery)) {
            if (row.category !== 'FOOD_BEVERAGE') fail(409, 'FULFILMENT_NEEDS_ONE', 'Keep pickup or delivery on.');
            if (row.selfServiceDineIn !== true) fail(409, 'DINE_IN_REQUIRED', 'Turn on table QR ordering before turning off both pickup and delivery.');
        }
        await tx.businessProfile.update({
            where: { id: businessProfileId },
            data: { businessMeta: { ...meta, shopFulfilment: { ...next, updatedAt: new Date().toISOString() } } },
        });
        return next;
    });
}

// ── Staff: list, step, hand over ─────────────────────────────────────────────

// Shop orders only: made by the storefront checkout with a fulfilment, never
// a till sale.
const shopOrders = () => ({ fulfilment: { not: null }, ...excludingTillOrders() });

const OPEN_WHERE = Object.freeze({
    OR: [
        { status: 'PAID' },
        { status: 'AWAITING_PAYMENT', paymentMode: 'DIRECT', escrowId: null },
    ],
});

/** `branchId`: that branch's orders, and those nobody gave a branch yet. */
async function listStaffOrders(prisma, { businessProfileId, view = 'open', limit = 50, branchId = null }) {
    const take = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
    const where = view === 'done'
        ? { businessProfileId, shopStage: 'HANDED_OVER', ...shopOrders() }
        : {
            businessProfileId,
            ...shopOrders(),
            AND: [OPEN_WHERE, { OR: [{ shopStage: null }, { shopStage: { not: 'HANDED_OVER' } }] }],
        };
    if (typeof branchId === 'string' && branchId) (where.AND ??= []).push({ OR: [{ locationId: branchId }, { locationId: null }] });
    const rows = await prisma.businessOrder.findMany({
        where,
        orderBy: view === 'done' ? { shopStageAt: 'desc' } : { createdAt: 'asc' },
        take,
        select: ORDER_SELECT,
    });
    return (await work.withWork(prisma, rows)).map(staffView);
}

async function loadOwnOrder(prisma, businessProfileId, orderId) {
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const order = await prisma.businessOrder.findFirst({
        where: { id: orderId, businessProfileId, ...shopOrders() },
        select: { ...ORDER_SELECT, businessProfile: { select: { isSuspended: true, isTesting: true, businessName: true } } },
    });
    if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    order.isSuspendedStore = Boolean(order.businessProfile?.isSuspended);
    order.isTestingStore = isTesting(order.businessProfile);
    await work.withWork(prisma, [order]);
    return order;
}

/** One order as staff see it, whatever became of it. */
function courierOptions(options) {
    const plan = options.deliveryPlan;
    if (!options.delivery || !plan) return [];
    return [
        ...(plan.inHouse ? [{ kind: 'IN_HOUSE' }] : []),
        ...plan.couriers.map(name => ({ kind: 'COURIER', name })),
    ];
}

async function staffOrder(prisma, { businessProfileId, orderId }) {
    const order = await loadOwnOrder(prisma, businessProfileId, orderId);
    const view = staffView(order);
    if (order.fulfilment === 'DELIVERY' && order.shopStage !== 'OUT_FOR_DELIVERY' && workable(order) && !order.awaitingShop) {
        view.courierOptions = courierOptions(await readStoreOptions(prisma, businessProfileId, true));
    }
    view.canOfferDeliveryFee = feeEligible(order) && view.courierOptions?.some(c => sameCourier(c, order.shopCourier)) === true;
    return view;
}

const sameCourier = (choice, input) => choice === input || Boolean(choice && input &&
    choice.kind === input.kind && choice.name === input.name &&
    Object.keys(choice).length === Object.keys(input).length);

async function configuredCourier(tx, businessProfileId, courier, dispatch = false) {
    const [shop] = await tx.$queryRaw`SELECT "businessMeta", "isSuspended" FROM "BusinessProfile"
        WHERE "id" = ${businessProfileId} FOR SHARE`;
    if (!shop || shop.isSuspended) fail(409, 'STORE_SUSPENDED', 'This store is unavailable.');
    const options = courierOptions(staffOptions(shop));
    if (dispatch && courier == null) {
        if (options.length) fail(409, 'COURIER_REQUIRED', 'Choose a delivery service before sending this order.');
        return null;
    }
    const selected = options.find(option => sameCourier(option, courier));
    if (!selected) fail(409, 'COURIER_UNAVAILABLE', 'Refresh and choose an available delivery service.');
    return selected;
}

// An omitted version is a legacy client. Explicit null means staff reviewed an
// order without a quote. Always compare against the latest row under the order
// lock, including replaced quotes, whose versions remain visible to staff.
function checkFeeVersion(expected, latest) {
    if (expected === undefined) return;
    if (expected !== null && (!Number.isInteger(expected) || expected <= 0 || expected > 2147483647)) {
        fail(400, 'INVALID_DELIVERY_FEE', 'Check the delivery fee version.');
    }
    if (expected !== (latest?.version ?? null)) {
        fail(409, 'FEE_CHANGED', 'The delivery offer changed. Open the order again.');
    }
}

// A manual routing choice, never a dispatch or a change of fulfilment stage.
async function chooseCourier(prisma, { businessProfileId, orderId, courier, previous, expectedDeliveryFeeVersion }) {
    if (!businessProfileId || !orderId || typeof orderId !== 'string' || orderId.length > 64) {
        fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    await prisma.$transaction(async tx => {
        // Keep settings changes and two members choosing a rider in a consistent order.
        const selected = await configuredCourier(tx, businessProfileId, courier);
        await tx.$queryRaw`SELECT "id" FROM "BusinessOrder"
            WHERE "id" = ${orderId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
        const order = await tx.businessOrder.findFirst({
            where: { id: orderId, businessProfileId, ...shopOrders() },
            select: { status: true, shopCourier: true, shopStage: true, paymentMode: true,
                fulfilment: true, awaitingShop: true, escrowId: true,
                deliveryFees: { ...ORDER_SELECT.deliveryFees, select: { version: true } } },
        });
        if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
        assertWorkable(order);
        if (order.fulfilment !== 'DELIVERY' || order.awaitingShop) {
            fail(409, 'DELIVERY_REQUIRED', 'Choose a rider for an accepted delivery order.');
        }
        if (sameCourier(order.shopCourier, selected)) return;
        if (order.shopStage === 'OUT_FOR_DELIVERY') {
            fail(409, 'ALREADY_SENT', 'Take back the delivery step before changing the rider.');
        }
        if (!sameCourier(selectedCourier(order), previous)) fail(409, 'ORDER_CHANGED', 'Delivery changed. Refresh and try again.');
        checkFeeVersion(expectedDeliveryFeeVersion, order.deliveryFees[0]);
        await tx.deliveryFeeOffer.updateMany({
            where: { orderId, replacedAt: null }, data: { replacedAt: new Date() },
        });
        await tx.businessOrder.update({ where: { id: orderId }, data: { shopCourier: selected } });
    });
    return staffOrder(prisma, { businessProfileId, orderId });
}

// A shop can quote a separate amount payable to its rider on delivery.
// Only a reviewed version for the selected courier can travel with the goods.
const feeEligible = order => order.currency === 'GHS' && paysAtStore(order) &&
    order.fulfilment === 'DELIVERY' && !order.awaitingShop && order.customerId != null &&
    !['OUT_FOR_DELIVERY', 'HANDED_OVER'].includes(order.shopStage) && Boolean(selectedCourier(order));

function feeView(order) {
    const fee = order.deliveryFees[0];
    const stale = fee.replacedAt || !sameCourier(order.shopCourier, fee.courier);
    const status = stale ? 'REPLACED' : fee.decision || (fee.expiresAt <= new Date() ? 'EXPIRED' : 'PENDING');
    return { version: fee.version, courier: fee.courier, amountGhs: fee.amountGhs.toFixed(2), expiresAt: fee.expiresAt, status };
}

async function deliveryFee(db, { orderId, businessProfileId, userId, input = {}, deciding = false }) {
    const { version, amountGhs, courier, decision } = input || {};
    if (!Number.isSafeInteger(version) || version < 0 || version >= 2147483647 ||
        typeof amountGhs !== 'string' || !/^(0|[1-9]\d{0,5})\.\d\d$/.test(amountGhs) ||
        !courier || typeof courier !== 'object' || !Number.isInteger(userId) || userId < 1 ||
        (deciding && !['ACCEPTED', 'DECLINED'].includes(decision))) {
        fail(400, 'INVALID_DELIVERY_FEE', 'Check the delivery service, fee and version.');
    }
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64 || (!deciding && !businessProfileId)) {
        fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    const scope = { id: orderId, ...(deciding ? { customerId: userId } : { businessProfileId }), ...shopOrders() };
    const changed = () => fail(409, 'FEE_CHANGED', 'The delivery offer changed. Open the order again.');
    return db.$transaction(async tx => {
        const own = await tx.businessOrder.findFirst({ where: scope, select: { businessProfileId: true } });
        if (!own) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
        const shopId = own.businessProfileId;
        // Same lock order as courier selection. A buyer can still decline a discontinued service.
        if (!deciding || decision === 'ACCEPTED') await configuredCourier(tx, shopId, courier);
        await tx.$queryRaw`SELECT id FROM "BusinessOrder" WHERE id=${orderId} AND "businessProfileId"=${shopId} FOR UPDATE`;
        const order = await tx.businessOrder.findFirst({ where: { ...scope, businessProfileId: shopId },
            select: { id: true, orderRef: true, customerId: true, businessProfileId: true, paymentMode: true,
                shopCourier: true, awaitingShop: true, shopStage: true, status: true, fulfilment: true, currency: true,
                escrowId: true, deliveryFees: ORDER_SELECT.deliveryFees } });
        if (!order || !feeEligible(order) || !sameCourier(order.shopCourier, courier)) changed();
        if (!deciding && order.customerId === userId) fail(403, 'OWN_ORDER', 'Another manager must quote this delivery.');
        const latest = order.deliveryFees[0];
        const fee = latest && feeView(order);
        const now = new Date();
        const response = (offer, repeated = false) => ({ fee: offer, repeated, order: {
            id: order.id, orderRef: order.orderRef, customerId: order.customerId, businessProfileId: shopId,
        } });
        if (deciding) {
            if (!fee || fee.version !== version || fee.amountGhs !== amountGhs || fee.status === 'REPLACED') changed();
            if (fee.status === decision) return response(fee, true);
            if (fee.status !== 'PENDING') changed();
            const result = await tx.deliveryFeeOffer.updateMany({
                where: { orderId, version, decision: null, replacedAt: null, expiresAt: { gt: now } },
                data: { decision, decidedAt: now },
            });
            if (result.count !== 1) changed();
        } else {
            if (fee?.version === version + 1 && fee.amountGhs === amountGhs && fee.status === 'PENDING') return response(fee, true);
            if ((fee?.version ?? 0) !== version || fee?.status === 'ACCEPTED') changed();
            await tx.deliveryFeeOffer.updateMany({ where: { orderId, replacedAt: null }, data: { replacedAt: now } });
            await tx.deliveryFeeOffer.create({ data: { orderId, version: version + 1, courier, amountGhs,
                createdAt: now, expiresAt: new Date(+now + 24 * 3600000) } });
        }
        const next = deciding ? version : version + 1;
        await tx.auditLog.create({ data: { actorId: userId, targetType: 'ORDER', targetId: orderId,
            action: 'DELIVERY_FEE_' + (deciding ? decision : 'OFFERED'), metadata: { businessProfileId: shopId, version: next } } });
        const saved = await tx.deliveryFeeOffer.findUniqueOrThrow({ where: { orderId_version: { orderId, version: next } } });
        return response(feeView({ ...order, deliveryFees: [saved] }));
    }, { isolationLevel: 'ReadCommitted' });
}

async function requireDeliveryApproval(tx, order, { handover = false, expectedDeliveryFeeVersion } = {}) {
    const fee = await tx.deliveryFeeOffer.findFirst({ where: { orderId: order.id }, orderBy: { version: 'desc' } });
    checkFeeVersion(expectedDeliveryFeeVersion, fee);
    if (fee && (fee.replacedAt || fee.decision !== 'ACCEPTED' || !sameCourier(fee.courier, order.shopCourier) ||
        (handover && order.shopStage !== 'OUT_FOR_DELIVERY'))) {
        fail(409, 'DELIVERY_REVIEW', 'The customer must accept the delivery fee before dispatch and handover.');
    }
}

function assertWorkable(order) {
    if (order.isSuspendedStore) fail(409, 'STORE_SUSPENDED', 'This store is suspended.');
    if (order.shopStage === 'HANDED_OVER') fail(409, 'ALREADY_HANDED_OVER', 'This order was already handed over.');
    if (!['PAID', 'AWAITING_PAYMENT'].includes(order.status)) {
        fail(409, 'ORDER_CLOSED', 'This order is no longer open.');
    }
    if (order.status === 'AWAITING_PAYMENT' && !paysAtStore(order)) {
        fail(409, 'ORDER_NOT_PAID', 'This order is not paid yet.');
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
            pickupLocked: Boolean(order.pickupLockedAt),
        });
    } catch (err) {
        logger.warn({ err: err && err.message }, '[shopFulfilment] emit failed');
    }
}

function pickupLocked() {
    fail(423, 'PICKUP_LOCKED', 'Too many wrong codes. Ask the customer to get a new code in the app.');
}

/**
 * A wrong code: counted, logged, and the fifth locks the handover until the
 * customer gets a new code. Counted in one statement, so two staff typing at
 * once cannot both get a fifth try. Always throws.
 */
async function wrongCode(prisma, order, { businessProfileId, actorId }) {
    const rows = await prisma.$queryRaw`
        UPDATE "BusinessOrder"
        SET "pickupFailedAttempts" = "pickupFailedAttempts" + 1,
            "pickupLockedAt" = CASE WHEN "pickupFailedAttempts" + 1 >= ${MAX_PICKUP_ATTEMPTS} THEN NOW() ELSE NULL END
        WHERE "id" = ${order.id} AND "businessProfileId" = ${businessProfileId} AND "pickupLockedAt" IS NULL
            AND "pickupCodeVersion" = ${order.pickupCodeVersion} AND "status"::text = ${order.status}
        RETURNING "pickupFailedAttempts" AS attempts, "pickupLockedAt" AS "lockedAt"`;
    const row = rows && rows[0];
    if (!row) {
        const current = await prisma.businessOrder.findUnique({
            where: { id: order.id }, select: { pickupCodeVersion: true, pickupLockedAt: true },
        });
        if (current?.pickupCodeVersion !== order.pickupCodeVersion || !current.pickupLockedAt) {
            fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and ask for the current code.');
        }
    }
    const attempts = row ? Number(row.attempts) : MAX_PICKUP_ATTEMPTS;
    const locked = !row || Boolean(row.lockedAt);
    logger.warn({ orderId: order.id, businessProfileId, actorId: actorId ?? null, attempts, locked },
        '[shopFulfilment] wrong pickup code');
    if (locked) {
        if (row) notify({ ...order, pickupLockedAt: row.lockedAt }, EVENTS.SHOP_ORDER_UPDATED);
        pickupLocked();
    }
    const left = MAX_PICKUP_ATTEMPTS - attempts;
    fail(409, 'PICKUP_CODE_MISMATCH', `That code does not match this order. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
}

/**
 * The new-order buzz, to the store's staff (the business's orders room).
 * Sent once the order's money is final (after any promotion), so the amount
 * is what the customer pays. Merchants see cedis only: a USDC-kept order
 * carries no amount. Never throws.
 */
function announceNewOrder(order) {
    if (!order || !order.id || !order.businessProfileId) return;
    try {
        const payload = {
            orderId: order.id,
            orderRef: order.orderRef,
            itemCount: Array.isArray(order.items) ? order.items.length : 1,
            fulfilment: order.fulfilment || null,
            ...moneyOf(order),
        };
        const room = [liveChannels.ROOMS.businessOrders(order.businessProfileId)];
        liveChannels.emitToRooms(room, EVENTS.SHOP_ORDER_NEW, payload);
        // The older event name, for any client still listening for it.
        liveChannels.emitToRooms(room, 'storefront:order:new', payload);
    } catch (err) {
        logger.warn({ err: err && err.message }, '[shopFulfilment] new-order emit failed');
    }
}

/** `onMoved(order)` is for the caller to tell the customer; called only by the request that moved it. */
async function moveStage(prisma, { businessProfileId, orderId, stage, expectedCourier = null, expectedDeliveryFeeVersion, actorId = null, onMoved = null }) {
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
    if (target === 'OUT_FOR_DELIVERY' && !sameCourier(selectedCourier(order), expectedCourier)) {
        fail(409, 'ORDER_CHANGED', 'Delivery changed. Refresh and check the delivery service before sending.');
    }
    return staffView(await claimStage(prisma, order, { to: target, step: target, actorId, onMoved, expectedDeliveryFeeVersion }));
}

/**
 * Claimed against the step read before, so two staff moving the same order at once
 * cannot move it backwards; its line in the history is written with it.
 */
async function claimStage(prisma, order, { to, step, actorId, onMoved, expectedDeliveryFeeVersion }) {
    const now = new Date();
    const tickets = require('./businessOS/orderTicketService');
    const { made, moved } = await prisma.$transaction(async (tx) => {
        const dispatch = step === 'OUT_FOR_DELIVERY';
        if (dispatch && needsDispatch(order) && !selectedCourier(order)) {
            fail(409, 'COURIER_REQUIRED', 'Choose a delivery service before sending this order.');
        }
        const courier = dispatch
            ? await configuredCourier(tx, order.businessProfileId, selectedCourier(order), true) : null;
        const claimed = await tx.businessOrder.updateMany({
            where: {
                id: order.id, businessProfileId: order.businessProfileId, shopStage: order.shopStage, status: order.status,
                // A concurrent assignment must never be recorded as a different service.
                ...(dispatch ? { fulfilment: 'DELIVERY', shopCourier: { equals: courier ?? Prisma.DbNull } } : {}),
            },
            data: { shopStage: to, shopStageAt: to ? now : null },
        });
        if (claimed.count === 0) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
        if (dispatch) await requireDeliveryApproval(tx, order, { expectedDeliveryFeeVersion });
        if (order.awaitingShop && step !== 'TAKEN_BACK') {
            // The row lock above also serializes the older price-offer flow.
            const [offer] = await tx.$queryRaw`SELECT version FROM "ShopOrderQuote"
                WHERE "orderId"=${order.id} AND decision IS NULL AND "expiresAt">clock_timestamp() LIMIT 1`;
            if (offer) fail(409, 'PRICE_OFFERED', 'Wait for the customer to answer the price offer.');
            await require('./itemHold').acceptRequest(tx, order.id, order.businessProfileId);
        }
        await tx.shopOrderStep.create({ data: { orderId: order.id, step, ...(courier ? { courier } : {}), backTo: step === 'TAKEN_BACK' ? to : null, byId: actorId, createdAt: now } });
        if (step === 'TAKEN_BACK') {
            const back = await tickets.takeBack(tx, order.id, to);
            if (back.started) fail(409, 'KITCHEN_STARTED', 'The kitchen has started on this order. Cancel the order if it is not wanted.');
            return { moved: back.id };
        }
        // Accepting food sends it to the kitchen in the same step.
        if (step === 'ACCEPTED') return { made: await tickets.ticketForOrder(tx, { businessProfileId: order.businessProfileId, orderId: order.id, again: true }) };
        return { moved: await tickets.followOrder(tx, order.id, step) };
    });
    const kitchen = require('./businessOS/kitchenRoutingService');
    if (made?.created) await kitchen.announce(prisma, [], { created: [made.id] });
    if (moved) await kitchen.announce(prisma, [moved]);
    const updated = await loadOwnOrder(prisma, order.businessProfileId, order.id);
    notify(updated, EVENTS.SHOP_ORDER_UPDATED);
    if (onMoved) onMoved(updated);
    return updated;
}

/**
 * A wrong tap taken back, one step, until the order is handed over. `from`: the step
 * the person saw, so a second tap does not take back another one.
 */
async function stepBack(prisma, { businessProfileId, orderId, from, actorId = null, onMoved = null }) {
    const order = await loadOwnOrder(prisma, businessProfileId, orderId);
    assertWorkable(order);
    if (!order.shopStage) fail(409, 'NOTHING_TO_TAKE_BACK', 'Nothing was done on this order yet.');
    if (order.shopAcceptedAt && order.shopStage === 'ACCEPTED') {
        fail(409, 'PAYMENT_OPEN', 'The customer can already pay. Cancel the order instead.');
    }
    if (from !== order.shopStage) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
    return staffView(await claimStage(prisma, order, { to: stageBefore(order), step: 'TAKEN_BACK', actorId, onMoved }));
}

/** Somebody at the shop says which branch packs it. `onMoved` when it changed. */
async function setBranch(prisma, { businessProfileId, orderId, locationId, onMoved = null }) {
    const order = await loadOwnOrder(prisma, businessProfileId, orderId);
    assertWorkable(order);
    const branch = typeof locationId === 'string' && locationId
        ? await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId, isActive: true }, select: { id: true } }) : null;
    if (!branch) fail(404, 'BRANCH_NOT_FOUND', 'Choose one of your branches.');
    if (order.location?.id === branch.id) return staffView(order);
    const claimed = await prisma.businessOrder.updateMany({
        where: { id: order.id, businessProfileId, status: order.status, locationId: order.location?.id ?? null, OR: [{ shopStage: null }, { shopStage: { not: 'HANDED_OVER' } }] },
        data: { locationId: branch.id },
    });
    if (claimed.count === 0) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
    const updated = await loadOwnOrder(prisma, businessProfileId, order.id);
    notify(updated, EVENTS.SHOP_ORDER_UPDATED);
    if (onMoved) onMoved(updated);
    return staffView(updated);
}

/**
 * The kitchen finished this order's food: a pickup is ready, a delivery is
 * packed and waits for its rider. Only ever forward, and only an order that is
 * still being worked on; anything else is left as it is.
 */
async function kitchenReady(prisma, orderId) {
    const order = await prisma.businessOrder.findFirst({
        where: { id: orderId, ...shopOrders() },
        select: { ...ORDER_SELECT, businessProfile: { select: { isSuspended: true, isTesting: true, businessName: true } } },
    });
    if (!order || !workable(order)) return false;
    const target = fulfilmentOf(order) === 'DELIVERY' ? 'PACKED' : 'READY';
    if (!nextStagesFor(order).includes(target)) return false;
    const now = new Date();
    const moved = await prisma.$transaction(async (tx) => {
        const claimed = await tx.businessOrder.updateMany({
            where: { id: order.id, shopStage: order.shopStage, status: order.status },
            data: { shopStage: target, shopStageAt: now },
        });
        if (claimed.count) await tx.shopOrderStep.create({ data: { orderId: order.id, step: target, byId: null, createdAt: now } });
        return claimed.count > 0;
    });
    if (!moved) return false;
    const updated = { ...order, shopStage: target, shopStageAt: now };
    notify(updated, EVENTS.SHOP_ORDER_UPDATED);
    // The customer hears that it is ready, also when nobody at the counter tapped it.
    const app = require('./tellBusiness').theApp();
    if (app) setImmediate(() => require('./shopOrderNotices').stageReached(app, updated, order.businessProfile?.businessName));
    return true;
}

/** Did the shop confirm this exact amount of this customer (services/outsidePayments)? */
async function confirmedOutside(prisma, order) {
    const payment = await prisma.outsidePayment?.findUnique({
        where: { kind_billId: { kind: 'ORDER', billId: order.id } }, select: { status: true, payer: true, amount: true, test: true },
    });
    return Boolean(payment && payment.status === 'CONFIRMED' && !payment.test && payment.payer === order.customerId
        && new Prisma.Decimal(payment.amount).toFixed(2) === moneyOf(order).amount);
}

/**
 * Hand the order over. `code` is the six digits or the scanned QR; for a
 * pay-at-the-store order `collected` must be true (staff took the money).
 */
async function handOver(prisma, { businessProfileId, orderId, code, collected, actorId, requireExternalReceipt = false }) {
    const input = readPickupInput(code);
    if (!input) fail(400, 'PICKUP_CODE_REQUIRED', 'Enter the customer’s six-digit code or scan their QR.');
    const id = orderId || input.orderId;
    if (input.orderId && orderId && input.orderId !== orderId) fail(409, 'PICKUP_CODE_WRONG_ORDER', 'That code is for a different order.');
    const order = await loadOwnOrder(prisma, businessProfileId, id);
    assertWorkable(order);
    if (order.awaitingShop) fail(409, 'WAITING_FOR_SHOP', 'Accept this order before handover.');
    if (order.pickupLockedAt) pickupLocked();
    if (!codeMatches(order, input.code)) await wrongCode(prisma, order, { businessProfileId, actorId });

    const now = new Date();
    // A buyer may renew the code, or a worker may recall a delivery, while
    // payment proof is checked. Claim only the handover we actually reviewed.
    const pickupClaim = {
        pickupCodeVersion: order.pickupCodeVersion, pickupLockedAt: null, customerId: order.customerId,
        awaitingShop: false, fulfilment: order.fulfilment, shopStage: order.shopStage, shopStageAt: order.shopStageAt,
        ...(order.fulfilment === 'DELIVERY' ? { shopCourier: { equals: order.shopCourier ?? Prisma.DbNull } } : {}),
    };
    const handedOver = { shopStage: 'HANDED_OVER', shopStageAt: now, handedOverById: actorId ?? null };
    if (order.status === 'PAID') {
        // The paid claim below compares both the reviewed stage and courier.
        requireDispatch(order);
        // One write: the store's side of the escrow and the handover step.
        const { markDelivered } = require('./businessOrderService');
        try {
            await markDelivered(prisma, { orderId: order.id, businessProfileId, deliveryNotes: order.deliveryNotes, extraData: handedOver, pickupClaim });
        } catch (err) {
            if (err.code === 'ORDER_CHANGED') fail(409, err.code, err.message);
            throw err;
        }
    } else {
        // A testing business is never paid, so there is no payment to confirm.
        if (order.isTestingStore) {
            logger.info({ orderId: order.id }, '[shopFulfilment] test order handed over without a payment');
        } else if (requireExternalReceipt && order.currency === 'GHS' && await confirmedOutside(prisma, order)) {
            logger.info({ orderId: order.id }, '[shopFulfilment] handed over on a payment the shop confirmed');
        } else if (requireExternalReceipt && order.currency === 'GHS') {
            const receipt = await prisma.shopReceipt.findUnique({
                where: { orderId: order.id },
                select: { business: true, buyer: true, version: true, payload: true },
            });
            const evidence = receipt?.payload && require('./externalPaymentStore').read(receipt.payload);
            if (!evidence || receipt.business !== businessProfileId || receipt.buyer !== order.customerId ||
                receipt.version !== 3 || evidence.id !== order.id || evidence.status !== 'RECIPIENT_CONFIRMED' ||
                evidence.received !== moneyOf(order).amount) {
                fail(409, 'RECEIPT_REQUIRED', 'An authorised reviewer must verify receipt before handover.');
            }
        } else if (collected !== true) fail(409, 'PAYMENT_NOT_COLLECTED', 'This order is paid at the store. Take the payment, then confirm.');
        const complete = async tx => {
            if (order.fulfilment === 'DELIVERY') {
                await tx.$queryRaw`SELECT id FROM "BusinessOrder" WHERE id=${order.id} FOR UPDATE`;
                const current = await tx.businessOrder.findUniqueOrThrow({ where: { id: order.id },
                    select: { id: true, fulfilment: true, shopStage: true, shopCourier: true } });
                if (!sameCourier(order.shopCourier, current.shopCourier) || order.shopStage !== current.shopStage) {
                    fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
                }
                await requireDeliveryApproval(tx, current, { handover: true });
                requireDispatch(current);
            }
            return tx.businessOrder.updateMany({
                where: { id: order.id, businessProfileId, status: 'AWAITING_PAYMENT', paymentMode: 'DIRECT', escrowId: null,
                    ...pickupClaim, businessProfile: { is: { isSuspended: false } },
                    ...(requireExternalReceipt ? { amountGhs: order.amountGhs, currency: order.currency } : {}) },
                data: {
                    status: 'COMPLETED',
                    completedAt: now,
                    deliveredAt: now,
                    shopStage: 'HANDED_OVER',
                    shopStageAt: now,
                    handedOverById: actorId ?? null,
                },
            });
        };
        const claimed = order.fulfilment === 'DELIVERY' ? await prisma.$transaction(complete) : await complete(prisma);
        if (claimed.count === 0) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
        // Paid at the store and handed over: the order is now a paid one for
        // store rewards (an escrow order is counted when its payment is held).
        if (!order.isTestingStore) await require('./storeRewards/orderHooks').afterOrderPaid(prisma, order.id);
        await require('./ownerActivity').activity(prisma, 'businessOrder', order.id);
    }
    // Gone with the customer: it leaves the kitchen's list too.
    const served = await require('./businessOS/orderTicketService').followOrder(prisma, order.id, 'HANDED_OVER');
    if (served) await require('./businessOS/kitchenRoutingService').announce(prisma, [served]);
    await prisma.shopOrderStep.create({ data: { orderId: order.id, step: 'HANDED_OVER', byId: actorId ?? null, createdAt: now } });
    const fresh = await loadOwnOrder(prisma, businessProfileId, order.id);
    notify(fresh, EVENTS.SHOP_ORDER_UPDATED);
    return staffView(fresh);
}

// ── Customer ─────────────────────────────────────────────────────────────────

async function customerOrder(prisma, { userId, orderId }) {
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const order = await prisma.businessOrder.findFirst({
        where: { id: orderId, customerId: userId, ...shopOrders() },
        select: { ...ORDER_SELECT, businessProfile: { select: STORE_SELECT } },
    });
    if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    await work.withWork(prisma, [order]);
    return { ...customerView(order), store: storeOf(order.businessProfile) };
}

/**
 * The customer gets a new pickup code: the old one stops working, and a
 * handover locked by wrong codes opens again.
 */
async function refreshPickupCode(prisma, { userId, orderId }) {
    const current = await customerOrder(prisma, { userId, orderId });
    if (!current.pickupCode) fail(409, 'ORDER_CLOSED', 'There is nothing left to collect on this order.');
    const changed = await prisma.businessOrder.updateMany({
        where: { id: orderId, customerId: userId, ...shopOrders(), status: { in: ['PAID', 'AWAITING_PAYMENT'] },
            OR: [{ shopStage: null }, { shopStage: { not: 'HANDED_OVER' } }] },
        data: { pickupCodeVersion: { increment: 1 }, pickupFailedAttempts: 0, pickupLockedAt: null },
    });
    if (changed.count === 0) fail(409, 'ORDER_CHANGED', 'This order just changed. Refresh and try again.');
    logger.info({ orderId, userId }, '[shopFulfilment] pickup code renewed');
    return customerOrder(prisma, { userId, orderId });
}

async function customerOrders(prisma, { userId, limit = 20 }) {
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const rows = await prisma.businessOrder.findMany({
        where: { customerId: userId, ...shopOrders() },
        orderBy: { createdAt: 'desc' },
        take,
        select: { ...ORDER_SELECT, businessProfile: { select: STORE_SELECT } },
    });
    return (await work.withWork(prisma, rows)).map((o) => ({ ...customerView(o), store: storeOf(o.businessProfile) }));
}

function sendError(res, err) {
    // A RecordError comes from the payment beside the order (services/externalPaymentStore).
    if (err instanceof ShopFulfilmentError || err instanceof require('./externalPaymentStore').RecordError) {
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
    MAX_PICKUP_ATTEMPTS,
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
    confirmFoodFulfilment,
    checkoutRouting,
    listAddresses,
    createAddress,
    updateAddress,
    deleteAddress,
    listStaffOrders,
    staffOrder,
    moveStage,
    kitchenReady,
    stepBack,
    chooseCourier,
    deliveryFee,
    setBranch,
    handOver,
    customerOrder,
    customerOrders,
    refreshPickupCode,
    announceNewOrder,
    sendError,
};
