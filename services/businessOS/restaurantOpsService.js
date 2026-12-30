// 📁 services/businessOS/restaurantOpsService.js
// services/businessOS/restaurantOpsService.js
// =============================================================================
// Restaurant Operations Service — Kitchen Display System (KDS),
// table management, and menu engineering (station routing, 86'd items).
// =============================================================================

const { Prisma } = require('@prisma/client');
const logger = require('../../src/config/logger');
const { notOver, shownStatus } = require('../tableState');
const { personName } = require('../names/personName');
const { employeeRights } = require('../access/effectiveRights');
const { scopeOf } = require('../access/outletScope');
const { lockWorkAuthority, lockAssignedRoles } = require('../access/lockWorkAuthority');

// Serializable-conflict retry policy (shared with the feedback aggregate
// recompute pattern): concurrent KDS item mutations must converge on ONE
// consistent parent-order status, so the item write + parent recompute run
// under Serializable isolation and retry on serialization conflicts.
const SERIALIZABLE_RETRY_LIMIT = 3;
const { isTransactionConflict: isSerializableConflict } = require('../../utils/transactionConflict');

// What a kitchen ticket carries of its order. Kitchen staff are shown no
// customer details beyond a name: the order used to come with the customer's
// whole User row (password hash, 2FA secret, PIN hash, phone, balances).
// No client reads more than this.
const KDS_ORDER_SELECT = {
    id: true,
    orderRef: true,
    status: true,
    customer: { select: { id: true, username: true, displayName: true } },
};
// The "order ready" SMS needs the customer's phone. It is read for that and
// removed before the ticket is returned.
const KDS_ORDER_SELECT_WITH_PHONE = {
    ...KDS_ORDER_SELECT,
    customer: { select: { id: true, username: true, displayName: true, phoneNumber: true } },
};
const withoutCustomerPhone = (ticket) => {
    if (!ticket?.businessOrder?.customer) return ticket;
    const { phoneNumber: _phone, ...customer } = ticket.businessOrder.customer;
    return { ...ticket, businessOrder: { ...ticket.businessOrder, customer } };
};
const waitForRetry = (attempt) => new Promise((resolve) => {
    setTimeout(resolve, 10 * (2 ** attempt));
});

// What a kitchen ticket shows of the dine-in tab it came from: which tab, who
// it is for (a walk-in's label, or the customer's username as for an order)
// and which table. No other customer detail.
const KDS_TAB_SELECT = {
    id: true,
    status: true,
    guestLabel: true,
    customer: { select: { id: true, username: true, displayName: true } },
    table: { select: { id: true, label: true } },
};

// Kitchen routing and live events (required lazily: that module reads the
// ticket shape from here).
const routing = () => require('./kitchenRoutingService');

const ticketFail = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const changedTicket = () => ticketFail('TICKET_CHANGED', 'The ticket changed. Refresh before trying again.', 409);

function requireInstructionsRead(ticket) {
    if (ticket.needsInstructionReview) {
        throw ticketFail('INSTRUCTION_REVIEW_REQUIRED', 'Read and acknowledge the latest kitchen instructions first.', 409);
    }
}

// The route binds a write to the outlet checked by the permission middleware.
// An unassigned ticket is not an instruction to match any outlet.
function ticketKey(id, businessProfileId, review) {
    if (typeof id !== 'string' || !id.trim()) throw ticketFail('INVALID_INPUT', 'A ticket id is required.');
    const where = { id, businessProfileId };
    if (review && review.locationId !== undefined) {
        const { locationId } = review;
        if (locationId !== null && (typeof locationId !== 'string' || !locationId.trim() || locationId.length > 64)) {
            throw ticketFail('INVALID_INPUT', 'Check the ticket branch.');
        }
        where.locationId = locationId;
        if (locationId !== null) where.location = { is: { businessProfileId, isActive: true } };
    }
    return where;
}

function checkTicketReview(order, review) {
    if (review?.expectedStatus !== undefined && review.expectedStatus !== order.status) {
        throw changedTicket();
    }
    if (review?.expectedEmployeeId !== undefined && review.expectedEmployeeId !== order.employeeId) {
        throw changedTicket();
    }
    if (review?.expectedUpdatedAt !== undefined && order.updatedAt.toISOString() !== review.expectedUpdatedAt) {
        throw changedTicket();
    }
}

// All staff routes supply a server-built authority. A ticket may have moved
// while the request waited, and a timed grant can expire between two dishes.
// Lock the ticket first, then verify the actual branch and worker in this write.
async function lockKitchenAction(tx, key, review) {
    if (review?.authority === undefined) return;
    const { id, businessProfileId } = key;
    const [ticket] = await tx.$queryRaw`
        SELECT "locationId", "dineInTabId" FROM "KitchenOrder"
        WHERE id = ${id} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
    if (!ticket || (key.locationId !== undefined && key.locationId !== ticket.locationId) ||
        (review.dineInTabId !== undefined && review.dineInTabId !== ticket.dineInTabId)) throw changedTicket();
    const { locationId } = ticket;
    if (locationId) {
        const [active] = await tx.$queryRaw`
            SELECT id FROM "BusinessLocation" WHERE id = ${locationId}
            AND "businessProfileId" = ${businessProfileId} AND "isActive" = true FOR SHARE`;
        if (!active) throw changedTicket();
    }
    await lockWorkAuthority(tx, { ...review.authority, businessProfileId, locationId });
}


const MAX_TICKET_MODIFIERS = 20;
const MAX_MODIFIER_LENGTH = 100;
const TABLE_NUMBER_MAX = 20; // KitchenOrder.tableNumber is VARCHAR(20)

// The lines a tab ticket sends, as named by the caller:
//   [{ tabItemId, quantity?, modifiers?, station? }]
// tabItemId is a DineInTabItem id (dineInTabItemId is accepted as an alias).
// quantity defaults to what is still unsent of that line. No items at all
// means "send everything on the tab that has not gone to the kitchen yet".
function parseTabTicketLines(items) {
    if (items == null || (Array.isArray(items) && items.length === 0)) return null;
    if (!Array.isArray(items)) throw ticketFail('INVALID_INPUT', 'items must be a list of tab lines.');
    const seen = new Set();
    return items.map((raw) => {
        if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw ticketFail('INVALID_INPUT', 'Each line of a tab ticket is an object naming its tab line (tabItemId).');
        }
        const tabItemId = raw.tabItemId ?? raw.dineInTabItemId;
        if (typeof tabItemId !== 'string' || !tabItemId) {
            throw ticketFail('INVALID_INPUT', 'Each line of a tab ticket names the tab line it sends (tabItemId).');
        }
        if (seen.has(tabItemId)) throw ticketFail('INVALID_INPUT', 'A tab line may appear once on a ticket.');
        seen.add(tabItemId);
        let quantity = null;
        if (raw.quantity != null) {
            quantity = Number(raw.quantity);
            if (!Number.isInteger(quantity) || quantity < 1) {
                throw ticketFail('INVALID_INPUT', 'quantity must be a whole number of at least 1.');
            }
        }
        const modifiers = raw.modifiers == null ? [] : raw.modifiers;
        if (!Array.isArray(modifiers) || modifiers.length > MAX_TICKET_MODIFIERS
            || modifiers.some((m) => typeof m !== 'string' || !m.trim() || m.length > MAX_MODIFIER_LENGTH)) {
            throw ticketFail('INVALID_INPUT', `modifiers must be up to ${MAX_TICKET_MODIFIERS} short notes.`);
        }
        const station = raw.station == null ? null : String(raw.station).slice(0, 50);
        return { tabItemId, quantity, modifiers: modifiers.map((m) => m.trim()), station };
    });
}

const sameLabel = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

// Optional ticket text, checked against its column so a bad value is a plain
// 400 rather than a database error.
const optionalText = (value, field, max) => {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || value.length > max) {
        throw ticketFail('INVALID_INPUT', `${field} must be text of at most ${max} characters.`);
    }
    return value;
};

class RestaurantOpsService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    // ═══ KITCHEN DISPLAY SYSTEM (KDS) ═══════════════════════════════════════

    // Create a kitchen order from a BusinessOrder, or (dineInTabId) from a
    // dine-in tab. An order has one ticket for life and it carries the order's
    // own lines: asking again answers the ticket that is there.
    async createKitchenOrder({ businessProfileId, locationId, businessOrderId, dineInTabId, tableNumber, serverName, items, station, specialInstructions, isRush, actorId }) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (dineInTabId != null && dineInTabId !== '') {
            return this._createTabTicket({ businessProfileId, locationId, businessOrderId, dineInTabId, tableNumber, serverName, items, station, specialInstructions, isRush, actorId });
        }
        if (locationId) {
            const location = await this.prisma.businessLocation.findFirst({
                where: { id: locationId, businessProfileId },
                select: { id: true },
            });
            if (!location) throw new Error('Location not found for this business.');
        }
        if (businessOrderId) {
            const businessOrder = await this.prisma.businessOrder.findFirst({
                where: { id: businessOrderId, businessProfileId },
                select: { id: true },
            });
            if (!businessOrder) throw new Error('Business order not found for this business.');
            return this._orderTicket({ businessProfileId, locationId, businessOrderId, tableNumber, serverName, specialInstructions, isRush });
        }
        const onBill = await this._ticketAlreadyOnBill({ businessProfileId, locationId, tableNumber, items, specialInstructions, actorId });
        if (onBill) return onBill;

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const todayCount = await this.prisma.kitchenOrder.count({
            where: {
                businessProfileId,
                locationId,
                sentAt: { gte: today, lt: tomorrow },
            },
        });

        const allergyAlerts = [];
        const orderItems = [];

        for (const item of items) {
            const product = await this.prisma.businessProduct.findFirst({
                where: { id: item.productId, businessProfileId, isActive: true },
            });
            if (!product) throw new Error('Product not found for this business: ' + item.productId);

            const allergens = product.metadata?.allergens || [];
            if (allergens.length > 0) allergyAlerts.push(...allergens);
            const itemStation = item.station || product.metadata?.station || station || 'HOT';
            orderItems.push({
                productId: item.productId,
                name: product.name,
                quantity: item.quantity,
                station: itemStation,
                modifiers: item.modifiers || [],
                status: 'NEW',
            });
        }

        const uniqueAllergies = [...new Set(allergyAlerts)];

        const created = await this.prisma.kitchenOrder.create({
            data: {
                businessProfileId,
                locationId,
                ticketNumber: todayCount + 1,
                tableNumber,
                serverName,
                station: station || 'HOT',
                allergyAlerts: uniqueAllergies,
                specialInstructions,
                isRush: isRush || false,
                items: { create: orderItems },
            },
            include: {
                businessOrder: { select: KDS_ORDER_SELECT },
                items: true,
            },
        });
        await routing().announce(this.prisma, [], { created: [created.id] });
        return created;
    }

    async _orderTicket({ businessProfileId, locationId, businessOrderId, tableNumber, serverName, specialInstructions, isRush }) {
        const ticket = await this.prisma.$transaction((tx) => require('./orderTicketService').ticketForOrder(tx, {
            businessProfileId, orderId: businessOrderId, all: true, locationId,
            tableNumber: optionalText(tableNumber, 'tableNumber', TABLE_NUMBER_MAX),
            serverName: optionalText(serverName, 'serverName', 100),
            note: optionalText(specialInstructions, 'specialInstructions', 500),
            isRush,
        }));
        if (!ticket) throw ticketFail('NOTHING_TO_SEND', 'This order has nothing to cook.', 409);
        if (ticket.created) await routing().announce(this.prisma, [], { created: [ticket.id] });
        return (await routing().loadTickets(this.prisma, [ticket.id]))[0];
    }

    // An older web counter puts a round on a table's bill, which makes the
    // tickets, and then sends the same dishes once more as a ticket that names
    // only the table. That is the same food. It is read as what the person at
    // the counter means by it: "send these to the kitchen now, with this note".
    // The waiting tickets of those lines are confirmed, the note goes onto them,
    // and the answer is a ticket that is there. Null when no open bill at that
    // table holds these dishes: then it is a ticket of its own.
    async _ticketAlreadyOnBill({ businessProfileId, locationId, tableNumber, items, specialInstructions, actorId }) {
        if (!Array.isArray(items) || !items.length || items.some((i) => !i || typeof i.productId !== 'string')) return null;
        if (typeof this.prisma.dineInTab?.findMany !== 'function') return null;
        const label = String(tableNumber ?? '').trim();
        // What that counter writes for a bill without a table.
        const noTable = !label || sameLabel(label, 'No table') || sameLabel(label, 'Table');
        const tabs = await this.prisma.dineInTab.findMany({
            where: {
                businessProfileId, status: 'OPEN',
                ...(locationId ? { OR: [{ locationId }, { locationId: null }] } : {}),
                items: { some: { productId: { in: items.map((i) => i.productId) } } },
            },
            select: {
                id: true, table: { select: { label: true } },
                items: {
                    where: { productId: { in: items.map((i) => i.productId) } },
                    select: { id: true, productId: true, quantity: true, addedAt: true },
                    orderBy: [{ addedAt: 'desc' }, { id: 'desc' }],
                },
            },
        });
        const lastAdded = (tab) => Math.max(...tab.items.map((i) => new Date(i.addedAt).getTime()));
        const candidates = tabs
            .filter((tab) => (tab.table?.label
                ? sameLabel(tab.table.label.trim().slice(0, TABLE_NUMBER_MAX), label)
                : noTable))
            .sort((a, b) => lastAdded(b) - lastAdded(a));
        // The newest lines that make up what was sent; null when the bill does
        // not hold it all.
        const linesFor = (tab) => {
            const found = [];
            for (const want of items) {
                const quantity = Number(want.quantity ?? 1);
                const mine = tab.items.filter((i) => i.productId === want.productId && !found.includes(i.id));
                const same = mine.find((i) => i.quantity === quantity);
                if (same) { found.push(same.id); continue; }
                let left = quantity;
                for (const line of mine) {
                    if (left <= 0) break;
                    found.push(line.id);
                    left -= line.quantity;
                }
                if (!(left <= 0)) return null;
            }
            return found;
        };
        for (const tab of candidates) {
            const lineIds = linesFor(tab);
            if (!lineIds) continue;
            const tickets = await this.prisma.kitchenOrder.findMany({
                where: { businessProfileId, dineInTabId: tab.id, status: { not: 'CANCELLED' }, items: { some: { dineInTabItemId: { in: lineIds } } } },
                select: { id: true, status: true },
                orderBy: { ticketNumber: 'asc' },
            });
            if (!tickets.length) continue;
            const ids = tickets.map((t) => t.id);
            const note = optionalText(specialInstructions, 'specialInstructions', 500);
            // The old counter can still supply its original note on automatic
            // creation. Once cooking starts it must use the reviewed change.
            const noted = note ? (await this.prisma.kitchenOrder.updateMany({
                where: {
                    id: { in: ids }, businessProfileId, dineInTabId: tab.id, specialInstructions: null,
                    needsInstructionReview: false, startedAt: null,
                    OR: [
                        { status: { in: ['PENDING', 'HELD'] } },
                        { status: 'NEW', items: { none: { status: { not: 'NEW' } } } },
                    ],
                },
                data: { specialInstructions: note },
            })).count : 0;
            const pending = tickets.filter((t) => t.status === 'PENDING').map((t) => t.id);
            if (pending.length) await routing().confirm(this.prisma, businessProfileId, { orderIds: pending, actorId });
            if (noted) await routing().announce(this.prisma, ids);
            return (await routing().loadTickets(this.prisma, ids))[0];
        }
        return null;
    }

    // A ticket sent from a dine-in tab. The kitchen and the tab must agree:
    //   • the tab is this business's, and OPEN (the same rule as adding a line);
    //   • the ticket's location and table are the tab's own; a caller that
    //     states a different one is refused, not overridden;
    //   • every ticket line is a line of the tab (by DineInTabItem id), carrying
    //     the tab line's name (with any options) and product;
    //   • a tab line goes to the kitchen at most up to its own quantity, summed
    //     over the tab's earlier tickets that were not cancelled. Food the bill
    //     does not show never reaches the kitchen, and nothing is cooked twice.
    // The tab row is locked FOR UPDATE, the same lock every tab mutation takes
    // (dineInTabMutationService.lockOpenTab), so two tickets for one tab, or a
    // ticket racing a new line, run one after the other.
    async _createTabTicket({ businessProfileId, locationId, businessOrderId, dineInTabId, tableNumber, serverName, items, station, specialInstructions, isRush, actorId }) {
        if (typeof dineInTabId !== 'string') throw ticketFail('INVALID_INPUT', 'dineInTabId must be a tab id.');
        if (businessOrderId) {
            throw ticketFail('INVALID_INPUT', 'A kitchen ticket comes from a tab or from an order, not both.');
        }
        const requested = parseTabTicketLines(items);
        const ticketServer = optionalText(serverName, 'serverName', 100);
        const ticketNotes = optionalText(specialInstructions, 'specialInstructions', 500);
        const ticketStation = optionalText(station, 'station', 50);
        if (isRush != null && typeof isRush !== 'boolean') throw ticketFail('INVALID_INPUT', 'isRush must be true or false.');

        const outcome = await this.prisma.$transaction(async (tx) => {
            const rows = await tx.$queryRawUnsafe(
                'SELECT "id", "businessProfileId", "locationId", "tableId", "status" FROM "DineInTab" WHERE "id" = $1 FOR UPDATE',
                dineInTabId,
            );
            const tab = rows[0];
            // Another business's tab is indistinguishable from no tab.
            if (!tab || tab.businessProfileId !== businessProfileId) {
                throw ticketFail('TAB_NOT_FOUND', 'Dine-in tab not found.', 404);
            }
            if (tab.status !== 'OPEN') {
                throw ticketFail('TAB_NOT_OPEN', `This tab is ${tab.status}. Only an open tab sends food to the kitchen.`, 409);
            }

            if (locationId && tab.locationId && locationId !== tab.locationId) {
                throw ticketFail('TAB_LOCATION_MISMATCH', "The ticket's location is not the tab's location.", 409);
            }
            const ticketLocationId = tab.locationId || locationId || null;
            if (ticketLocationId && !tab.locationId) {
                const location = await tx.businessLocation.findFirst({
                    where: { id: ticketLocationId, businessProfileId },
                    select: { id: true },
                });
                if (!location) throw ticketFail('INVALID_INPUT', 'Location not found for this business.');
            }

            let ticketTable = tableNumber == null || String(tableNumber).trim() === ''
                ? null
                : String(tableNumber).trim().slice(0, TABLE_NUMBER_MAX);
            if (tab.tableId) {
                const table = await tx.businessTable.findUnique({ where: { id: tab.tableId }, select: { label: true } });
                const label = table?.label ? String(table.label).trim() : '';
                const stored = label.slice(0, TABLE_NUMBER_MAX);
                if (ticketTable && label && !sameLabel(tableNumber, label) && !sameLabel(tableNumber, stored)) {
                    throw ticketFail('TAB_TABLE_MISMATCH', "The ticket's table is not the tab's table.", 409);
                }
                ticketTable = stored || ticketTable;
            }

            const tabLines = await tx.dineInTabItem.findMany({
                where: { dineInTabId: tab.id },
                select: { id: true, productId: true, name: true, quantity: true, options: true, note: true, product: { select: { name: true, catalogSection: { select: { station: true } } } } },
                orderBy: { addedAt: 'asc' },
            });

            // Kitchen routing CONFIRM: each line already has a PENDING ticket
            // of its own, waiting for a waiter. A waiter who sends the lines
            // (all of them, or the named ones, in the quantities, stations and
            // notes they choose) is that confirmation: the waiting tickets of
            // those lines are withdrawn and the lines go out as before.
            const pendingRows = await tx.kitchenOrder.findMany({
                where: { dineInTabId: tab.id, status: 'PENDING' },
                select: { id: true, items: { select: { dineInTabItemId: true } } },
            });
            const wanted = requested === null ? null : new Set(requested.map((r) => r.tabItemId));
            const withdrawn = pendingRows
                .filter((row) => wanted === null || row.items.some((i) => wanted.has(i.dineInTabItemId)))
                .map((row) => row.id);
            if (withdrawn.length) await tx.kitchenOrder.deleteMany({ where: { id: { in: withdrawn }, status: 'PENDING' } });
            const sentRows = tabLines.length === 0 ? [] : await tx.kitchenOrderItem.findMany({
                where: {
                    dineInTabItemId: { in: tabLines.map((line) => line.id) },
                    kitchenOrder: { status: { not: 'CANCELLED' } },
                },
                select: { dineInTabItemId: true, quantity: true },
            });
            const sent = new Map();
            for (const row of sentRows) sent.set(row.dineInTabItemId, (sent.get(row.dineInTabItemId) || 0) + row.quantity);
            const unsent = (line) => line.quantity - (sent.get(line.id) || 0);

            let picks;
            if (requested === null) {
                picks = tabLines
                    .filter((line) => unsent(line) > 0)
                    .map((line) => ({ line, quantity: unsent(line), modifiers: [], station: null }));
                if (picks.length === 0) {
                    throw ticketFail('NOTHING_TO_SEND', 'Everything on this tab has already gone to the kitchen.', 409);
                }
            } else {
                const byId = new Map(tabLines.map((line) => [line.id, line]));
                picks = requested.map((want) => {
                    const line = byId.get(want.tabItemId);
                    if (!line) throw ticketFail('TAB_ITEM_NOT_ON_TAB', 'A line on this ticket is not on the tab.', 409);
                    const left = unsent(line);
                    const quantity = want.quantity == null ? left : want.quantity;
                    if (left < 1 || quantity > left) {
                        throw ticketFail('TAB_ITEM_ALREADY_SENT',
                            `Only ${Math.max(left, 0)} of "${line.name}" ${left === 1 ? 'is' : 'are'} still to go to the kitchen.`, 409);
                    }
                    return { line, quantity, modifiers: want.modifiers, station: want.station };
                });
            }

            // BusinessProduct has no allergen or station fields (the order path
            // above reads a `metadata` column that does not exist), so a tab
            // ticket takes its station from the request and carries no
            // product-derived allergy alerts.
            const holdRows = await tx.$queryRawUnsafe(
                `SELECT 1 FROM "KitchenControl" WHERE "businessProfileId" = $1 AND "holdActive" = true
                    AND ("scopeKey" = '*' OR "scopeKey" = $2) FOR SHARE`,
                businessProfileId, ticketLocationId || '',
            );
            const held = holdRows.length > 0;
            // One dish with a note and nothing else said: the note is the
            // ticket's own, as on a ticket the line made itself.
            const onlyNote = picks.length === 1 && !ticketNotes ? picks[0].line.note || null : null;
            const ticketLines = picks.map((pick) => {
                const words = routing().kitchenWords({
                    name: pick.line.name, dish: pick.line.product?.name, options: pick.line.options, note: onlyNote ? null : pick.line.note,
                });
                return {
                productId: pick.line.productId || null,
                dineInTabItemId: pick.line.id,
                name: words.name,
                quantity: pick.quantity,
                // The line's own station, else its menu section's, else the
                // ticket's, else the default.
                station: pick.station || pick.line.product?.catalogSection?.station || ticketStation || 'HOT',
                modifiers: [...words.modifiers, ...pick.modifiers],
                // A ticket sent while the kitchen is on hold queues (HELD).
                status: held ? 'HELD' : 'NEW',
                };
            });

            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const tomorrow = new Date(today);
            tomorrow.setDate(tomorrow.getDate() + 1);
            const todayCount = await tx.kitchenOrder.count({
                where: {
                    businessProfileId,
                    locationId: ticketLocationId || undefined,
                    sentAt: { gte: today, lt: tomorrow },
                },
            });

            const order = await tx.kitchenOrder.create({
                data: {
                    businessProfileId,
                    locationId: ticketLocationId,
                    dineInTabId: tab.id,
                    status: held ? 'HELD' : 'NEW',
                    ...(withdrawn.length ? { confirmedAt: new Date(), confirmedById: actorId ?? null } : {}),
                    ticketNumber: todayCount + 1,
                    tableNumber: ticketTable,
                    serverName: ticketServer,
                    station: ticketStation || 'HOT',
                    allergyAlerts: [],
                    specialInstructions: ticketNotes || onlyNote,
                    isRush: isRush === true,
                    items: { create: ticketLines },
                },
                include: {
                    items: true,
                    dineInTab: { select: KDS_TAB_SELECT },
                },
            });
            return { order, withdrawn, locationId: ticketLocationId };
        });
        routing().announceWithdrawn(businessProfileId, outcome.locationId, outcome.withdrawn);
        await routing().announce(this.prisma, [], { created: [outcome.order.id] });
        return outcome.order;
    }

    async reviseInstructions(id, businessProfileId, input, authority) {
        const note = input?.note;
        if (typeof note !== 'string' || !note.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(note)) {
            throw ticketFail('INVALID_INPUT', 'Enter a single line of kitchen instructions.');
        }
        return this._changeInstructions(id, businessProfileId, input, authority, note.trim());
    }

    async acknowledgeInstructions(id, businessProfileId, input, authority) {
        return this._changeInstructions(id, businessProfileId, input, authority, null);
    }

    async _changeInstructions(id, businessProfileId, input, authority, note) {
        const { locationId, expectedUpdatedAt } = input || {};
        if (!businessProfileId || locationId === undefined) {
            throw ticketFail('INVALID_INPUT', 'Check the kitchen and ticket.');
        }
        const reviewed = new Date(typeof expectedUpdatedAt === 'string' ? expectedUpdatedAt : NaN);
        if (!Number.isFinite(+reviewed) || reviewed.toISOString() !== expectedUpdatedAt) {
            throw ticketFail('INVALID_INPUT', 'Refresh the ticket before reviewing its instructions.');
        }
        const acknowledging = note === null;
        const where = {
            ...ticketKey(id, businessProfileId, { locationId }), updatedAt: reviewed, businessOrderId: null,
            status: { in: ['NEW', 'PREPARING'] },
            dineInTab: { is: { businessProfileId, locationId, status: 'OPEN', closedAt: null } },
            items: {
                some: { status: { in: ['NEW', 'PREPARING'] } },
                none: { status: { in: ['READY', 'SERVED'] } },
            },
        };
        const result = await this.prisma.$transaction(async tx => {
            // Tab mutations take the tab first. Keep that order while waiting for
            // a sale, a withdrawal or another cook, then reread the exact ticket.
            const [held] = await tx.$queryRaw`
                SELECT k.id FROM "DineInTab" t JOIN "KitchenOrder" k ON k."dineInTabId" = t.id
                WHERE k.id = ${id} AND k."businessProfileId" = ${businessProfileId}
                AND t."businessProfileId" = k."businessProfileId" AND t.status = 'OPEN'
                AND k."locationId" IS NOT DISTINCT FROM ${locationId}
                AND t."locationId" IS NOT DISTINCT FROM k."locationId" FOR UPDATE OF t, k`;
            if (!held) throw changedTicket();
            const ticket = await tx.kitchenOrder.findFirst({
                where, select: { specialInstructions: true, needsInstructionReview: true },
            });
            if (!ticket) throw changedTicket();
            await lockWorkAuthority(tx, {
                ...authority, businessProfileId, locationId, right: 'restaurant.kitchen.manage', method: 'PATCH',
            });
            if (!acknowledging) requireInstructionsRead(ticket);
            if (acknowledging && !ticket.needsInstructionReview) throw changedTicket();
            const specialInstructions = acknowledging ? ticket.specialInstructions
                : [ticket.specialInstructions?.trim(), note].filter(Boolean).join('\n');
            if (!acknowledging && specialInstructions.length > 500) {
                throw ticketFail('INVALID_INPUT', 'Keep the original instructions and changes within 500 characters.');
            }
            const updatedAt = new Date(Math.max(Date.now(), +reviewed + 1));
            const { count } = await tx.kitchenOrder.updateMany({
                where: { ...where, needsInstructionReview: acknowledging },
                data: acknowledging ? {
                    updatedAt, needsInstructionReview: false,
                    instructionAcknowledgedAt: updatedAt, instructionAcknowledgedById: authority.actor.id,
                } : {
                    updatedAt, specialInstructions, needsInstructionReview: true,
                    instructionChangedAt: updatedAt, instructionChangedById: authority.actor.id,
                    instructionAcknowledgedAt: null, instructionAcknowledgedById: null,
                },
            });
            if (count !== 1) throw changedTicket();
            return { id, updatedAt, specialInstructions, needsInstructionReview: !acknowledging };
        });
        await routing().announce(this.prisma, [id]);
        return result;
    }

    // The board counts from sentAt, while a cook estimates time remaining.
    // Keep one clock for the board and floor, including on overdue tickets.
    async reviseEstimate(id, businessProfileId, input, authority) {
        const { locationId, expectedUpdatedAt, minutesFromNow } = input || {};
        if (!Number.isInteger(minutesFromNow) || minutesFromNow < 1 || minutesFromNow > 180) {
            throw ticketFail('INVALID_INPUT', 'Choose a whole number of minutes from 1 to 180.');
        }
        if (!id || !businessProfileId || (locationId !== null &&
            (typeof locationId !== 'string' || !locationId.trim() || locationId.length > 64))) {
            throw ticketFail('INVALID_INPUT', 'Check the kitchen and ticket.');
        }
        const reviewed = new Date(typeof expectedUpdatedAt === 'string' ? expectedUpdatedAt : NaN);
        if (!Number.isFinite(+reviewed) || reviewed.toISOString() !== expectedUpdatedAt) {
            throw ticketFail('INVALID_INPUT', 'Refresh the ticket before changing its estimate.');
        }
        const where = {
            id, businessProfileId, locationId, updatedAt: reviewed,
            status: { in: ['NEW', 'PREPARING'] },
            dineInTab: { is: { businessProfileId, locationId, status: 'OPEN' } },
        };
        const changed = () => ticketFail('TICKET_CHANGED', 'Check the latest ticket and try again.', 409);
        const { prepTimeMinutes, updatedAt } = await this.prisma.$transaction(async tx => {
            const [held] = await tx.$queryRaw`
                SELECT id FROM "KitchenOrder" WHERE id = ${id} AND "businessProfileId" = ${businessProfileId}
                AND "locationId" IS NOT DISTINCT FROM ${locationId} FOR UPDATE`;
            if (!held) throw changed();
            const ticket = await tx.kitchenOrder.findFirst({ where, select: { sentAt: true, needsInstructionReview: true } });
            if (!ticket) throw changed();
            requireInstructionsRead(ticket);
            await lockWorkAuthority(tx, {
                ...authority, businessProfileId, locationId, right: 'restaurant.kitchen.manage', method: 'PATCH',
            });
            const now = Date.now();
            if (ticket.sentAt > now) throw changed();
            // Count from the end of the wait, rounding up to the next prep minute.
            const data = {
                prepTimeMinutes: Math.ceil((now - ticket.sentAt) / 60000) + minutesFromNow,
                updatedAt: new Date(Math.max(now, +reviewed + 1)),
            };
            const saved = await tx.kitchenOrder.updateMany({ where: { ...where, sentAt: ticket.sentAt, needsInstructionReview: false }, data });
            if (saved.count !== 1) throw changed();
            return data;
        });
        await routing().announce(this.prisma, [id]);
        await require('../dineInWaiterBuzz').estimateChanged(this.prisma, {
            id, businessProfileId, locationId, updatedAt,
        });
        return { id, prepTimeMinutes, updatedAt };
    }

    // The board shows every live ticket: waiting for a waiter (PENDING),
    // queued on hold (HELD), in the kitchen (NEW, PREPARING) and on the pass
    // (READY). ?status= narrows it to one of them.
    async getKDSBoard(businessProfileId, { locationId, status, since, limit } = {}) {
        const { ACTIVE_STATUSES, DEFAULT_STATION } = routing();
        if (status != null && status !== '' && !['PENDING', 'HELD', 'NEW', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'].includes(status)) {
            throw ticketFail('INVALID_INPUT', 'Unknown kitchen status: ' + status);
        }
        const where = {
            businessProfileId,
            status: status || { in: [...ACTIVE_STATUSES] },
        };
        // Nobody cooks for an order that was called off.
        if (!status) where.NOT = { businessOrder: { is: { status: { in: ['CANCELLED', 'REFUNDED'] } } } };
        // One branch's kitchen. A ticket of no branch (a delivery for a business
        // with several) shows in each, so no food is overlooked.
        if (locationId != null && locationId !== '' &&
            (typeof locationId !== 'string' || !locationId.trim() || locationId.length > 64)) {
            throw ticketFail('INVALID_INPUT', 'Check the ticket branch.');
        }
        if (locationId) where.OR = [{ locationId }, { locationId: null }];

        // ?since= (a timestamp) and ?limit= (1..200) trim a long list, mostly
        // for ?status=SERVED, which otherwise holds every ticket ever handed
        // over. A served list is newest handed-over first.
        const served = status === 'SERVED';
        let take;
        if (since != null && since !== '') {
            const from = new Date(since);
            if (Number.isNaN(from.getTime())) throw ticketFail('INVALID_INPUT', 'since must be a date and time.');
            where[served ? 'servedAt' : 'sentAt'] = { gte: from };
        }
        if (limit != null && limit !== '') {
            const n = Number(limit);
            if (!Number.isInteger(n) || n < 1 || n > 200) throw ticketFail('INVALID_INPUT', 'limit must be a whole number from 1 to 200.');
            take = n;
        }

        const orders = await this.prisma.kitchenOrder.findMany({
            where,
            orderBy: served ? [{ servedAt: { sort: 'desc', nulls: 'last' } }, { ticketNumber: 'desc' }] : { ticketNumber: 'asc' },
            ...(take ? { take } : {}),
            include: {
                items: { include: { product: { select: { preparationMins: true } } } },
                businessOrder: { select: KDS_ORDER_SELECT },
                dineInTab: { select: KDS_TAB_SELECT },
            },
        });

        // The ticket's own target time. A ticket with no prepTimeMinutes takes
        // the slowest dish's preparationMins; with neither it stays null (the
        // rail then shows the age alone). Stored values are never overwritten.
        for (const order of orders) {
            const dishMins = (order.items || [])
                .map((i) => i.product && i.product.preparationMins)
                .filter((m) => Number.isInteger(m) && m > 0);
            order.targetPrepMinutes = order.prepTimeMinutes != null
                ? order.prepTimeMinutes
                : (dishMins.length ? Math.max(...dishMins) : null);
            for (const i of order.items || []) delete i.product;
        }

        if (!served) {
            orders.sort((a, b) => {
                if (a.isRush && !b.isRush) return -1;
                if (!a.isRush && b.isRush) return 1;
                return a.ticketNumber - b.ticketNumber;
            });
        }

        const byStation = {};
        orders.forEach(order => {
            // r32: KitchenOrder's item relation is `items` (KitchenOrderItem
            // rows). The legacy `orderItems` reads returned nothing, so the
            // station projection was permanently empty.
            const items = order.items || [];
            items.forEach(item => {
                const itemStation = item.station || order.station || 'HOT';
                if (!byStation[itemStation]) byStation[itemStation] = [];
                if (!byStation[itemStation].find(o => o.id === order.id)) {
                    byStation[itemStation].push({
                        ...order,
                        stationItems: items.filter(i => (i.station || order.station) === itemStation),
                    });
                }
            });
        });

        const counts = { PENDING: 0, HELD: 0, NEW: 0, PREPARING: 0, READY: 0 };
        for (const o of orders) if (counts[o.status] != null) counts[o.status] += 1;
        const sectionStations = await this.prisma.catalogSection.findMany({
            where: { businessProfileId, station: { not: null } },
            select: { station: true },
        });
        const stations = [...new Set([
            DEFAULT_STATION,
            ...sectionStations.map((row) => row.station),
            ...orders.flatMap((o) => (o.items || []).map((i) => i.station || o.station)).filter(Boolean),
        ])].sort();

        return {
            allOrders: orders,
            byStation,
            totalActive: orders.length,
            rushCount: orders.filter(o => o.isRush).length,
            counts,
            stations,
        };
    }

    // KDS bump bar — business scope is mandatory for portal callers.
    // r32: canonical forward-only kitchen order progression. Re-submitting
    // the CURRENT status is an idempotent no-op; skipping states, jumping
    // backwards, or unknown values are refused.
    static ORDER_FLOW = ['NEW', 'PREPARING', 'READY', 'SERVED'];

    async updateOrderStatus(orderId, status, businessProfileId, review) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const FLOW = RestaurantOpsService.ORDER_FLOW;
        if (!FLOW.includes(status)) throw new Error('Invalid kitchen order status: ' + status);

        const key = ticketKey(orderId, businessProfileId, review);
        const order = await this.prisma.kitchenOrder.findFirst({ where: key });
        if (!order) throw new Error('Kitchen order not found.');
        requireInstructionsRead(order);
        if (order.status === 'PENDING' || order.status === 'HELD') {
            throw ticketFail('TICKET_NOT_IN_KITCHEN', order.status === 'PENDING'
                ? 'This ticket is waiting for a waiter to confirm it.'
                : 'This ticket is queued while the kitchen is on hold. Release it first.', 409);
        }

        const replay = order.status === status;
        if (!replay) checkTicketReview(order, review);
        const currentIdx = FLOW.indexOf(order.status);
        const nextIdx = FLOW.indexOf(status);
        if (!replay && (currentIdx === -1 || nextIdx !== currentIdx + 1)) {
            throw new Error(`Invalid status transition ${order.status} → ${status}.`);
        }

        const updated = await this.prisma.$transaction(async tx => {
            // A READY replay can still reconcile a linked order. Check access
            // even when this ticket needs no further status change.
            await lockKitchenAction(tx, key, review);
            if (!replay) {
                const updates = { status };
                if (status === 'PREPARING' && !order.startedAt) updates.startedAt = new Date();
                if (status === 'READY') updates.readyAt = new Date();
                if (status === 'SERVED') updates.servedAt = new Date();
                const moved = await tx.kitchenOrder.updateMany({
                    where: { ...key, status: order.status, updatedAt: order.updatedAt, employeeId: order.employeeId, needsInstructionReview: false },
                    data: updates,
                });
                if (moved.count !== 1) throw changedTicket();
            }
            const saved = await tx.kitchenOrder.findUnique({
                where: { ...key, status, needsInstructionReview: false },
                include: { businessOrder: { select: replay ? KDS_ORDER_SELECT : KDS_ORDER_SELECT_WITH_PHONE } },
            });
            if (!saved) throw changedTicket();
            return saved;
        });
        if (!replay) await routing().announce(this.prisma, [orderId]);
        if (status === 'READY') await this._orderIsCooked(updated);
        if (replay) return updated;

        if (status === 'READY') {
            const messagingChannelsService = require('../messagingChannels');
            const customerPhone = updated.businessOrder?.customer?.phoneNumber;
            if (customerPhone) {
                messagingChannelsService.notifyOrderReady(
                    updated.businessProfileId,
                    customerPhone,
                    updated.businessOrder?.orderRef || updated.ticketNumber.toString(),
                ).catch(err => logger.error('[MessagingChannels] Error:', err));
            }
        }

        return withoutCustomerPhone(updated);
    }

    // The order this ticket cooks, if any, is ready with it.
    async _orderIsCooked(ticket) {
        if (ticket?.businessOrderId) await require('../shopFulfilmentService').kitchenReady(this.prisma, ticket.businessOrderId);
    }

    // r32 audit item D — CANONICAL ITEM IDENTIFIER CONTRACT.
    // The live Business Portal sends `itemId` (a KitchenOrderItem row id);
    // the schema models items as real rows, so a durable row id is the
    // canonical mutation key — NOT a positional index (indices reorder and
    // race). The item is resolved THROUGH its tenant-scoped parent order:
    // a foreign item id can never be addressed.
    // Status follows the same forward-only FLOW as the order; re-submitting
    // the current item status is an idempotent no-op. The item write and the
    // derived parent-order status recompute are ONE transaction.
    // r32: bump (advance one step along the canonical FLOW). The pre-read is
    // tenant-scoped: a foreign order id is refused before any state is
    // observed or mutated. A SERVED order stays SERVED (idempotent).
    async bumpOrderStatus(orderId, businessProfileId, review) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const FLOW = RestaurantOpsService.ORDER_FLOW;
        const order = await this.prisma.kitchenOrder.findFirst({
            where: ticketKey(orderId, businessProfileId, review),
            select: { id: true, status: true },
        });
        if (!order) throw new Error('Kitchen order not found.');
        if (order.status === 'PENDING' || order.status === 'HELD') {
            throw ticketFail('TICKET_NOT_IN_KITCHEN', order.status === 'PENDING'
                ? 'This ticket is waiting for a waiter to confirm it.'
                : 'This ticket is queued while the kitchen is on hold. Release it first.', 409);
        }
        const currentIdx = FLOW.indexOf(order.status);
        if (review?.expectedStatus !== undefined && review.expectedStatus !== order.status) throw changedTicket();
        const nextStatus = currentIdx >= 0 && currentIdx < FLOW.length - 1 ? FLOW[currentIdx + 1] : order.status;
        return this.updateOrderStatus(orderId, nextStatus, businessProfileId, review);
    }

    async updateItemStatus(orderId, itemId, status, businessProfileId, review) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (!itemId || typeof itemId !== 'string') throw new Error('A kitchen item id is required.');
        const FLOW = RestaurantOpsService.ORDER_FLOW;
        if (!FLOW.includes(status)) throw new Error('Invalid kitchen item status: ' + status);

        const key = ticketKey(orderId, businessProfileId, review);
        const order = await this.prisma.kitchenOrder.findFirst({
            where: key,
            select: { id: true, status: true },
        });
        if (!order) throw new Error('Order not found.');
        if (order.status === 'PENDING' || order.status === 'HELD' || order.status === 'CANCELLED') {
            throw ticketFail('TICKET_NOT_IN_KITCHEN', 'This ticket is not in the kitchen.', 409);
        }

        const item = await this.prisma.kitchenOrderItem.findFirst({
            where: { id: itemId, kitchenOrderId: orderId },
            select: { id: true, status: true },
        });
        if (!item) throw new Error('Kitchen item not found.');

        // Idempotent re-submit: no-op unless the parent order derives a new
        // aggregate status below.
        if (item.status !== status) {
            const currentIdx = FLOW.indexOf(item.status);
            const nextIdx = FLOW.indexOf(status);
            if (currentIdx === -1 || nextIdx !== currentIdx + 1) {
                throw new Error(`Invalid item status transition ${item.status} → ${status}.`);
            }
        }

        // Serializable so concurrent item mutations cannot each observe a
        // partial item set and lose the parent recompute: the last writer
        // always re-reads ALL items and converges the parent status.
        let result;
        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                const saved = await this.prisma.$transaction(async (tx) => {
                    await lockKitchenAction(tx, key, review);
                    // Retry the decision, not just the write. A waiter may
                    // have held the ticket or withdrawn a line since the
                    // first read, or another station may be further along.
                    const parentNow = await tx.kitchenOrder.findUnique({
                        where: key, select: {
                            status: true, employeeId: true, updatedAt: true,
                            dineInTabId: true, needsInstructionReview: true,
                        },
                    });
                    if (!parentNow || !FLOW.includes(parentNow.status)) throw changedTicket();
                    requireInstructionsRead(parentNow);
                    const current = await tx.kitchenOrderItem.findFirst({
                        where: { id: itemId, kitchenOrderId: orderId }, select: { status: true },
                    });
                    if (!current) throw changedTicket();
                    if (current.status !== status) {
                        checkTicketReview(parentNow, review);
                        if (current.status !== item.status) throw changedTicket();
                        await tx.kitchenOrderItem.update({
                            where: { id: itemId, kitchenOrderId: orderId, status: current.status },
                            data: { status, bumpedAt: status === 'SERVED' ? new Date() : undefined },
                        });
                    }

                    // Recompute the parent order status from ALL its item rows.
                    // A line the kitchen ran out of (CANCELLED) no longer
                    // holds the ticket back.
                    const items = (await tx.kitchenOrderItem.findMany({
                        where: { kitchenOrderId: orderId },
                        select: { status: true },
                    })).filter((i) => i.status !== 'CANCELLED');
                    const allServed = items.length > 0 && items.every(i => i.status === 'SERVED');
                    const allReady = items.length > 0 && items.every(i => i.status === 'READY' || i.status === 'SERVED');

                    const updates = {};
                    if (allServed) { updates.status = 'SERVED'; updates.servedAt = new Date(); }
                    else if (allReady) { updates.status = 'READY'; updates.readyAt = new Date(); }

                    // The parent may already have advanced past the derived
                    // status (e.g. a chef bumped the whole ticket): only move
                    // it FORWARD, never backwards, and skip equal states.
                    const promote = updates.status && FLOW.indexOf(updates.status) > FLOW.indexOf(parentNow.status);
                    // A line can change without moving the entire ticket. In
                    // dine-in that still invalidates the version another cook
                    // reviewed. Writing the parent in this transaction makes a
                    // concurrent amendment and item change mutually exclusive.
                    if (parentNow.dineInTabId && (current.status !== status || promote)) {
                        await tx.kitchenOrder.update({
                            where: {
                                ...key, status: parentNow.status, updatedAt: parentNow.updatedAt,
                                needsInstructionReview: false,
                            },
                            data: {
                                ...(promote ? updates : {}),
                                updatedAt: new Date(Math.max(Date.now(), +parentNow.updatedAt + 1)),
                            },
                        });
                    } else if (promote) {
                        await tx.kitchenOrder.update({ where: { ...key, status: parentNow.status }, data: updates });
                    }

                    return tx.kitchenOrder.findUnique({ where: key, include: { items: true } });
                }, { isolationLevel: 'Serializable' });
                result = saved;
                break;
            } catch (error) {
                if (error.code === 'P2025') throw changedTicket();
                if (!isSerializableConflict(error)) throw error;
                if (attempt === SERIALIZABLE_RETRY_LIMIT - 1) throw changedTicket();
                await waitForRetry(attempt);
            }
        }
        if (!result) throw changedTicket();
        await routing().announce(this.prisma, [orderId]);
        if (['READY', 'SERVED'].includes(result.status)) await this._orderIsCooked(result);
        return result;
    }

    async assignChef(orderId, employeeId, businessProfileId, review) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (typeof employeeId !== 'string' || !employeeId.trim()) {
            throw ticketFail('INVALID_INPUT', 'An employee id is required.');
        }
        const key = ticketKey(orderId, businessProfileId, review);
        let updated;
        try {
            updated = await this.prisma.$transaction(async (tx) => {
                await lockKitchenAction(tx, key, review);
                if (review?.authority !== undefined) {
                    // A manager and the receiving cook may lose different
                    // grants. Hold the recipient's role through the handoff.
                    const [recipient] = await tx.$queryRaw`
                        SELECT id FROM "BusinessEmployee" WHERE id = ${employeeId}
                        AND "businessProfileId" = ${businessProfileId} AND status = 'ACTIVE' FOR UPDATE`;
                    if (!recipient) throw new Error('Employee not found.');
                    await lockAssignedRoles(tx, employeeId);
                }
                const employee = await tx.businessEmployee.findFirst({
                    where: { id: employeeId, businessProfileId, status: 'ACTIVE' },
                    select: {
                        id: true, role: true, businessProfileId: true, permissions: true,
                        roleAssignments: { include: { role: true } },
                    },
                });
                if (!employee) throw new Error('Employee not found.');
                if (employee.role !== 'CHEF' && employee.role !== 'MANAGER') {
                    throw new Error('Only chefs or managers can be assigned to orders.');
                }
                const order = await tx.kitchenOrder.findFirst({
                    where: key,
                    select: { id: true, status: true, startedAt: true, locationId: true, employeeId: true, updatedAt: true, needsInstructionReview: true },
                });
                if (!order) throw new Error('Kitchen order not found.');
                requireInstructionsRead(order);
                if (order.status === 'PENDING' || order.status === 'HELD') {
                    throw ticketFail('TICKET_NOT_IN_KITCHEN', 'Confirm or release this ticket before assigning a chef.', 409);
                }
                if (employee.roleAssignments?.length) {
                    const rights = employeeRights(employee, new Date(), { strictAssignments: true });
                    if (rights.source !== 'assignments' || !scopeOf(rights).can('restaurant.kitchen.manage', order.locationId)) {
                        throw ticketFail('CHEF_NOT_AT_OUTLET', 'Choose a chef who works at this kitchen.', 403);
                    }
                }
                checkTicketReview(order, review);
                // Only assigning a NEW ticket starts cooking. Historical
                // reassignment preserves every timing field and status.
                const data = { employeeId };
                if (order.status === 'NEW') {
                    data.status = 'PREPARING';
                    if (!order.startedAt) data.startedAt = new Date();
                }
                return tx.kitchenOrder.update({
                    where: {
                        ...key, status: order.status, locationId: order.locationId,
                        employeeId: order.employeeId, updatedAt: order.updatedAt, needsInstructionReview: false,
                    },
                    data,
                });
            }, { isolationLevel: 'Serializable' });
        } catch (error) {
            // Never replay an assignment against a newly advanced ticket.
            if (error.code === 'P2025' || isSerializableConflict(error)) throw changedTicket();
            throw error;
        }
        await routing().announce(this.prisma, [orderId]);
        return updated;
    }

    async getKDSStats(businessProfileId, { startDate, endDate } = {}) {
        const where = { businessProfileId };
        if (startDate && endDate) {
            where.sentAt = { gte: new Date(startDate), lte: new Date(endDate) };
        }

        const orders = await this.prisma.kitchenOrder.findMany({ where });
        const total = orders.length;
        const avgPrepTime = orders
            .filter(o => o.readyAt && o.sentAt)
            .reduce((sum, o) => sum + ((new Date(o.readyAt) - new Date(o.sentAt)) / (1000 * 60)), 0)
            / (orders.filter(o => o.readyAt && o.sentAt).length || 1);

        return {
            totalOrders: total,
            newCount: orders.filter(o => o.status === 'NEW').length,
            preparingCount: orders.filter(o => o.status === 'PREPARING').length,
            readyCount: orders.filter(o => o.status === 'READY').length,
            servedCount: orders.filter(o => o.status === 'SERVED').length,
            cancelledCount: orders.filter(o => o.status === 'CANCELLED').length,
            rushCount: orders.filter(o => o.isRush).length,
            avgPrepTimeMinutes: Math.round(avgPrepTime * 10) / 10,
        };
    }

    // ═══ TABLE MANAGEMENT ═════════════════════════════════════════════════════

    async getTableFloor(businessProfileId, { locationId } = {}) {
        const tables = await this.prisma.businessTable.findMany({
            where: {
                isActive: true,
                location: { businessProfileId, ...(locationId ? { id: locationId } : {}) },
            },
            include: {
                dineInTabs: {
                    where: { status: notOver() },
                    include: { items: true, customer: { select: { username: true, displayName: true } } },
                    orderBy: { openedAt: 'desc' },
                },
            },
            orderBy: { label: 'asc' },
        });

        return tables.map(table => {
            const activeTab = table.dineInTabs?.[0] || null;
            return {
                id: table.id,
                label: table.label,
                locationId: table.locationId,
                isActive: table.isActive,
                metadata: table.metadata,
                // Whether a QR code has been issued for the table (the token
                // itself comes only from GET /restaurant/tables/:id/qr).
                hasQrCode: Boolean(table.scanToken),
                status: shownStatus(table, activeTab),
                needsCleaning: Boolean(table.needsCleaningAt),
                needsCleaningSince: table.needsCleaningAt || null,
                dineInTabs: table.dineInTabs || [],
                currentTab: activeTab ? {
                    id: activeTab.id,
                    status: activeTab.status,
                    customerName: personName(activeTab.customer) || activeTab.guestLabel || 'Walk-in',
                    walkIn: activeTab.customerId == null,
                    itemCount: activeTab.items.length,
                    // In the tab's own currency: a cedi tab's lines are in the
                    // cedi columns (its USDC columns are zero), summed exactly.
                    currency: activeTab.currency || null,
                    totalAmount: Number(activeTab.items.reduce((sum, i) => sum.plus(
                        activeTab.currency === 'GHS'
                            ? new Prisma.Decimal(String(i.lineTotalGhs ?? 0))
                            : new Prisma.Decimal(String(i.unitPriceUsdc ?? 0)).times(i.quantity ?? 0),
                    ), new Prisma.Decimal(0)).toFixed(activeTab.currency === 'GHS' ? 2 : 8)),
                    openedAt: activeTab.openedAt,
                    durationMinutes: Math.round((new Date() - new Date(activeTab.openedAt)) / (1000 * 60)),
                } : null,
            };
        });
    }

    // ═══ MENU ENGINEERING ═════════════════════════════════════════════════════

    // `until: 'TODAY'` brings it back by itself (services/soldOutService.js).
    async toggleItem86({ businessProfileId, productId, is86ed, until }) {
        return require('../soldOutService').setSoldOut(this.prisma, { businessProfileId, productId, is86ed, until });
    }

    async get86edItems(businessProfileId) {
        await require('../soldOutService').putBackDue(this.prisma, { businessProfileId });
        return this.prisma.businessProduct.findMany({
            where: { businessProfileId, isAvailable: false },
        });
    }

    async updateTableStatus(tableId, businessProfileId, status) {
        const valid = ['AVAILABLE', 'OCCUPIED', 'RESERVED', 'DIRTY', 'CLEANING'];
        if (!valid.includes(status)) {
            throw new Error(`Invalid table status: ${status}`);
        }
        return this.prisma.restaurantTable.update({
            where: { id: tableId, businessProfileId },
            data: { status },
        });
    }
}

module.exports = { RestaurantOpsService };
