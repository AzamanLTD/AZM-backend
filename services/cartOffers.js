'use strict';

const { createHash } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { priceBasket } = require('./basketService');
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

module.exports = { signature, snapshot, view, review, issue, findCartOffer, redeemCartOffer };
