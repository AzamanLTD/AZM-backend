'use strict';

const {
    validateConfiguredProduct,
    configuredUnitPrice,
    normalizedSelection,
    selectionLabel,
} = require('./storefrontProductConfigurationService');
const { priceConfiguredGhsLine } = require('./storefrontCheckoutLines');
const { audit } = require('../utils/audit');
// Who added a line; a walk-in tab (no customer) needs the staff member.
const { lineAuthor } = require('./dineInWalkIn');
// Every new tab line gets its own kitchen ticket in the same transaction:
// PENDING for a waiter to confirm, HELD while the kitchen is on hold, or NEW
// (services/businessOS/kitchenRoutingService.js).
const kitchenRouting = require('./businessOS/kitchenRoutingService');
const live = require('../src/sockets/liveChannels');
const sharedBills = require('./sharedBillService');
const { findOrderRefusalLocked, lockProductsForOrder } = require('./menuAvailabilityService');

const NOTE_MAX = 300;
/** What the guest asks for with a dish ("no pepper"). Trimmed; empty is none. */
const noteOf = (value) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw ghsFail('INVALID_INPUT', 'The note must be text.');
    const note = value.trim();
    if (note.length > NOTE_MAX) throw ghsFail('NOTE_TOO_LONG', `Keep the note under ${NOTE_MAX} letters.`);
    return note || null;
};

const lockOpenTab = async (tx, tabId) => {
    const rows = await tx.$queryRawUnsafe(
        'SELECT "id", "businessProfileId", "locationId", "tableId", "customerId", "status", "currency" FROM "DineInTab" WHERE "id" = $1 FOR UPDATE',
        tabId,
    );
    const tab = rows[0];
    if (!tab) throw new Error('Tab not found.');
    if (tab.status !== 'OPEN') throw new Error('Cannot mutate a tab that is not OPEN.');
    return tab;
};

// Socket events go to the tab's customer; a walk-in tab (no customer) has no
// one to tell, so nothing is emitted.
const emitToCustomer = (io, tab, event, payload) => {
    if (tab.customerId == null) return;
    io?.to(`user_${tab.customerId}`).emit(event, payload);
};

// Inside the add transaction: the line's kitchen ticket. After commit: tell
// the kitchen and everyone watching the tab.
const withKitchenTicket = async (tx, tab, item, confirmedBy = null) => ({
    tab,
    item,
    ticketId: await kitchenRouting.ticketForTabLine(tx, { tab, item, ...(confirmedBy !== null ? { confirmedBy } : {}) }),
});
const announceNewLine = async (prisma, { tab, item, ticketId }) => {
    live.emitTab({ id: tab.id, tableId: tab.tableId }, live.EVENTS.DINE_IN_ITEM_ADDED, { tabId: tab.id, item });
    await kitchenRouting.announce(prisma, [], { created: [ticketId] });
    return item;
};

const productWhereForTab = (tab, productId) => {
    const where = {
        id: productId,
        businessProfileId: tab.businessProfileId,
        isActive: true,
        isAvailable: true,
    };
    if (tab.locationId) where.OR = [{ locationId: null }, { locationId: tab.locationId }];
    else where.locationId = null;
    return where;
};


// ── Native-GHS lines ─────────────────────────────────────────────────────────
// A GHS tab's money lives in the cedi line columns (ck_dineintabitem_ghs_complete
// requires both). Its price comes ONLY from the merchant's confirmed GHS
// BusinessPrice for a product, or an exact 2dp cedi amount for a custom line —
// never a converted USDC price. The USDC line columns are NOT NULL in the
// schema; on a GHS line they carry 0 (the tab-level currency-shape constraint
// already forbids USDC money on a GHS tab, and every GHS reader uses the cedi
// columns).
const priceService = require('./businessPriceService');

const ghsFail = (code, message) => Object.assign(new Error(message), { code });

async function confirmedGhsPesewas(tx, productId) {
    const resolved = await priceService.resolveEffectiveGhsPrices(tx, [productId]);
    const row = resolved.get(productId);
    if (!row) {
        throw ghsFail('GHS_PRICE_UNAVAILABLE', 'This item has no confirmed GHS price. Set one before adding it to a cedi tab.');
    }
    return priceService.toPesewas(row.amountExact);
}

const DISH_SELECT = { id: true, name: true, priceUsdc: true, variants: true, modifierGroups: true };

// A dish as chosen, priced and written the way the same dish is for a pickup:
// on a cedi bill the confirmed cedi price plus each option's own cedi price
// (services/storefrontCheckoutLines). An option with a price but none in cedis
// is refused, never converted. Answers the line's columns.
// `asItIs`: staff who sent no choice sell the dish at its own price, as before.
async function configuredLine(tx, { tab, product, selection, quantity, asItIs = false }) {
    if (tab.currency === 'GHS') {
        const unit = await confirmedGhsPesewas(tx, product.id);
        if (asItIs) return { name: product.name, options: [], ...ghsLineData(unit, quantity) };
        const line = priceConfiguredGhsLine(product, selection, quantity, priceService.pesewasToGhsString(unit));
        if (line.error) throw ghsFail(line.code, line.error);
        return {
            name: line.name,
            options: kitchenRouting.optionWords(line.selection),
            unitPriceGhs: line.unitPriceGhs.toFixed(2),
            lineTotalGhs: line.lineTotalGhs.toFixed(2),
            unitPriceUsdc: 0,
            lineTotalUsdc: 0,
        };
    }
    // A product priced only in cedis has no USDC price: a USDC tab refuses it
    // with a code, never prices it at 0 or by conversion.
    if (product.priceUsdc === null || product.priceUsdc === undefined) {
        throw ghsFail('USDC_PRICE_UNAVAILABLE', 'This item is priced in cedis only. Add it to a cedi tab.');
    }
    const checked = asItIs ? {} : validateConfiguredProduct(product, selection);
    if (checked.error) throw ghsFail('INVALID_PRODUCT_OPTIONS', checked.error);
    const chosen = asItIs ? {} : normalizedSelection(product, selection);
    const unitPrice = asItIs ? Number(product.priceUsdc) : configuredUnitPrice(product, chosen);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error('Product price must be positive.');
    const label = selectionLabel(chosen);
    return {
        name: String(label ? `${product.name} — ${label}` : product.name).slice(0, 200),
        options: kitchenRouting.optionWords(chosen),
        unitPriceUsdc: unitPrice,
        lineTotalUsdc: unitPrice * quantity,
    };
}

const nothingChosen = (selection) => selection === undefined || selection === null
    || (typeof selection === 'object' && !Array.isArray(selection) && Object.keys(selection).length === 0);

function customGhsPesewas(priceGhs) {
    if (typeof priceGhs !== 'string' || !/^\d+(\.\d{1,2})?$/.test(priceGhs.trim())) {
        throw ghsFail('INVALID_INPUT', 'priceGhs must be an exact GHS amount with at most 2 decimals, sent as a string.');
    }
    const pesewas = priceService.toPesewas(priceGhs.trim());
    if (pesewas <= 0n) throw ghsFail('INVALID_INPUT', 'priceGhs must be positive.');
    return pesewas;
}

function ghsLineData(unitPesewas, quantity) {
    return {
        unitPriceGhs: priceService.pesewasToGhsString(unitPesewas),
        lineTotalGhs: priceService.pesewasToGhsString(unitPesewas * BigInt(quantity)),
        unitPriceUsdc: 0,
        lineTotalUsdc: 0,
    };
}

const addItem = async (prisma, { tabId, businessProfileId, productId, name, price, priceGhs, selection, note, quantity, addedBy, send = false, io }) => {
    const words = noteOf(note);
    const added = await prisma.$transaction(async (tx) => {
        const tab = await lockOpenTab(tx, tabId);
        // r32 item F: a business-side mutation may only touch a tab of the
        // caller's effective business. Refusal is indistinguishable from an
        // unknown tab id (no state leak).
        if (businessProfileId && tab.businessProfileId !== businessProfileId) {
            throw new Error('Tab not found.');
        }
        let line;
        if (productId) {
            // The availability read below stays true until the line is written:
            // a dish being marked sold out waits for this, or is seen by it.
            await lockProductsForOrder(tx, { businessProfileId: tab.businessProfileId, productIds: [productId], lock: 'SHARE' });
            const product = await tx.businessProduct.findFirst({ where: productWhereForTab(tab, productId), select: DISH_SELECT });
            if (!product) throw new Error('Product is unavailable for this restaurant/location.');
            line = await configuredLine(tx, { tab, product, selection, quantity, asItIs: nothingChosen(selection) });
        } else if (tab.currency === 'GHS') {
            const unitPesewas = customGhsPesewas(priceGhs);
            if (!name) throw new Error('name is required.');
            line = { name: String(name).slice(0, 200), ...ghsLineData(unitPesewas, quantity) };
        } else {
            const unitPrice = Number(price);
            if (!name) throw new Error('name is required.');
            if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error('price must be positive.');
            line = { name: String(name).slice(0, 200), unitPriceUsdc: unitPrice, lineTotalUsdc: unitPrice * quantity };
        }
        const item = await tx.dineInTabItem.create({
            data: {
                dineInTabId: tabId,
                productId: productId || null,
                quantity,
                ...line,
                ...(words ? { note: words } : {}),
                addedBy: lineAuthor(addedBy, tab),
            },
        });
        emitToCustomer(io, tab, 'dine_in_item_added', { tabId, item });
        return withKitchenTicket(tx, tab, item, send && Number.isInteger(addedBy) ? addedBy : null);
    });
    return announceNewLine(prisma, added);
};

const addCustomerItem = async (prisma, { tabId, customerId, presenceSessionId, productId, selection, note, quantity, io }) => {
    const words = noteOf(note);
    const added = await prisma.$transaction(async (tx) => {
        const tab = await lockOpenTab(tx, tabId);
        // The host, or a guest at the host's table (shared bills). The line
        // records who ordered it (addedBy), which a by-item split reads.
        if (tab.customerId !== customerId && !(await sharedBills.isActiveGuest(tx, tab.id, customerId))) {
            throw new Error('Not authorized to add items to this tab.');
        }
        if (presenceSessionId !== undefined) {
            await require('./dineInTableScanService').verifyOrderVisit(tx, customerId, presenceSessionId, tab);
        }
        // A sold-out dish, one whose tracked stock is at zero (the menu shows
        // both as sold out) or one outside its section's serving window is
        // refused with a typed 409 (ITEM_SOLD_OUT / INSUFFICIENT_STOCK /
        // ITEM_OUTSIDE_SERVING_HOURS).
        // The dish is locked first, so it cannot sell out before the line and
        // its kitchen ticket are written.
        const refusal = await findOrderRefusalLocked(tx, { businessProfileId: tab.businessProfileId, productIds: [productId], lock: 'SHARE', refuseOutOfStock: true });
        if (refusal) throw refusal;

        const product = await tx.businessProduct.findFirst({ where: productWhereForTab(tab, productId), select: DISH_SELECT });
        if (!product) throw new Error('Product is unavailable for this restaurant/location.');
        const line = await configuredLine(tx, { tab, product, selection, quantity });
        const item = await tx.dineInTabItem.create({
            data: { dineInTabId: tabId, productId: product.id, quantity, ...line, ...(words ? { note: words } : {}), addedBy: customerId },
        });
        emitToCustomer(io, tab, 'dine_in_item_added', { tabId, item });
        if (customerId !== tab.customerId) io?.to(`user_${customerId}`).emit('dine_in_item_added', { tabId, item });
        return withKitchenTicket(tx, tab, item);
    });
    return announceNewLine(prisma, added);
};

const REASON_MAX = 200;
// The kitchen has begun, or finished: taking it off now costs the restaurant.
const COOKING = ['PREPARING', 'READY', 'SERVED'];

/**
 * Take a wrong dish off an open bill, with the reason. Whoever serves tables
 * may do it until the kitchen starts on the dish; from then on it takes a
 * manager (`mayTakeCooked`). What was not served yet leaves the kitchen too.
 * Who, what, how much and why are written in the same transaction, so a dish
 * never leaves a bill without a record.
 */
const takeOffBill = async (prisma, { businessProfileId, tabId, itemId, reason, mayTakeCooked = false, actor = {} }) => {
    const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
    const why = typeof reason === 'string' ? reason.trim().slice(0, REASON_MAX) : '';
    if (!why) throw refuse(400, 'REASON_REQUIRED', 'Say why the dish comes off the bill.');
    const out = await prisma.$transaction(async (tx) => {
        const [tab] = await tx.$queryRawUnsafe(
            'SELECT "id", "status", "customerId", "currency" FROM "DineInTab" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE', String(tabId || ''), businessProfileId,
        );
        const item = tab ? await tx.dineInTabItem.findFirst({ where: { id: String(itemId || ''), dineInTabId: tab.id } }) : null;
        if (!item) throw refuse(404, 'LINE_NOT_FOUND', 'This dish is not on the bill.');
        if (tab.status === 'FINALIZED') throw refuse(409, 'BILL_SENT', 'This bill was already brought to the guest, so it cannot change.');
        if (tab.status !== 'OPEN') throw refuse(409, 'TAB_NOT_OPEN', 'This bill is no longer open.');
        await tx.$queryRawUnsafe(
            `SELECT ko."id" FROM "KitchenOrder" ko WHERE ko."id" IN (SELECT "kitchenOrderId" FROM "KitchenOrderItem" WHERE "dineInTabItemId" = $1) ORDER BY ko."id" FOR UPDATE`, item.id,
        );
        const tickets = await tx.kitchenOrder.findMany({
            where: { items: { some: { dineInTabItemId: item.id } }, status: { not: 'CANCELLED' } },
            select: { id: true, status: true, needsInstructionReview: true, items: { select: { id: true, status: true, dineInTabItemId: true } } },
        });
        const cooking = tickets.some((t) => t.items.some((i) => i.dineInTabItemId === item.id && i.status !== 'CANCELLED'
            && (COOKING.includes(i.status) || COOKING.includes(t.status))));
        if (cooking && !mayTakeCooked) {
            throw refuse(403, 'MANAGER_NEEDED', 'The kitchen has already started on this dish. Ask a manager to take it off.');
        }
        for (const ticket of tickets) {
            if (ticket.status === 'SERVED') continue;
            const mine = ticket.items.filter((i) => i.dineInTabItemId === item.id && !['CANCELLED', 'SERVED'].includes(i.status)).map((i) => i.id);
            await tx.kitchenOrderItem.updateMany({ where: { id: { in: mine } }, data: { status: 'CANCELLED' } });
            const rest = ticket.items.filter((i) => !mine.includes(i.id) && i.status !== 'CANCELLED');
            if (!rest.length) await tx.kitchenOrder.update({ where: { id: ticket.id }, data: { status: 'CANCELLED' } });
            else if (!ticket.needsInstructionReview && ['NEW', 'PREPARING'].includes(ticket.status) && rest.every((i) => ['READY', 'SERVED'].includes(i.status))) {
                await tx.kitchenOrder.update({ where: { id: ticket.id }, data: { status: 'READY', readyAt: new Date() } });
            }
        }
        await tx.dineInTabItem.delete({ where: { id: item.id } });
        await audit(tx, {
            actorId: actor.id ?? null,
            actorName: actor.name ?? null,
            action: 'BILL_DISH_REMOVED',
            targetType: 'DINE_IN_TAB',
            targetId: tab.id,
            metadata: {
                businessProfileId, dish: item.name, quantity: item.quantity, reason: why, cookingStarted: cooking,
                amountGhs: tab.currency === 'GHS' && item.lineTotalGhs != null ? priceService.pesewasToGhsString(priceService.toPesewas(item.lineTotalGhs)) : null,
            },
            ipAddress: actor.ip ?? null,
        }, { throwOnError: true });
        return { removed: { id: item.id, name: item.name, quantity: item.quantity, reason: why }, ticketIds: tickets.map((t) => t.id) };
    });
    if (out.ticketIds.length) await kitchenRouting.announce(prisma, out.ticketIds);
    await kitchenRouting.emitTabPicture(prisma, tabId);
    return out.removed;
};

const removeItem = async (prisma, { tabId, itemId }) => {
    return prisma.$transaction(async (tx) => {
        const tab = await lockOpenTab(tx, tabId);
        const item = await tx.dineInTabItem.findUnique({ where: { id: itemId } });
        if (!item || item.dineInTabId !== tab.id) throw new Error('Item not found on this tab.');
        // A ticket still waiting (for a waiter, or on hold) for this line
        // alone is withdrawn with it; the kitchen never cooks a removed dish.
        await tx.kitchenOrder.updateMany({
            where: { dineInTabId: tab.id, status: { in: ['PENDING', 'HELD'] }, items: { every: { dineInTabItemId: itemId } } },
            data: { status: 'CANCELLED' },
        });
        await tx.kitchenOrderItem.updateMany({
            where: { dineInTabItemId: itemId, status: { in: ['PENDING', 'HELD'] } },
            data: { status: 'CANCELLED' },
        });
        await tx.dineInTabItem.delete({ where: { id: itemId } });
        return { success: true };
    });
};

module.exports = {
    addItem,
    addCustomerItem,
    removeItem,
    takeOffBill,
    // The room bill (services/stayFolioService) prices its postings the same way.
    confirmedGhsPesewas,
    customGhsPesewas,
    ghsLineData,
};
