'use strict';

const { createHash } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { priceBasket } = require('./basketService');
const { isTillOrder } = require('../src/lib/tillOrder');
const money = v => new Prisma.Decimal(v).toFixed(2);
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const stale = () => fail(409, 'CART_CHANGED', 'The cart or its price changed. Review the cart again.');
const clean = v => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, clean(v[k])])) : v;

// Reordering the list leaves an agreement intact. Changing a selection,
// line quantity or current catalogue price needs a new review.
function signature(lines) {
    const parts = lines.map(l => JSON.stringify([
        l.productId, l.quantity, money(l.unitGhs), clean(l.variants ?? {}),
    ])).sort();
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function view(row) {
    return {
        id: row.id, messageId: row.messageId, items: row.items, createdAt: row.createdAt,
        subtotalGhs: money(row.subtotalGhs), totalGhs: money(row.totalGhs),
        expiresAt: row.expiresAt, offeredTotalGhs: row.offeredTotalGhs == null ? null : money(row.offeredTotalGhs),
        status: row.orderId ? 'USED' : row.expiresAt <= new Date() ? 'EXPIRED' : row.offeredAt ? 'OFFERED' : 'OPEN',
    };
}

// A consumed offer points to one order. Never infer a match from the words
// of a message, the newest purchase, or a similar basket at the same store.
function agreesWithOrder(row) {
    if (!row.orderId || !row.orderRef?.trim() || isTillOrder(row) ||
        !Array.isArray(row.lines) || !row.lines.length || !Array.isArray(row.items) ||
        row.items.length !== row.lines.length) return false;
    try {
        if (signature(row.items) !== row.signature || signature(row.lines) !== row.signature) return false;
        let subtotal = new Prisma.Decimal(0);
        for (const line of row.lines) {
            if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) return false;
            const amount = new Prisma.Decimal(line.unitGhs).times(line.quantity);
            if (!amount.isFinite() || amount.isNegative() || !amount.eq(line.lineTotalGhs)) return false;
            subtotal = subtotal.plus(amount);
        }
        return subtotal.eq(row.subtotalGhs);
    } catch {
        // An unreadable historical snapshot is not evidence of an agreement.
        return false;
    }
}

async function customerOrderLinks(db, { businessProfileId, customerId, conversationId, messages }) {
    const links = new Map();
    const ids = new Set(messages.filter(m => m.conversationId === conversationId && m.senderId === customerId &&
        m.messageType === 'TEXT' && !m.deletedAt && !m.editedAt && (!m.expiresAt || m.expiresAt > new Date()))
        .map(m => m.id));
    if (!ids.size || typeof db.$queryRaw !== 'function') return links;

    // CartOffer.orderId is unique, but has no Prisma relation. One scoped
    // read verifies the receipt and its original merchandise lines together.
    // Current order status and delivery charges belong on the order screen.
    let rows;
    try {
        rows = await db.$queryRaw`
            SELECT c."messageId", c."customerId", c."conversationId", c."businessProfileId",
                   c.signature, c.items, c."subtotalGhs", o.id AS "orderId", o."orderRef",
                   (SELECT jsonb_agg(jsonb_build_object(
                       'productId', i."productId", 'quantity', i.quantity, 'variants', i.variants,
                       'unitGhs', i."unitPriceGhs"::text, 'lineTotalGhs', i."lineTotalGhs"::text
                   )) FROM "BusinessOrderItem" i WHERE i."orderId" = o.id) AS lines
              FROM "CartOffer" c
              JOIN "BusinessOrder" o ON o.id = c."orderId"
                  AND o."businessProfileId" = c."businessProfileId" AND o."customerId" = c."customerId"
             WHERE c."businessProfileId" = ${businessProfileId} AND c."customerId" = ${customerId}
               AND c."conversationId" = ${conversationId} AND c."messageId" = ANY(${[...ids]}::text[])
               AND c."offeredAt" <= c."consumedAt" AND c."consumedAt" < c."expiresAt"
               AND c."offeredTotalGhs" > 0 AND c."offeredTotalGhs" < c."totalGhs"
               AND o.currency = 'GHS' AND o."paymentMode" = 'DIRECT' AND o."escrowId" IS NULL
               AND o.fulfilment IN ('PICKUP', 'DELIVERY') AND o."orderRef" NOT LIKE 'POS-%'
               AND o."amountGhs" = c."offeredTotalGhs"
               AND o."discountAmount" = c."subtotalGhs" - c."offeredTotalGhs"`;
    } catch (err) {
        // The optional overlay may not have been installed on an older host.
        if (['P2021', 'P2022'].includes(err.code) ||
            (err.code === 'P2010' && ['42P01', '42703'].includes(err.meta?.code))) return links;
        throw err;
    }
    for (const row of rows) {
        if (!ids.has(row.messageId) || row.businessProfileId !== businessProfileId ||
            row.customerId !== customerId || row.conversationId !== conversationId || !agreesWithOrder(row)) continue;
        links.set(row.messageId, { orderId: row.orderId, orderRef: row.orderRef, businessProfileId });
    }
    return links;
}

async function snapshot(db, { businessProfileId, customerId, items, expectedTotalGhs }) {
    if (typeof expectedTotalGhs !== 'string' || !/^\d{1,12}\.\d{2}$/.test(expectedTotalGhs)) throw stale();
    const basket = await priceBasket(db, { businessProfileId, customerId, items });
    if (!basket.canOrder || basket.totalGhs !== expectedTotalGhs || Number(expectedTotalGhs) <= 0) throw stale();
    const lines = basket.lines.map(({ productId, name, quantity, variants, unitGhs }) =>
        ({ productId, name, quantity, variants: variants ?? {}, unitGhs }));
    return {
        businessProfileId, customerId, items: lines, signature: signature(lines),
        subtotalGhs: basket.subtotalGhs, totalGhs: basket.totalGhs,
        expiresAt: new Date(Date.now() + 86400000),
    };
}

async function review(db, { cartId, businessProfileId, customerId, conversationId, offeredTotalGhs }) {
    if (typeof offeredTotalGhs !== 'string' || !/^(0|[1-9]\d{0,11})\.\d{2}$/.test(offeredTotalGhs)
        || !new Prisma.Decimal(offeredTotalGhs).gt(0)) {
        throw fail(400, 'INVALID_PRICE', 'Enter a positive cedi price with two decimal places.');
    }
    const row = await db.cartOffer.findFirst({ where: { id: cartId, businessProfileId, customerId, conversationId } });
    if (!row) throw fail(404, 'CART_NOT_FOUND', 'Cart not found.');
    if (view(row).status !== 'OPEN') throw stale();
    if (new Prisma.Decimal(offeredTotalGhs).gte(row.totalGhs)) {
        throw fail(400, 'INVALID_PRICE', 'Offer a price below the current cart total.');
    }
    const live = await snapshot(db, { businessProfileId, customerId, items: row.items, expectedTotalGhs: money(row.totalGhs) });
    if (live.signature !== row.signature) throw stale();
    return row;
}

async function issue(tx, row, offeredTotalGhs, offeredById) {
    const offeredAt = new Date();
    const result = await tx.cartOffer.updateMany({
        where: { id: row.id, offeredAt: null, orderId: null, expiresAt: { gt: offeredAt } },
        data: { offeredTotalGhs, offeredAt, offeredById },
    });
    if (result.count !== 1) throw stale();
    return view({ ...row, offeredTotalGhs, offeredAt });
}

function eligible({ businessProfileId, customerId, lines, subtotalGhs }) {
    return {
        businessProfileId, customerId, signature: signature(lines), subtotalGhs, orderId: null,
        offeredAt: { not: null }, offeredTotalGhs: { not: null }, expiresAt: { gt: new Date() },
    };
}

async function findCartOffer(db, args) {
    if (!db.cartOffer || !args.customerId) return null;
    let row;
    try {
        row = await db.cartOffer.findFirst({
            where: eligible(args), orderBy: [{ offeredTotalGhs: 'asc' }, { offeredAt: 'desc' }],
            select: { id: true, offeredTotalGhs: true, expiresAt: true },
        });
    } catch (err) {
        if (err.code === 'P2021') return null;
        throw err;
    }
    return row && { ...row, offeredTotalGhs: money(row.offeredTotalGhs) };
}

// The order and its one-use receipt must commit in the same transaction.
async function redeemCartOffer(tx, args) {
    const { cartOfferId, orderId, expectedTotalGhs } = args;
    if (!cartOfferId || !orderId || !args.customerId || !args.businessProfileId || !expectedTotalGhs) throw stale();
    const changed = await tx.cartOffer.updateMany({
        where: { ...eligible(args), id: cartOfferId, offeredTotalGhs: expectedTotalGhs },
        data: { orderId, consumedAt: new Date() },
    });
    if (changed.count !== 1) throw stale();
}

module.exports = { signature, snapshot, view, review, issue, findCartOffer, redeemCartOffer, customerOrderLinks };
