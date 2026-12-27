'use strict';

// =============================================================================
// HOLDING AN ITEM (owner's rule, 24 December 2026).
//
// Starting to pay for the last one makes it yours for five minutes. After that
// it stays yours until somebody else wants it, and then they may take it.
//
//   • An order holds counted stock from the moment it is written (the
//     reservation trigger, infra/install-retail-checkout-integrity). That does
//     not change, and neither does the long expiry, which stays the outer limit.
//   • BusinessOrder.heldUntil is when others may take it. Nothing runs at that
//     moment. The next buyer's order looks for units it is short of, and cancels
//     the unpaid orders that hold them, oldest first, in its own transaction.
//     When there are still too few, that transaction fails as a whole and nobody
//     loses anything.
//   • Never taken: an order with proof of payment, one the shop already works
//     on, one that is paid in Azaman, the buyer's own, and any made before this
//     rule (heldUntil empty).
//
// LOCKS. The order is locked first, then the product by the release trigger, as
// in every cancellation. What was decided from a list is asked again after the
// lock, in a new statement: a proof is a row of another table, and a statement
// that waited for the lock would still see the time before it.
//
// Rooms and coach seats keep their own holds. A seat is one row nobody else can
// take, kept until a time the passenger is shown, with a limit per person; a room
// request waits for the hotel's answer. Both already stop when proof is sent.
// =============================================================================

const { Prisma } = require('@prisma/client');
const settings = require('./orderExpirySettingsService');
const logger = require('../src/config/logger');
const { sizesOf, chosenSize, stockKey } = require('./sizeStock');

const SETTING = 'shop.itemHoldMinutes';
const TAKEN_OVER = 'TAKEN_OVER';

/** Orders (as o) another buyer may take. Written once: the shelf and the taking must agree. */
const MAY_BE_TAKEN = Prisma.sql`o.status='AWAITING_PAYMENT' AND o."paymentMode"='DIRECT' AND o."escrowId" IS NULL AND o."shopStage" IS NULL
    AND o."heldUntil"<=clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM "OutsidePayment" p WHERE p.kind='ORDER' AND p."billId"=o.id)
    AND NOT EXISTS (SELECT 1 FROM "ShopReceipt" r WHERE r."orderId"=o.id AND r.version>=2)`;

/** Until when a new order keeps its counted items for sure; null when it has none. */
async function holdUntil(prisma, products, now = Date.now()) {
    if (!products.some((p) => p.stockQty !== null && p.stockQty !== undefined)) return null;
    return new Date(now + await settings.resolveMinutes(prisma, SETTING) * 60 * 1000);
}

/** The order row is locked by the caller. One transition covers staff stages,
 * legacy acceptance and accepted price offers, even for a shop without an outlet.
 * The old expiry limits the time to answer. It is never the buyer's deadline. */
async function acceptRequest(tx, orderId, businessId) {
    const minutes = await settings.resolveMinutes(tx, 'shop.payAtPickupHoldMinutes', businessId);
    const hold = await settings.resolveMinutes(tx, SETTING);
    return tx.$executeRaw`UPDATE "BusinessOrder" SET "awaitingShop"=false,"shopAcceptedAt"=clock_timestamp(),
        "expiresAt"=(clock_timestamp() AT TIME ZONE 'UTC')+make_interval(mins => ${minutes}::int),
        "heldUntil"=CASE WHEN "heldUntil" IS NOT NULL THEN clock_timestamp()+make_interval(mins => ${hold}::int) END
        WHERE id=${orderId} AND "businessProfileId"=${businessId} AND "awaitingShop" AND status='AWAITING_PAYMENT'`;
}

/** The shop answered the order just now, so the customer can pay only from here. */
async function startAgain(tx, orderId) {
    const [pending] = await tx.$queryRaw`SELECT "businessProfileId" FROM "BusinessOrder" WHERE id=${orderId} AND "awaitingShop" FOR UPDATE`;
    if (pending) return acceptRequest(tx, orderId, pending.businessProfileId);
    const minutes = await settings.resolveMinutes(tx, SETTING);
    await tx.$executeRaw`UPDATE "BusinessOrder" SET "heldUntil"=clock_timestamp()+make_interval(mins => ${minutes}::int)
        WHERE id=${orderId} AND "shopAcceptedAt" IS NULL AND "heldUntil" IS NOT NULL`;
}

/** productId -> units in orders others may take. `buyer`: leave out their own. */
async function takeableUnits(prisma, productIds, { buyer = null } = {}) {
    if (!productIds.length) return new Map();
    const rows = await prisma.$queryRaw`SELECT i."productId" AS id, SUM(i.quantity)::int AS units
        FROM "BusinessOrderItem" i JOIN "BusinessOrder" o ON o.id=i."orderId"
        WHERE i."productId" IN (${Prisma.join(productIds)}) AND i."stockReserved" AND ${MAY_BE_TAKEN}
        AND o."customerId" IS DISTINCT FROM ${buyer}::int GROUP BY i."productId"`;
    return new Map(rows.map((row) => [row.id, row.units]));
}

/** The size of a line (as i) of a product counted by size (as p); NULL for any other. */
const LINE_SIZE = Prisma.sql`i.variants->>(p."sizeStock"->>'group')`;

/** The same for products counted by size: stockKey -> units. */
async function takeableSizes(prisma, productIds, { buyer = null } = {}) {
    if (!productIds.length) return new Map();
    const rows = await prisma.$queryRaw`SELECT i."productId" AS id,${LINE_SIZE} AS size,SUM(i.quantity)::int AS units
        FROM "BusinessOrderItem" i JOIN "BusinessOrder" o ON o.id=i."orderId" JOIN "BusinessProduct" p ON p.id=i."productId"
        WHERE i."productId" IN (${Prisma.join(productIds)}) AND i."stockReserved" AND p."sizeStock" IS NOT NULL AND ${MAY_BE_TAKEN}
        AND o."customerId" IS DISTINCT FROM ${buyer}::int GROUP BY 1,2`;
    return new Map(rows.map((row) => [stockKey(row.id, row.size), row.units]));
}

/** What an order needs of counted stock: stockKey -> { productId, size, units }. Lines are { productId, quantity, selection }. */
function needsOf(products, lines) {
    const counted = new Map(products.filter((p) => p.stockQty !== null && p.stockQty !== undefined).map((p) => [p.id, p]));
    const needs = new Map();
    for (const { productId, quantity, selection } of lines) {
        if (!counted.has(productId)) continue;
        const size = chosenSize(counted.get(productId), selection);
        const key = stockKey(productId, size);
        needs.set(key, { productId, size, units: (needs.get(key)?.units || 0) + quantity });
    }
    return needs;
}

/** What others may lose of just these: stockKey -> units. */
async function takeableFor(prisma, needs, { buyer = null } = {}) {
    const ids = (sized) => [...new Set([...needs.values()].filter((need) => (need.size !== null) === sized).map((need) => need.productId))];
    return new Map([...await takeableUnits(prisma, ids(false), { buyer }), ...await takeableSizes(prisma, ids(true), { buyer })]);
}

/**
 * For the public shelf: count units others may take as in stock, on the rows
 * given. A shelf is never taken down by this read; the item then says sold out.
 */
async function countTakeable(prisma, products, most) {
    const lowSize = (p) => Object.values(sizesOf(p)?.left ?? {}).some((left) => left <= most);
    const low = (products || []).filter((p) => p && p.stockQty !== null && p.stockQty !== undefined && (Number(p.stockQty) <= most || lowSize(p)));
    if (!low.length || typeof prisma?.$queryRaw !== 'function') return;
    try {
        const units = await takeableUnits(prisma, low.map((p) => p.id));
        const sized = low.filter(sizesOf);
        const bySize = await takeableSizes(prisma, sized.map((p) => p.id));
        for (const product of low) product.stockQty = Number(product.stockQty) + (units.get(product.id) || 0);
        for (const product of sized) {
            const { group, left } = product.sizeStock;
            product.sizeStock = { group, left: Object.fromEntries(Object.entries(left).map(([size, n]) => [size, n + (bySize.get(stockKey(product.id, size)) || 0)])) };
        }
    } catch (err) {
        logger.warn({ err: err && err.message }, '[itemHold] could not count items others may take');
    }
}

/** What the buyer is still short of: the needs there is too little for. */
async function shortOf(tx, needs) {
    const rows = await tx.$queryRaw`SELECT id,"stockQty","sizeStock" FROM "BusinessProduct"
        WHERE id IN (${Prisma.join([...new Set([...needs.values()].map((need) => need.productId))])}) AND "stockQty" IS NOT NULL`;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const left = ({ productId, size }) => (size === null ? byId.get(productId).stockQty : sizesOf(byId.get(productId))?.left[size] ?? 0);
    return new Map([...needs].filter(([, need]) => byId.has(need.productId) && need.units > left(need)));
}

/**
 * Make room for an order of `needs` (needsOf) by `buyer`, before it is
 * written, in its transaction. Returns the orders that were taken, to be told
 * once it has committed.
 */
async function takeOver(tx, { businessProfileId, buyer, needs }) {
    if (!needs.size) return [];
    let short = await shortOf(tx, needs);
    if (!short.size) return [];
    const candidates = await tx.$queryRaw`SELECT o.id FROM "BusinessOrder" o
        WHERE o."businessProfileId"=${businessProfileId} AND o."customerId" IS NOT NULL AND o."customerId"<>${buyer}::int AND ${MAY_BE_TAKEN}
        AND EXISTS (SELECT 1 FROM "BusinessOrderItem" i WHERE i."orderId"=o.id AND i."stockReserved" AND i."productId" IN (${Prisma.join([...short.values()].map((need) => need.productId))}))
        ORDER BY o."createdAt",o.id`;
    const taken = [];
    for (const { id } of candidates) {
        const held = await tx.$queryRaw`SELECT DISTINCT i."productId" AS id,${LINE_SIZE} AS size FROM "BusinessOrderItem" i
            JOIN "BusinessProduct" p ON p.id=i."productId" WHERE i."orderId"=${id} AND i."stockReserved"`;
        if (!held.some((item) => short.has(stockKey(item.id, item.size)))) continue;
        await tx.$queryRaw`SELECT id FROM "BusinessOrder" WHERE id=${id} FOR UPDATE`;
        const [order] = await tx.$queryRaw`UPDATE "BusinessOrder" o SET status='CANCELLED',"cancelledAt"=clock_timestamp() AT TIME ZONE 'UTC',
            "cancelReason"=${TAKEN_OVER},"updatedAt"=clock_timestamp() AT TIME ZONE 'UTC'
            WHERE o.id=${id} AND ${MAY_BE_TAKEN}
            RETURNING o.id,o."orderRef",o."customerId",o."businessProfileId",o."ticketId"`;
        if (!order) continue;
        await tx.$executeRaw`INSERT INTO "ShopPaymentActivity" (actor,action,business,"orderId","billKind","billId")
            VALUES (${buyer}::int,${TAKEN_OVER},${businessProfileId},${id},'ORDER',${id})`;
        taken.push(order);
        // The trigger put its units back.
        short = await shortOf(tx, needs);
        if (!short.size) break;
    }
    return taken;
}

/** Two orders that need each other's rows are stopped by PostgreSQL; the later one starts over. */
async function withRetry(work, tries = 3) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await work();
        } catch (err) {
            const deadlock = err?.code === 'P2034' || /40P01|deadlock detected/i.test(`${err?.message || ''} ${err?.meta?.code || ''}`);
            if (!deadlock || attempt >= tries) throw err;
        }
    }
}

/** Everyone who lost an item hears it at once, and their payment page closes. */
async function tellThoseWhoLost(app, taken) {
    if (!taken.length) return;
    const { emitToRooms, emitBusinessOrder, ROOMS, EVENTS } = require('../src/sockets/liveChannels');
    const service = app.get('notificationService');
    for (const order of taken) {
        logger.info({ orderId: order.id }, '[itemHold] unpaid order taken over by the next buyer');
        const facts = { orderId: order.id, orderRef: order.orderRef, reason: TAKEN_OVER };
        emitToRooms([ROOMS.user(order.customerId)], 'order_expired', facts);
        emitToRooms([ROOMS.user(order.customerId)], 'outside_payment_updated', { kind: 'ORDER', billId: order.id, businessId: order.businessProfileId, state: 'CLOSED', version: 0 });
        emitBusinessOrder(order.businessProfileId, null, EVENTS.SHOP_ORDER_UPDATED, { orderId: order.id, orderRef: order.orderRef, status: 'CANCELLED' });
        if (!service) continue;
        try {
            await service.sendNotification({
                userId: order.customerId, category: 'STOREFRONT', title: 'Somebody else bought it',
                body: `Order ${order.orderRef} was not paid in time and another customer bought the item. Please do not pay for it now. If you already did, open the order and say so.`,
                actionPayload: { type: 'OUTSIDE_PAYMENT', kind: 'ORDER', billId: order.id, state: 'CLOSED', route: '/my-orders', orderId: order.id },
            });
        } catch (err) {
            logger.warn({ err, orderId: order.id }, '[itemHold] notice failed');
        }
    }
}

module.exports = { SETTING, TAKEN_OVER, LINE_SIZE, holdUntil, startAgain, acceptRequest, needsOf, takeableFor, takeableUnits, countTakeable, takeOver, withRetry, tellThoseWhoLost };
