'use strict';

// =============================================================================
// RESERVED STOCK: units held by app orders that have not been handed over.
//
// The reservation trigger (infra/install-retail-checkout-integrity.js) takes an
// order line's units off BusinessProduct."stockQty" when the order is placed
// and marks the line "stockReserved". So:
//
//   stockQty      what can still be sold; reserved units are ALREADY off it
//   reservedQty   units still in the shop for orders awaiting handover
//
// Never subtract reservedQty from stockQty. Goods physically in the shop are
// the two added together.
//
// The mark alone is not enough. It is cleared when an order is cancelled or
// refunded, but stays set after a normal handover, so a line counts only while
// its order is unpaid, paid or disputed and has not been handed over. Handover
// changes no stock: the units leave reservedQty and stockQty stays as it was.
//
// Only lines the trigger marked are counted. An order placed while the product
// was not tracked took nothing off stockQty, so it is not part of this figure.
//
// null means unknown, and is never replaced by 0: the product is not tracked,
// the figure could not be read, or stock moved between the caller's read of
// the product and this one, when the two figures would not belong together.
// =============================================================================

const { Prisma } = require('@prisma/client');
const logger = require('../../src/config/logger');

/** Order statuses whose goods can still be waiting in the shop. */
const AWAITING_HANDOVER = Object.freeze(['AWAITING_PAYMENT', 'PAID', 'DISPUTED']);

/** Every tracked product of the business (or the one asked for): { id, stockQty, reservedQty }, from one statement. */
async function readReservedStock(prisma, { businessProfileId, productId }) {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    const oneLine = productId ? Prisma.sql`AND i."productId" = ${productId}` : Prisma.empty;
    const oneProduct = productId ? Prisma.sql`AND p.id = ${productId}` : Prisma.empty;
    // stockReserved belongs to the trigger, not to the Prisma model.
    return prisma.$queryRaw`
        SELECT p.id, p."stockQty", COALESCE(held.units, 0)::int AS "reservedQty"
        FROM "BusinessProduct" p
        LEFT JOIN (
            SELECT i."productId", SUM(i.quantity) AS units
            FROM "BusinessOrderItem" i
            JOIN "BusinessOrder" o ON o.id = i."orderId"
            WHERE o."businessProfileId" = ${businessProfileId}
              AND i."stockReserved" = TRUE
              AND o.status::text IN (${Prisma.join(AWAITING_HANDOVER)})
              AND o."deliveredAt" IS NULL
              AND o."shopStage" IS DISTINCT FROM 'HANDED_OVER'
              ${oneLine}
            GROUP BY i."productId"
        ) held ON held."productId" = p.id
        WHERE p."businessProfileId" = ${businessProfileId} AND p."stockQty" IS NOT NULL ${oneProduct}`;
}

/**
 * A function giving the reserved units of a product the caller already read
 * ({ id, stockQty }), or null when unknown. Never throws: a failed read must
 * not take the stock figures down with it. Call it outside a transaction,
 * which a failed statement would abort.
 */
async function reservedLookup(prisma, scope) {
    let rows;
    try {
        rows = new Map((await readReservedStock(prisma, scope)).map((r) => [r.id, r]));
    } catch (err) {
        logger.warn({ err: err && err.message }, '[stockReservation] reserved units could not be read');
        return () => null;
    }
    return (product) => {
        const row = product && rows.get(product.id);
        return row && row.stockQty === product.stockQty ? row.reservedQty : null;
    };
}

module.exports = { AWAITING_HANDOVER, readReservedStock, reservedLookup };
