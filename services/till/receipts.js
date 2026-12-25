'use strict';

// =============================================================================
// The receipt of a till sale, kept on the customer's phone instead of on paper
// (docs/till-on-the-phone.md).
//
// Every till sale has a link with a random token. Whoever holds the link reads
// the receipt, as whoever holds a paper one does: the shop, what was bought, the
// total. It never says who bought it. One person may keep it on their account;
// after that the link only shows it. The sale itself stays with no customer
// (BusinessOrder.customerId is NULL), so keeping a receipt gives no review and
// no reward.
//
// What a receipt says is read from the sale's own rows each time and is never
// worked out again, so a sale taken back says so on the receipt already kept.
// =============================================================================

const crypto = require('crypto');
const { PosOrderService, PosOrderError } = require('../businessOS/posOrderService');
const { tillOrdersOnly, isTillOrder } = require('../../src/lib/tillOrder');
const { shareLink } = require('../../src/config/shareLinks');
const { emitUser, EVENTS } = require('../../src/sockets/liveChannels');
const { tellPerson } = require('../tellBusiness');
const { SHOP, PERSON, shopShown, shownToShop } = require('./liveBasket');

const PAGE = 20;
const fail = (status, code, message) => { throw new PosOrderError(message, code, status); };
const linkOf = (token) => shareLink(`/r/${token}`);
const newToken = () => crypto.randomBytes(18).toString('base64url');

/** The token of a scanned link, or the token itself. */
function readToken(raw) {
    const token = typeof raw === 'string' ? raw.trim().split(/[/?#]/).filter((part) => /^[\w-]{24}$/.test(part)).pop() : null;
    if (!token) fail(404, 'RECEIPT_NOT_FOUND', 'This receipt could not be found.');
    return token;
}

/** With the sale, in its transaction. `keeper`: { customerId, keptBy } or null. */
const writeReceipt = (tx, { orderId, keeper }) => tx.tillReceipt.create({
    data: { orderId, token: newToken(), ...(keeper ? { ...keeper, keptAt: new Date() } : {}) },
});

const cedis = (value) => (value === null || value === undefined ? null : value.toFixed(2));

/** The whole receipt, for its keeper and for whoever holds its link. */
async function receiptOf(prisma, orderId) {
    const order = await prisma.businessOrder.findUnique({
        where: { id: orderId },
        include: { businessProfile: { select: SHOP }, location: { select: { label: true, address: true, city: true, phoneNumber: true } } },
    });
    const sale = await new PosOrderService(prisma)._replayResult(order);
    const { location } = order;
    const undone = order.status === 'CANCELLED';
    return {
        orderId, number: order.orderRef, status: undone ? 'TAKEN_BACK' : 'PAID', at: order.completedAt || order.createdAt,
        shop: shopShown(order.businessProfile),
        branch: location ? { label: location.label, address: [location.address, location.city].filter(Boolean).join(', ') || null, phone: location.phoneNumber || null } : null,
        currency: sale.currency,
        lines: sale.lines.map(({ name, note, quantity, unitPrice, lineTotal }) => ({ name, note: note || null, quantity, unitPrice, lineTotal })),
        subtotal: sale.computedSubtotal, tax: sale.computedTax, total: sale.computedGrand,
        taxLines: (sale.taxLines || []).filter((line) => line.applied).map(({ name, amount }) => ({ name, amount })),
        paidWith: order.paymentMethod, cashGiven: cedis(order.cashReceived), change: cedis(order.cashChange),
        takenBack: undone ? { at: order.cancelledAt, amount: sale.computedGrand } : null,
    };
}

/** The Receipt QR of a sale, for the shop that made it. A sale from before has one made now. */
async function linkForSale(prisma, { businessProfileId, orderId }) {
    const order = await prisma.businessOrder.findFirst({ where: { id: String(orderId), businessProfileId, ...tillOrdersOnly() }, select: { id: true } });
    if (!order) fail(404, 'SALE_NOT_FOUND', 'Sale not found.');
    await prisma.tillReceipt.createMany({ data: [{ orderId: order.id, token: newToken() }], skipDuplicates: true });
    const { token, customerId } = await prisma.tillReceipt.findUnique({ where: { orderId: order.id } });
    return { url: linkOf(token), kept: customerId !== null };
}

/**
 * For the shop's own list of orders: who was on the basket of a till sale, by their
 * own yes at the till. Somebody who scanned the receipt later is not named.
 * @returns {Promise<Map<string, { name, pictureUrl }>>} by order id
 */
async function customersOf(prisma, orders) {
    const ids = orders.filter(isTillOrder).map((order) => order.id);
    if (!ids.length || typeof prisma.tillReceipt?.findMany !== 'function') return new Map();
    const held = await prisma.tillReceipt.findMany({
        where: { orderId: { in: ids }, customerId: { not: null }, keptBy: { in: ['CODE', 'ASKED'] } }, select: { orderId: true, customerId: true },
    });
    const people = held.length ? await prisma.user.findMany({ where: { id: { in: held.map((one) => one.customerId) } }, select: PERSON }) : [];
    const byId = new Map(people.map((person) => [person.id, shownToShop(person)]));
    return new Map(held.map((one) => [one.orderId, byId.get(one.customerId) || null]));
}

/** By its link, by anybody. */
async function readByLink(prisma, raw) {
    const held = await prisma.tillReceipt.findUnique({ where: { token: readToken(raw) } });
    if (!held) fail(404, 'RECEIPT_NOT_FOUND', 'This receipt could not be found.');
    return { ...await receiptOf(prisma, held.orderId), url: linkOf(held.token), kept: held.customerId !== null };
}

async function mine(prisma, { userId, orderId }) {
    const held = await prisma.tillReceipt.findFirst({ where: { orderId: String(orderId), customerId: userId } });
    if (!held) fail(404, 'RECEIPT_NOT_FOUND', 'This receipt could not be found.');
    return { ...await receiptOf(prisma, held.orderId), url: linkOf(held.token), keptBy: held.keptBy, keptAt: held.keptAt };
}

/** A person scans the Receipt QR and keeps it. The first one does. */
async function keep(prisma, { userId, link }) {
    const token = readToken(link);
    await prisma.tillReceipt.updateMany({ where: { token, customerId: null }, data: { customerId: userId, keptBy: 'SCANNED', keptAt: new Date() } });
    const held = await prisma.tillReceipt.findUnique({ where: { token } });
    if (!held) fail(404, 'RECEIPT_NOT_FOUND', 'This receipt could not be found.');
    if (held.customerId !== userId) fail(409, 'RECEIPT_KEPT', 'Somebody else already keeps this receipt. You can still look at it.');
    return mine(prisma, { userId, orderId: held.orderId });
}

/** The page above ended at `<time>_<order>`. */
function pageFrom(before) {
    if (typeof before !== 'string' || !before) return null;
    const [, time, orderId] = before.match(/^(\d{1,15})_([\w-]{1,64})$/) || [];
    if (!orderId) fail(400, 'INVALID_PAGE', 'That page could not be found.');
    return { keptAt: new Date(Number(time)), orderId };
}

/** Newest first. `q`: the shop's name or the number. `before`: the `next` of the page above. */
async function listMine(prisma, { userId, q, before }) {
    const text = typeof q === 'string' ? q.trim().slice(0, 60) : '';
    const has = { contains: text, mode: 'insensitive' };
    const from = pageFrom(before);
    const rows = await prisma.tillReceipt.findMany({
        where: {
            customerId: userId,
            ...(from ? { OR: [{ keptAt: { lt: from.keptAt } }, { keptAt: from.keptAt, orderId: { lt: from.orderId } }] } : {}),
            ...(text ? { order: { OR: [{ orderRef: has }, { businessProfile: { businessName: has } }] } } : {}),
        },
        orderBy: [{ keptAt: 'desc' }, { orderId: 'desc' }], take: PAGE + 1,
        include: { order: { select: { orderRef: true, status: true, currency: true, amountGhs: true, completedAt: true, createdAt: true, businessProfile: { select: SHOP }, _count: { select: { items: true } } } } },
    });
    const page = rows.slice(0, PAGE);
    const last = page.at(-1);
    return {
        receipts: page.map(({ orderId, keptAt, order }) => ({
            orderId, number: order.orderRef, status: order.status === 'CANCELLED' ? 'TAKEN_BACK' : 'PAID', at: order.completedAt || order.createdAt, keptAt,
            shop: shopShown(order.businessProfile), currency: order.currency, total: cedis(order.amountGhs), lineCount: order._count.items,
        })),
        next: rows.length > PAGE ? `${last.keptAt.getTime()}_${last.orderId}` : null,
    };
}

/** Off the person's account. The shop's sale is not touched, and its link works as before. */
async function putAway(prisma, { userId, orderId }) {
    await prisma.tillReceipt.updateMany({ where: { orderId: String(orderId), customerId: userId }, data: { customerId: null, keptBy: null, keptAt: null } });
}

/** After a sale was taken back: whoever keeps the receipt is told. */
async function announceTakenBack(app, orderId) {
    const held = await app.get('prisma').tillReceipt.findUnique({
        where: { orderId }, include: { order: { select: { businessProfile: { select: { businessName: true } } } } },
    });
    if (!held || held.customerId === null) return;
    emitUser(held.customerId, EVENTS.TILL_RECEIPT_CHANGED, { orderId, status: 'TAKEN_BACK' });
    await tellPerson(app, {
        userId: held.customerId, title: `${held.order.businessProfile.businessName} took a sale back`, body: 'Your receipt says so now.',
        payload: { route: '/till-receipt', action: 'OPEN_TILL_RECEIPT', type: 'TILL_RECEIPT', side: 'CUSTOMER', orderId },
    });
}

module.exports = { writeReceipt, linkForSale, linkOf, customersOf, readByLink, keep, mine, listMine, putAway, announceTakenBack };
