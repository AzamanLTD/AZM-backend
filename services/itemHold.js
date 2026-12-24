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

/** The shop answered the order just now, so the customer can pay only from here. */
async function startAgain(tx, orderId) {
    const minutes = await settings.resolveMinutes(tx, SETTING);
    await tx.$executeRaw`UPDATE "BusinessOrder" SET "heldUntil"=clock_timestamp()+make_interval(mins => ${minutes}::int)
        WHERE id=${orderId} AND "heldUntil" IS NOT NULL`;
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

/**
 * For the public shelf: count units others may take as in stock, on the rows
 * given. A shelf is never taken down by this read; the item then says sold out.
 */
async function countTakeable(prisma, products, most) {
    const low = (products || []).filter((p) => p && p.stockQty !== null && p.stockQty !== undefined && Number(p.stockQty) <= most);
    if (!low.length || typeof prisma?.$queryRaw !== 'function') return;
    try {
        const units = await takeableUnits(prisma, low.map((p) => p.id));
        for (const product of low) product.stockQty = Number(product.stockQty) + (units.get(product.id) || 0);
    } catch (err) {
        logger.warn({ err: err && err.message }, '[itemHold] could not count items others may take');
    }
}

/** What the buyer is still short of: productId -> units. */
async function shortOf(tx, needs) {
    const rows = await tx.$queryRaw`SELECT id,"stockQty" FROM "BusinessProduct"
        WHERE id IN (${Prisma.join([...needs.keys()])}) AND "stockQty" IS NOT NULL`;
    return new Map(rows.map((row) => [row.id, needs.get(row.id) - row.stockQty]).filter(([, units]) => units > 0));
}

/**
 * Make room for an order of `needs` (productId -> units) by `buyer`, before it is
 * written, in its transaction. Returns the orders that were taken, to be told
 * once it has committed.
 */
async function takeOver(tx, { businessProfileId, buyer, needs }) {
    if (!needs.size) return [];
    let short = await shortOf(tx, needs);
    if (!short.size) return [];
    const candidates = await tx.$queryRaw`SELECT o.id FROM "BusinessOrder" o
        WHERE o."businessProfileId"=${businessProfileId} AND o."customerId" IS NOT NULL AND o."customerId"<>${buyer}::int AND ${MAY_BE_TAKEN}
        AND EXISTS (SELECT 1 FROM "BusinessOrderItem" i WHERE i."orderId"=o.id AND i."stockReserved" AND i."productId" IN (${Prisma.join([...short.keys()])}))
        ORDER BY o."createdAt",o.id`;
    const taken = [];
    for (const { id } of candidates) {
        const held = await tx.$queryRaw`SELECT DISTINCT "productId" AS id FROM "BusinessOrderItem" WHERE "orderId"=${id} AND "stockReserved"`;
        if (!held.some((item) => short.has(item.id))) continue;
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

module.exports = { SETTING, TAKEN_OVER, holdUntil, startAgain, takeableUnits, countTakeable, takeOver, withRetry, tellThoseWhoLost };
