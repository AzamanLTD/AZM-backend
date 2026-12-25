// services/businessOS/orderTicketService.js
// =============================================================================
// The kitchen ticket of an order that is not on a table's bill: a pickup or a
// delivery the restaurant accepted, and food sold at the till.
//
//   ONE ORDER, ONE TICKET. KitchenOrder.businessOrderId is unique, and the
//   order's row is held while the ticket is looked for and made, so accepting
//   twice, a retry and two people at once all end with the same ticket.
//
//   WHAT GOES TO THE KITCHEN. The food of the order: every product of a
//   restaurant (or one the shop itself marked as food), and in any other
//   business only what stands in a menu section with a kitchen station. An
//   order without any gets no ticket.
//
//   WHAT THE TICKET SAYS. The dish by its own name, each choice as its own
//   entry ("Size: Large"), the note on the dish as "Note: no onions", and the
//   customer's note on the whole order as the ticket's instructions.
//
//   THE ORDER FOLLOWS THE KITCHEN: a ticket that is ready makes a pickup ready
//   and a delivery packed (services/shopFulfilmentService.kitchenReady). THE
//   TICKET FOLLOWS THE ORDER: an order staff packed or handed over leaves the
//   kitchen's list, and so does an order that is cancelled or no longer
//   accepted. A step taken back gives the kitchen its ticket again.
// =============================================================================
'use strict';

const kitchen = require('./kitchenRoutingService');

const FOOD = 'FOOD_BEVERAGE';
const NOTE_MAX = 500;
/** What a product needs to be told apart as food; `product` was read with it. */
const FOOD_SELECT = Object.freeze({
    name: true,
    category: true,
    locationId: true,
    catalogSection: { select: { station: true } },
    businessProfile: { select: { category: true } },
});

const isFood = (product) => Boolean(product)
    && ((product.category || product.businessProfile?.category) === FOOD || Boolean(product.catalogSection?.station));

const text = (value, max) => {
    const s = value == null ? '' : String(value).trim();
    return s ? s.slice(0, max) : null;
};

/** The branch a ticket belongs to: the order's own, else its dishes', else the only one there is. */
async function branchOf(tx, businessProfileId, locationId, lines) {
    if (locationId) return locationId;
    const own = [...new Set(lines.map((l) => l.locationId).filter(Boolean))];
    if (own.length === 1) return own[0];
    const branches = await tx.businessLocation.findMany({ where: { businessProfileId, isActive: true }, select: { id: true }, take: 2 });
    return branches.length === 1 ? branches[0].id : null;
}

/**
 * Write the ticket. `lines`: [{ productId, dish, name, quantity, options, note,
 * station, locationId }]. The order must be new in this transaction or locked.
 */
async function writeTicket(tx, { businessProfileId, orderId, lines, locationId = null, tableNumber = null, serverName = null, note = null, isRush = false, ticketNumber = null }) {
    const branch = await branchOf(tx, businessProfileId, locationId, lines);
    const status = (await kitchen.isOnHold(tx, businessProfileId, branch)) ? 'HELD' : 'NEW';
    const items = lines.map((line) => ({
        productId: line.productId || null,
        ...kitchen.kitchenWords({ name: line.name, dish: line.dish, options: line.options, note: line.note }),
        quantity: line.quantity,
        station: line.station || kitchen.DEFAULT_STATION,
        status,
    }));
    const ticket = await tx.kitchenOrder.create({
        data: {
            businessProfileId,
            locationId: branch,
            businessOrderId: orderId,
            ticketNumber: ticketNumber ?? await kitchen.nextTicketNumber(tx, businessProfileId, branch),
            tableNumber: text(tableNumber, 20),
            serverName: text(serverName, 100),
            station: items[0].station,
            status,
            allergyAlerts: [],
            specialInstructions: text(note, NOTE_MAX),
            isRush: isRush === true,
            items: { create: items },
        },
        select: { id: true, ticketNumber: true, status: true },
    });
    return { ...ticket, created: true };
}

/** The order's lines as the kitchen needs them. */
async function linesOf(tx, orderId) {
    const items = await tx.businessOrderItem.findMany({
        where: { orderId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, productId: true, name: true, quantity: true, notes: true, product: { select: FOOD_SELECT } },
    });
    if (!items.length) return [];
    // The chosen options are kept in a column Prisma does not know
    // (services/storefrontCheckoutLines.recordLineSelections). Read as JSON of
    // the row, so a database without that column answers null.
    const rows = await tx.$queryRawUnsafe(
        `SELECT i."id", to_jsonb(i)->'variants' AS "selection" FROM "BusinessOrderItem" i WHERE i."orderId" = $1`, orderId,
    );
    const chosen = new Map(rows.map((r) => [r.id, r.selection]));
    return items.map((item) => ({
        productId: item.productId,
        dish: item.product?.name || null,
        name: item.name,
        quantity: item.quantity,
        options: kitchen.optionWords(chosen.get(item.id)),
        // Older baskets write how the order is received on every dish.
        note: /^(delivery|pickup|takeaway|dine-in)$/i.test(String(item.notes || '').trim()) ? null : item.notes,
        station: item.product?.catalogSection?.station || null,
        locationId: item.product?.locationId || null,
        food: isFood(item.product),
    }));
}

/**
 * The one ticket of this order, made now if it has none. Null when the order
 * holds no food (`all` sends every line all the same: somebody asked for it).
 * `again`: the order was accepted once more after somebody took that back, so its
 * cancelled ticket comes back to the kitchen as a new one.
 * Answers { id, ticketNumber, status, created }.
 */
async function ticketForOrder(tx, { businessProfileId, orderId, all = false, again = false, ...extra }) {
    const [order] = await tx.$queryRawUnsafe(
        'SELECT "id", "customerNotes" FROM "BusinessOrder" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE', orderId, businessProfileId,
    );
    if (!order) return null;
    const there = await tx.kitchenOrder.findUnique({ where: { businessOrderId: orderId }, select: { id: true, ticketNumber: true, status: true, locationId: true } });
    if (there && again && there.status === 'CANCELLED') {
        const status = (await kitchen.isOnHold(tx, businessProfileId, there.locationId)) ? 'HELD' : 'NEW';
        await tx.kitchenOrder.update({ where: { id: there.id }, data: { status, sentAt: new Date(), startedAt: null, readyAt: null } });
        await tx.kitchenOrderItem.updateMany({ where: { kitchenOrderId: there.id }, data: { status } });
        return { id: there.id, ticketNumber: there.ticketNumber, status, created: true };
    }
    if (there) return { id: there.id, ticketNumber: there.ticketNumber, status: there.status, created: false };
    const lines = (await linesOf(tx, orderId)).filter((line) => all || line.food);
    if (!lines.length) return null;
    return writeTicket(tx, { businessProfileId, orderId, lines, ...extra, note: extra.note || order.customerNotes });
}

/** Staff moved the order on: what is packed is cooked, what is handed over is served. */
async function followOrder(tx, orderId, stage) {
    const done = stage === 'HANDED_OVER';
    const ticket = await tx.kitchenOrder.findUnique({ where: { businessOrderId: orderId }, select: { id: true, status: true, readyAt: true } });
    if (!ticket || !(done ? ['PENDING', 'HELD', 'NEW', 'PREPARING', 'READY'] : ['PENDING', 'HELD', 'NEW', 'PREPARING']).includes(ticket.status)) return null;
    const now = new Date();
    const status = done ? 'SERVED' : 'READY';
    const moved = await tx.kitchenOrder.updateMany({
        where: { id: ticket.id, status: ticket.status },
        data: { status, readyAt: ticket.readyAt || now, ...(done ? { servedAt: now } : {}) },
    });
    if (!moved.count) return null;
    await tx.kitchenOrderItem.updateMany({
        where: { kitchenOrderId: ticket.id, status: { notIn: done ? ['CANCELLED', 'SERVED'] : ['CANCELLED', 'SERVED', 'READY'] } },
        data: { status },
    });
    return ticket.id;
}

/**
 * Staff took a step back. `to` null: the order is not accepted after all, so an
 * untouched ticket leaves the kitchen; one being cooked stays, and { started: true }
 * tells the caller to refuse. Back to accepted: food marked ready is being made again.
 * Answers { id } of the ticket that changed, { id: null }, or { started: true }.
 */
async function takeBack(tx, orderId, to) {
    const ticket = await tx.kitchenOrder.findUnique({ where: { businessOrderId: orderId }, select: { id: true, status: true } });
    if (!ticket || ['CANCELLED', 'SERVED'].includes(ticket.status)) return { id: null };
    if (to === null) {
        if (!['PENDING', 'HELD', 'NEW'].includes(ticket.status) || !await cancelTicket(tx, ticket)) return { started: true };
        return { id: ticket.id };
    }
    if (to !== 'ACCEPTED' || ticket.status !== 'READY') return { id: null };
    const moved = await tx.kitchenOrder.updateMany({ where: { id: ticket.id, status: 'READY' }, data: { status: 'PREPARING', readyAt: null } });
    if (!moved.count) return { id: null };
    await tx.kitchenOrderItem.updateMany({ where: { kitchenOrderId: ticket.id, status: 'READY' }, data: { status: 'PREPARING' } });
    return { id: ticket.id };
}

async function cancelTicket(tx, ticket) {
    const moved = await tx.kitchenOrder.updateMany({ where: { id: ticket.id, status: ticket.status }, data: { status: 'CANCELLED' } });
    if (!moved.count) return false;
    await tx.kitchenOrderItem.updateMany({ where: { kitchenOrderId: ticket.id, status: { not: 'SERVED' } }, data: { status: 'CANCELLED' } });
    return true;
}

/** The order is cancelled: nobody cooks it any more. The id of the ticket, or null. */
async function cancelForOrder(tx, orderId) {
    await tx.$queryRawUnsafe('SELECT "id" FROM "KitchenOrder" WHERE "businessOrderId" = $1 FOR UPDATE', orderId);
    const ticket = await tx.kitchenOrder.findUnique({ where: { businessOrderId: orderId }, select: { id: true, status: true } });
    if (!ticket || ['CANCELLED', 'SERVED'].includes(ticket.status)) return null;
    return await cancelTicket(tx, ticket) ? ticket.id : null;
}

module.exports = { FOOD_SELECT, isFood, writeTicket, ticketForOrder, followOrder, takeBack, cancelForOrder };
