'use strict';

const {
    validateConfiguredProduct,
    configuredUnitPrice,
    normalizedSelection,
} = require('./storefrontProductConfigurationService');
// Who added a line; a walk-in tab (no customer) needs the staff member.
const { lineAuthor } = require('./dineInWalkIn');
// Every new tab line gets its own kitchen ticket in the same transaction:
// PENDING for a waiter to confirm, HELD while the kitchen is on hold, or NEW
// (services/businessOS/kitchenRoutingService.js).
const kitchenRouting = require('./businessOS/kitchenRoutingService');
const live = require('../src/sockets/liveChannels');
const sharedBills = require('./sharedBillService');
const { findOrderRefusalLocked, lockProductsForOrder } = require('./menuAvailabilityService');

const selectionLabel = (selection) => {
    const entries = Object.entries(selection || {});
    if (!entries.length) return '';
    return entries
        .map(([group, value]) => `${group}: ${(Array.isArray(value) ? value : [value]).join(', ')}`)
        .join(' · ');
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
const withKitchenTicket = async (tx, tab, item) => ({
    tab,
    item,
    ticketId: await kitchenRouting.ticketForTabLine(tx, { tab, item }),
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

// Does the selection pick an option that carries a cedi price of its own
// (priceDeltaGhs, any stored shape)? Matched by option name, so a name used
// in two groups counts as chosen in both: the refusal errs on the safe side.
const choosesCediOptionPrice = (product, normalized) => {
    const priced = new Set();
    const walk = (value) => {
        if (Array.isArray(value)) { value.forEach(walk); return; }
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value.options)) value.options.forEach(walk);
        if (Array.isArray(value.values)) value.values.forEach(walk);
        const delta = value.priceDeltaGhs;
        if (delta !== undefined && delta !== null && Number(delta) !== 0) {
            const name = String(value.name ?? value.label ?? value.value ?? '').trim();
            if (name) priced.add(name);
        }
        if (!Array.isArray(value.options) && !Array.isArray(value.values) && value.priceDeltaGhs === undefined) {
            Object.values(value).filter(Array.isArray).forEach(walk); // legacy { Size: [...] }
        }
    };
    walk(product.variants);
    walk(product.modifierGroups);
    if (priced.size === 0) return false;
    return Object.values(normalized || {}).flat().some((name) => priced.has(String(name)));
};

async function confirmedGhsPesewas(tx, productId) {
    const resolved = await priceService.resolveEffectiveGhsPrices(tx, [productId]);
    const row = resolved.get(productId);
    if (!row) {
        throw ghsFail('GHS_PRICE_UNAVAILABLE', 'This item has no confirmed GHS price. Set one before adding it to a cedi tab.');
    }
    return priceService.toPesewas(row.amountExact);
}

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

const addItem = async (prisma, { tabId, businessProfileId, productId, name, price, priceGhs, quantity, addedBy, io }) => {
    const added = await prisma.$transaction(async (tx) => {
        const tab = await lockOpenTab(tx, tabId);
        // r32 item F: a business-side mutation may only touch a tab of the
        // caller's effective business. Refusal is indistinguishable from an
        // unknown tab id (no state leak).
        if (businessProfileId && tab.businessProfileId !== businessProfileId) {
            throw new Error('Tab not found.');
        }
        // The availability read below stays true until the line is written: a
        // dish being marked sold out waits for this, or is seen by it.
        if (productId) {
            await lockProductsForOrder(tx, { businessProfileId: tab.businessProfileId, productIds: [productId], lock: 'SHARE' });
        }
        if (tab.currency === 'GHS') {
            let itemName = name;
            let unitPesewas;
            if (productId) {
                const product = await tx.businessProduct.findFirst({
                    where: productWhereForTab(tab, productId),
                    select: { id: true, name: true },
                });
                if (!product) throw new Error('Product is unavailable for this restaurant/location.');
                itemName = product.name;
                unitPesewas = await confirmedGhsPesewas(tx, product.id);
            } else {
                unitPesewas = customGhsPesewas(priceGhs);
            }
            if (!itemName) throw new Error('name is required.');
            const item = await tx.dineInTabItem.create({
                data: {
                    dineInTabId: tabId,
                    productId: productId || null,
                    name: String(itemName).slice(0, 200),
                    quantity,
                    ...ghsLineData(unitPesewas, quantity),
                    addedBy: lineAuthor(addedBy, tab),
                },
            });
            emitToCustomer(io, tab, 'dine_in_item_added', { tabId, item });
            return withKitchenTicket(tx, tab, item);
        }
        let itemName = name;
        let authoritativePrice = productId ? null : Number(price);

        if (productId) {
            const product = await tx.businessProduct.findFirst({
                where: productWhereForTab(tab, productId),
                select: { id: true, name: true, priceUsdc: true },
            });
            if (!product) throw new Error('Product is unavailable for this restaurant/location.');
            // A product priced only in cedis has no USDC price: a USDC tab
            // refuses it with a code, never prices it at 0 or by conversion.
            if (product.priceUsdc === null || product.priceUsdc === undefined) {
                throw ghsFail('USDC_PRICE_UNAVAILABLE', 'This item is priced in cedis only. Add it to a cedi tab.');
            }
            authoritativePrice = Number(product.priceUsdc);
            itemName = product.name;
        }
        if (!itemName) throw new Error('name is required.');
        if (!Number.isFinite(authoritativePrice) || authoritativePrice <= 0) throw new Error('price must be positive.');

        const item = await tx.dineInTabItem.create({
            data: {
                dineInTabId: tabId,
                productId: productId || null,
                name: String(itemName).slice(0, 200),
                unitPriceUsdc: authoritativePrice,
                quantity,
                lineTotalUsdc: authoritativePrice * quantity,
                addedBy: lineAuthor(addedBy, tab),
            },
        });

        emitToCustomer(io, tab, 'dine_in_item_added', { tabId, item });
        return withKitchenTicket(tx, tab, item);
    });
    return announceNewLine(prisma, added);
};

const addCustomerItem = async (prisma, { tabId, customerId, productId, selection, quantity, io }) => {
    const added = await prisma.$transaction(async (tx) => {
        const tab = await lockOpenTab(tx, tabId);
        // The host, or a guest at the host's table (shared bills). The line
        // records who ordered it (addedBy), which a by-item split reads.
        if (tab.customerId !== customerId && !(await sharedBills.isActiveGuest(tx, tab.id, customerId))) {
            throw new Error('Not authorized to add items to this tab.');
        }
        // A sold-out dish, one whose tracked stock is at zero (the menu shows
        // both as sold out) or one outside its section's serving window is
        // refused with a typed 409 (ITEM_SOLD_OUT / INSUFFICIENT_STOCK /
        // ITEM_OUTSIDE_SERVING_HOURS).
        // The dish is locked first, so it cannot sell out before the line and
        // its kitchen ticket are written.
        const refusal = await findOrderRefusalLocked(tx, { businessProfileId: tab.businessProfileId, productIds: [productId], lock: 'SHARE', refuseOutOfStock: true });
        if (refusal) throw refusal;

        const product = await tx.businessProduct.findFirst({
            where: productWhereForTab(tab, productId),
            select: { id: true, name: true, priceUsdc: true, variants: true, modifierGroups: true },
        });
        if (!product) throw new Error('Product is unavailable for this restaurant/location.');

        const validation = validateConfiguredProduct(product, selection);
        if (validation.error) throw new Error(validation.error);
        const normalized = normalizedSelection(product, selection);
        const unitPrice = configuredUnitPrice(product, normalized);
        const label = selectionLabel(normalized);
        if (tab.currency === 'GHS') {
            // Option prices on a cedi tab are not charged yet: a selection
            // that carries a USDC or a cedi option price is refused rather
            // than converted or ignored. Measured on the options alone, so a
            // product priced only in cedis (priceUsdc NULL) is still served.
            const usdcOptions = configuredUnitPrice({ ...product, priceUsdc: 0 }, normalized);
            if (usdcOptions !== 0 || choosesCediOptionPrice(product, normalized)) {
                throw ghsFail('GHS_OPTION_PRICE_UNAVAILABLE', 'These options change the price and are not yet priced in GHS.');
            }
            const unitPesewas = await confirmedGhsPesewas(tx, product.id);
            const item = await tx.dineInTabItem.create({
                data: {
                    dineInTabId: tabId,
                    productId: product.id,
                    name: String(label ? `${product.name} — ${label}` : product.name).slice(0, 200),
                    quantity,
                    ...ghsLineData(unitPesewas, quantity),
                    addedBy: customerId,
                },
            });
            io?.to(`user_${tab.customerId}`).emit('dine_in_item_added', { tabId, item });
            if (customerId !== tab.customerId) io?.to(`user_${customerId}`).emit('dine_in_item_added', { tabId, item });
            return withKitchenTicket(tx, tab, item);
        }

        if (product.priceUsdc === null || product.priceUsdc === undefined) {
            throw ghsFail('USDC_PRICE_UNAVAILABLE', 'This item is priced in cedis only. Add it to a cedi tab.');
        }
        if (!(unitPrice > 0)) throw new Error('Product price must be positive.');
        const item = await tx.dineInTabItem.create({
            data: {
                dineInTabId: tabId,
                productId: product.id,
                name: String(label ? `${product.name} — ${label}` : product.name).slice(0, 200),
                unitPriceUsdc: unitPrice,
                quantity,
                lineTotalUsdc: unitPrice * quantity,
                addedBy: customerId,
            },
        });

        io?.to(`user_${tab.customerId}`).emit('dine_in_item_added', { tabId, item });
        return withKitchenTicket(tx, tab, item);
    });
    return announceNewLine(prisma, added);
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
    // The room bill (services/stayFolioService) prices its postings the same way.
    confirmedGhsPesewas,
    customGhsPesewas,
    ghsLineData,
};
