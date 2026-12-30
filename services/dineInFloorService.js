// services/dineInFloorService.js
// =============================================================================
// The waiter's floor (2026-12-08): what a waiter's phone shows and does.
//
// A waiter holds restaurant.floor.serve (or restaurant.dinein.manage, which
// already covered running tabs). The floor is every open table of the
// waiter's business: their own tables first (DineInTab.waiterUserId), then
// the tables nobody has taken, then the rest. For each table it says what
// needs the waiter: dishes waiting for their confirmation (PENDING tickets),
// dishes ready on the pass (READY), the guests asking for the bill.
//
// Assigning: a waiter takes a free table for themselves (claim) or gives it
// back (release). Someone holding restaurant.floor.assign (the owner, managers
// and whoever the owner delegates it to) gives any table to any waiter, or
// takes it from one. Every move is a single conditional UPDATE, so two
// waiters taking the same table at once leave it with exactly one of them.
//
// Money is cedis: a cedi tab's running total is the sum of its lines
// (pesewas, exact). A legacy USDC tab answers totalGhs null (unknown), never 0
// and never a USDC figure: a merchant never sees USDC.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const kitchenRouting = require('./businessOS/kitchenRoutingService');
const { RestaurantOpsService } = require('./businessOS/restaurantOpsService');
const billRequests = require('./dineInBillRequestService');
const { estimateFor } = require('./floorAttention');
const saleTax = require('./businessOS/saleTax');
const live = require('../src/sockets/liveChannels');
const logger = require('../src/config/logger');
const { personName } = require('./names/personName');

const WAITER_RIGHTS = Object.freeze(['restaurant.floor.serve', 'restaurant.dinein.manage']);
const ASSIGN_RIGHT = 'restaurant.floor.assign';
const FLOOR_TAB_STATUSES = Object.freeze(['OPEN', 'FINALIZED']);
const ACTIVE_TICKET = Object.freeze(['PENDING', 'HELD', 'NEW', 'PREPARING', 'READY']);
const MAX_TABLES = 200;

const fail = (code, message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { code, statusCode, ...extra });
const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64;
const holdsAny = (permissions, keys) => (permissions || []).includes('*') || keys.some((k) => (permissions || []).includes(k));

const canServe = (permissions) => holdsAny(permissions, WAITER_RIGHTS);
const canAssign = (permissions) => holdsAny(permissions, [ASSIGN_RIGHT]);

// Exact cedis from Decimal-ish values, through integer pesewas.
function toPesewas(value) {
    if (value == null) return null;
    const n = Number(String(value));
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100);
}
const pesewasToGhs = (p) => (p == null ? null : (p / 100).toFixed(2));

function runningTotalGhs(tab) {
    if (tab.currency !== 'GHS') return null;
    let total = 0;
    for (const item of tab.items || []) {
        const p = toPesewas(item.lineTotalGhs);
        if (p == null) return null; // a line without a cedi amount: unknown, never 0
        total += p;
    }
    return pesewasToGhs(total);
}

const TAB_SELECT = Object.freeze({
    id: true,
    businessProfileId: true,
    locationId: true,
    tableId: true,
    status: true,
    openedAt: true,
    openedVia: true,
    guestLabel: true,
    currency: true,
    waiterUserId: true,
    waiterAssignedAt: true,
    partySize: true,
    customer: { select: { id: true, username: true, displayName: true } },
    table: { select: { id: true, label: true } },
    items: {
        select: { id: true, name: true, quantity: true, productId: true, lineTotalGhs: true, addedAt: true, note: true, options: true },
        orderBy: { addedAt: 'asc' },
    },
    kitchenOrders: {
        select: {
            id: true, status: true, ticketNumber: true, station: true, sentAt: true, readyAt: true, createdAt: true, courseHeldAt: true,
            locationId: true, prepTimeMinutes: true,
            items: { select: { id: true, name: true, quantity: true, status: true, dineInTabItemId: true }, orderBy: { createdAt: 'asc' } },
        },
        orderBy: { createdAt: 'asc' },
    },
    _count: { select: { guests: { where: { status: 'ACTIVE' } } } },
});

async function usernames(prisma, ids) {
    const list = [...new Set(ids.filter((id) => id != null))];
    if (!list.length) return new Map();
    const rows = await prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, username: true, displayName: true } });
    return new Map(rows.map((u) => [u.id, personName(u)]));
}

function tableView(tab, { userId, names }) {
    const lines = kitchenRouting.lineKitchenStates(tab.items, tab.kitchenOrders);
    const prices = new Map((tab.items || []).map((i) => [i.id, i]));
    // Dishes a waiter holds back for a later course.
    const heldSince = new Map();
    const estimates = new Map();
    for (const t of tab.kitchenOrders || []) {
        if (t.status === 'HELD' && t.courseHeldAt) for (const i of t.items || []) if (i.dineInTabItemId) heldSince.set(i.dineInTabItemId, t.courseHeldAt);
        if (tab.waiterUserId !== userId || !['NEW', 'PREPARING'].includes(t.status)) continue;
        const by = estimateFor(tab, t);
        for (const item of t.items || []) {
            const id = item.dineInTabItemId;
            if (!id || ['READY', 'SERVED', 'CANCELLED'].includes(item.status)) continue;
            // A split line has an estimate only when every unfinished part
            // has one. The last part determines when the line is complete.
            const previous = estimates.get(id);
            if (!by || previous === undefined || (previous && by > previous)) estimates.set(id, by);
        }
    }
    const tickets = (tab.kitchenOrders || []).filter((t) => ACTIVE_TICKET.includes(t.status)).map((t) => ({
        id: t.id,
        status: t.status,
        ticketNumber: t.ticketNumber,
        station: t.station,
        sentAt: t.sentAt,
        readyAt: t.readyAt,
        heldForCourseAt: t.courseHeldAt || null,
        items: (t.items || []).filter((i) => i.status !== 'CANCELLED'),
    }));
    const readyItems = [];
    for (const t of tickets) {
        for (const i of t.items) {
            const itemReady = i.status === 'READY' || (t.status === 'READY' && i.status !== 'SERVED');
            if (itemReady) readyItems.push({ orderId: t.id, itemId: i.id, tabItemId: i.dineInTabItemId, name: i.name, quantity: i.quantity });
        }
    }
    const awaiting = tickets.filter((t) => t.status === 'PENDING');
    return {
        tabId: tab.id,
        status: tab.status,
        locationId: tab.locationId,
        table: tab.table ? { id: tab.table.id, label: tab.table.label } : null,
        guestLabel: tab.guestLabel,
        walkIn: tab.customer == null,
        customer: tab.customer ? { id: tab.customer.id, username: tab.customer.username, displayName: tab.customer.displayName ?? null } : null,
        guestCount: Number.isInteger(tab.partySize) && tab.partySize > 0
            ? tab.partySize
            : (tab.customer ? 1 : 0) + (tab._count?.guests || 0),
        partySize: Number.isInteger(tab.partySize) ? tab.partySize : null,
        openedAt: tab.openedAt,
        openedVia: tab.openedVia,
        billRequestedAt: tab.billRequestedAt || null,
        currency: tab.currency === 'GHS' ? 'GHS' : null,
        totalGhs: runningTotalGhs(tab),
        waiter: tab.waiterUserId != null ? { id: tab.waiterUserId, username: names.get(tab.waiterUserId) || null } : null,
        waiterAssignedAt: tab.waiterAssignedAt,
        mine: tab.waiterUserId != null && tab.waiterUserId === userId,
        lines: lines.map((l) => ({
            ...l,
            note: prices.get(l.tabItemId)?.note || null,
            options: prices.get(l.tabItemId)?.options || [],
            heldAt: heldSince.get(l.tabItemId) || null,
            estimatedReadyAt: ['SENT', 'PREPARING'].includes(l.kitchenState) ? estimates.get(l.tabItemId) || null : null,
            lineTotalGhs: tab.currency === 'GHS' ? pesewasToGhs(toPesewas(prices.get(l.tabItemId)?.lineTotalGhs)) : null,
        })),
        tickets,
        awaitingConfirmation: awaiting.reduce((n, t) => n + t.items.reduce((m, i) => m + (i.quantity || 0), 0), 0),
        readyItems,
        counts: {
            awaitingConfirmation: awaiting.length,
            ready: readyItems.length,
            inKitchen: tickets.filter((t) => ['HELD', 'NEW', 'PREPARING'].includes(t.status)).length,
        },
    };
}

const attention = (t) => (t.readyItems.length ? 3 : 0) + (t.counts.awaitingConfirmation ? 2 : 0) + (t.billRequestedAt ? 1 : 0);

// The floor: { me, canAssign, tables, freeTables, waiters? }.
async function readFloor(prisma, { businessProfileId, userId, permissions, locationId = null }) {
    if (locationId != null && locationId !== '' && !isId(locationId)) throw fail('INVALID_INPUT', 'locationId is not valid.');
    const where = { businessProfileId, status: { in: [...FLOOR_TAB_STATUSES] } };
    // One branch's tables. A bill opened without a branch shows in each.
    if (locationId) where.OR = [{ locationId }, { locationId: null }];
    const rows = await prisma.dineInTab.findMany({ where, select: TAB_SELECT, orderBy: { openedAt: 'asc' }, take: MAX_TABLES });
    const marked = await billRequests.withBillRequests(prisma, rows);
    const names = await usernames(prisma, marked.map((t) => t.waiterUserId));
    const tables = marked.map((t) => tableView(t, { userId, names }));
    // Mine first, then nobody's, then the others; within each, what needs a
    // waiter first, then the oldest table.
    const group = (t) => (t.mine ? 0 : t.waiter == null ? 1 : 2);
    tables.sort((a, b) => group(a) - group(b) || attention(b) - attention(a) || new Date(a.openedAt) - new Date(b.openedAt));

    // Tables with no open tab, where a waiter can seat guests.
    const busy = new Set(marked.map((t) => t.tableId).filter(Boolean));
    const tableWhere = { isActive: true, location: { businessProfileId, isActive: true } };
    if (locationId) tableWhere.locationId = locationId;
    const allTables = await prisma.businessTable.findMany({
        where: tableWhere,
        select: { id: true, label: true, locationId: true, metadata: true, needsCleaningAt: true },
        orderBy: { label: 'asc' },
        take: MAX_TABLES,
    });
    const freeTables = allTables.filter((t) => !busy.has(t.id)).map((t) => ({
        id: t.id,
        label: t.label,
        locationId: t.locationId,
        seats: Number.isInteger(t.metadata?.seats) ? t.metadata.seats : null,
        // A mark only: guests can be seated here, and seating them clears it.
        needsCleaning: Boolean(t.needsCleaningAt),
    }));

    // Every branch by name, whichever one was asked for, so a phone can choose.
    const branches = await prisma.businessLocation.findMany({
        where: { businessProfileId, isActive: true }, select: { id: true, label: true }, orderBy: { label: 'asc' },
    });
    const out = { me: { userId }, canAssign: canAssign(permissions), tables, freeTables, branches };
    if (out.canAssign) out.waiters = await listWaiters(prisma, businessProfileId);
    return out;
}

// Who can be given a table: the owner and every active employee whose own
// rights include waiting tables.
async function listWaiters(prisma, businessProfileId) {
    const { normalizePermissions } = require('../config/permissionTemplates');
    const [bp, staff] = await Promise.all([
        prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { userId: true, user: { select: { id: true, username: true, displayName: true } } } }),
        prisma.businessEmployee.findMany({
            where: { businessProfileId, status: 'ACTIVE' },
            select: { userId: true, role: true, permissions: true, user: { select: { id: true, username: true, displayName: true } } },
        }),
    ]);
    const out = [];
    if (bp?.user) out.push({ id: bp.user.id, username: personName(bp.user), role: 'OWNER' });
    for (const e of staff) {
        if (!e.user || e.userId === bp?.userId) continue;
        if (canServe(normalizePermissions(e.permissions || []))) out.push({ id: e.user.id, username: personName(e.user), role: e.role });
    }
    return out;
}

async function mayWait(prisma, businessProfileId, userId) {
    const { resolvePermissions } = require('../middleware/requirePermission');
    return canServe(await resolvePermissions(prisma, userId, businessProfileId));
}

// What the guest is asked for: the dishes and the restaurant's own tax, by the
// rule the cash close uses, or the invoice's figures once the bill was sent.
// null while a dish has no cedi price.
async function dueOf(prisma, tab) {
    if (tab.invoice?.currency === 'GHS' && tab.invoice.billTotalGhs != null) {
        const due = toPesewas(tab.invoice.billTotalGhs);
        const dishes = toPesewas(tab.invoice.subtotalGhs);
        return { taxGhs: dishes == null ? null : pesewasToGhs(due - dishes), dueGhs: pesewasToGhs(due) };
    }
    const dishes = runningTotalGhs(tab);
    if (dishes == null) return null;
    const { taxTotal } = await saleTax.computeDefaultSaleTax(prisma, tab.businessProfileId, new Prisma.Decimal(dishes), 'GHS');
    const tax = toPesewas(taxTotal);
    return { taxGhs: pesewasToGhs(tax), dueGhs: pesewasToGhs(toPesewas(dishes) + tax) };
}

async function readTable(prisma, businessProfileId, tabId, userId) {
    const tab = await prisma.dineInTab.findFirst({
        where: { id: tabId, businessProfileId },
        select: { ...TAB_SELECT, invoice: { select: { currency: true, subtotalGhs: true, billTotalGhs: true } } },
    });
    if (!tab) throw fail('TAB_NOT_FOUND', 'Table not found.', 404);
    const [marked] = await billRequests.withBillRequests(prisma, [tab]);
    const [names, bill] = await Promise.all([usernames(prisma, [marked.waiterUserId]), dueOf(prisma, tab)]);
    return { ...tableView(marked, { userId, names }), bill };
}

function announceFloor(table) {
    try {
        if (!table) return;
        // Everyone on the floor (the kitchen rooms take waiters too) sees who
        // has the table now.
        const bp = table.businessProfileId;
        if (bp) live.emitKitchen(bp, table.locationId, live.EVENTS.FLOOR_TAB_UPDATED, {
            businessProfileId: bp,
            locationId: table.locationId || null,
            tabId: table.tabId,
            waiter: table.waiter,
        });
    } catch (err) {
        logger.warn({ err }, '[floor] announce failed');
    }
}

// Set the waiter of an open tab when `allowed(currentWaiterId)` holds, in one
// conditional UPDATE. Answers the table, or refuses with a typed code.
async function moveWaiter(prisma, { businessProfileId, tabId, toUserId, actorId, onlyFrom }) {
    if (!isId(tabId)) throw fail('TAB_NOT_FOUND', 'Table not found.', 404);
    const where = { id: tabId, businessProfileId, status: { in: [...FLOOR_TAB_STATUSES] } };
    if (onlyFrom !== undefined) where.waiterUserId = onlyFrom;
    const moved = await prisma.dineInTab.updateMany({
        where,
        data: { waiterUserId: toUserId, waiterAssignedAt: toUserId == null ? null : new Date() },
    });
    if (moved.count === 0) {
        const tab = await prisma.dineInTab.findFirst({ where: { id: tabId, businessProfileId }, select: { status: true, waiterUserId: true } });
        if (!tab) throw fail('TAB_NOT_FOUND', 'Table not found.', 404);
        if (!FLOOR_TAB_STATUSES.includes(tab.status)) throw fail('TAB_NOT_OPEN', 'This table\'s tab is closed.', 409);
        const names = await usernames(prisma, [tab.waiterUserId]);
        throw fail('TAB_HAS_WAITER', 'Another waiter has just taken this table.', 409, {
            waiter: tab.waiterUserId != null ? { id: tab.waiterUserId, username: names.get(tab.waiterUserId) || null } : null,
        });
    }
    const table = await readTable(prisma, businessProfileId, tabId, actorId);
    announceFloor({ ...table, businessProfileId });
    return table;
}

// A waiter takes a table nobody has (or already has it: no change).
async function claim(prisma, { businessProfileId, tabId, userId }) {
    try {
        return await moveWaiter(prisma, { businessProfileId, tabId, toUserId: userId, actorId: userId, onlyFrom: null });
    } catch (err) {
        if (err.code === 'TAB_HAS_WAITER' && err.waiter?.id === userId) return readTable(prisma, businessProfileId, tabId, userId);
        throw err;
    }
}

// A waiter gives their own table back.
async function release(prisma, { businessProfileId, tabId, userId }) {
    try {
        return await moveWaiter(prisma, { businessProfileId, tabId, toUserId: null, actorId: userId, onlyFrom: userId });
    } catch (err) {
        if (err.code === 'TAB_HAS_WAITER' && err.waiter == null) return readTable(prisma, businessProfileId, tabId, userId);
        if (err.code === 'TAB_HAS_WAITER') throw fail('NOT_YOUR_TABLE', 'This table is not yours to give back.', 409, { waiter: err.waiter });
        throw err;
    }
}

// restaurant.floor.assign: give the table to a waiter (or to nobody: null).
async function assign(prisma, { businessProfileId, tabId, waiterUserId, expectedWaiterUserId, actorId }) {
    // Null means the manager saw a free table. Only legacy clients omit the field.
    if (expectedWaiterUserId != null && (!Number.isInteger(expectedWaiterUserId) || expectedWaiterUserId <= 0 || expectedWaiterUserId > 2147483647)) {
        throw fail('INVALID_INPUT', 'expectedWaiterUserId must be a user id or null.');
    }
    let target = null;
    if (waiterUserId != null) {
        target = Number(waiterUserId);
        if (!Number.isInteger(target) || target <= 0) throw fail('INVALID_INPUT', 'waiterUserId must be a user id or null.');
        if (!(await mayWait(prisma, businessProfileId, target))) {
            throw fail('NOT_A_WAITER', 'This person does not wait tables here.', 422);
        }
    }
    try {
        return await moveWaiter(prisma, { businessProfileId, tabId, toUserId: target, actorId, onlyFrom: expectedWaiterUserId });
    } catch (err) {
        if (err.code === 'TAB_HAS_WAITER' && expectedWaiterUserId !== undefined) {
            throw fail('TABLE_ASSIGNMENT_CHANGED', 'The waiter changed. Check the table before assigning it again.', 409);
        }
        throw err;
    }
}

const MAX_PARTY = 99;

/** How many people sit at the table (covers). Open tabs only. */
async function setPartySize(prisma, { businessProfileId, tabId, partySize, userId }) {
    if (!Number.isInteger(partySize) || partySize < 1 || partySize > MAX_PARTY) {
        throw fail('INVALID_PARTY_SIZE', `A party is 1 to ${MAX_PARTY} people.`, 422);
    }
    const { count } = await prisma.dineInTab.updateMany({
        where: { id: tabId, businessProfileId, status: 'OPEN' },
        data: { partySize },
    });
    if (count !== 1) {
        const exists = await prisma.dineInTab.findFirst({ where: { id: tabId, businessProfileId }, select: { id: true } });
        if (!exists) throw fail('TAB_NOT_FOUND', 'Table not found.', 404);
        throw fail('TAB_NOT_OPEN', 'This table has been closed.', 409);
    }
    const table = await readTable(prisma, businessProfileId, tabId, userId);
    announceFloor(table);
    return table;
}

async function tabOfBusiness(prisma, businessProfileId, tabId) {
    if (!isId(tabId)) throw fail('TAB_NOT_FOUND', 'Table not found.', 404);
    const tab = await prisma.dineInTab.findFirst({ where: { id: tabId, businessProfileId }, select: { id: true, status: true } });
    if (!tab) throw fail('TAB_NOT_FOUND', 'Table not found.', 404);
    return tab;
}

// Confirm the table's dishes waiting for a waiter (all of them, or the named
// tickets of this table) to the kitchen.
async function confirmToKitchen(prisma, { businessProfileId, tabId, orderIds, actorId }) {
    await tabOfBusiness(prisma, businessProfileId, tabId);
    let ids;
    if (orderIds != null) {
        if (!Array.isArray(orderIds) || !orderIds.length || orderIds.some((id) => !isId(id))) {
            throw fail('INVALID_INPUT', 'orderIds must be a list of ticket ids.');
        }
        const own = await prisma.kitchenOrder.findMany({ where: { id: { in: orderIds }, businessProfileId, dineInTabId: tabId }, select: { id: true } });
        if (own.length !== new Set(orderIds).size) throw fail('TICKET_NOT_ON_TAB', 'A ticket is not on this table.', 404);
        ids = own.map((o) => o.id);
    }
    const result = ids
        ? await kitchenRouting.confirm(prisma, businessProfileId, { orderIds: ids, actorId })
        : await kitchenRouting.confirm(prisma, businessProfileId, { dineInTabId: tabId, actorId });
    return { confirmed: result.movedIds, table: await readTable(prisma, businessProfileId, tabId, actorId) };
}

async function declineTicket(prisma, { businessProfileId, tabId, orderId, actorId }) {
    await tabOfBusiness(prisma, businessProfileId, tabId);
    const own = isId(orderId) && await prisma.kitchenOrder.findFirst({ where: { id: orderId, businessProfileId, dineInTabId: tabId }, select: { id: true } });
    if (!own) throw fail('TICKET_NOT_ON_TAB', 'This ticket is not on this table.', 404);
    await kitchenRouting.decline(prisma, businessProfileId, orderId);
    return { table: await readTable(prisma, businessProfileId, tabId, actorId) };
}

// Mark dishes served. `items` names [{ orderId, itemId }]; none serves every
// dish of the table that is ready on the pass. Only READY dishes move; a dish
// already SERVED is left as it is (a second tap changes nothing).
async function serve(prisma, { businessProfileId, tabId, items, actorId, authority }) {
    await tabOfBusiness(prisma, businessProfileId, tabId);
    const ops = new RestaurantOpsService(prisma);
    const tickets = await prisma.kitchenOrder.findMany({
        where: { businessProfileId, dineInTabId: tabId, status: { in: ['NEW', 'PREPARING', 'READY', 'SERVED'] } },
        select: { id: true, status: true, items: { select: { id: true, status: true } } },
    });
    const byId = new Map(tickets.map((t) => [t.id, t]));
    let wanted;
    if (items != null) {
        if (!Array.isArray(items) || !items.length) throw fail('INVALID_INPUT', 'items must be a list of { orderId, itemId }.');
        wanted = items.map((x) => ({ orderId: x?.orderId, itemId: x?.itemId }));
        for (const w of wanted) {
            const t = byId.get(w.orderId);
            if (!t || !t.items.some((i) => i.id === w.itemId)) throw fail('TICKET_NOT_ON_TAB', 'A dish is not on this table.', 404);
        }
    } else {
        wanted = [];
        for (const t of tickets) {
            for (const i of t.items) {
                if (i.status === 'READY' || (t.status === 'READY' && i.status !== 'SERVED' && i.status !== 'CANCELLED')) wanted.push({ orderId: t.id, itemId: i.id });
            }
        }
        if (!wanted.length) throw fail('NOTHING_READY', 'Nothing on this table is ready on the pass.', 409);
    }
    const served = [];
    const notReady = [];
    for (const w of wanted) {
        const t = byId.get(w.orderId);
        const item = t.items.find((i) => i.id === w.itemId);
        if (item.status === 'SERVED') { served.push(w); continue; }
        const ready = item.status === 'READY' || (t.status === 'READY' && item.status !== 'CANCELLED');
        if (!ready) { notReady.push(w); continue; }
        // A whole ticket bumped to READY leaves its items behind in the row;
        // the item flow is NEW -> PREPARING -> READY -> SERVED one step at a
        // time, so walk it forward.
        const FLOW = ['NEW', 'PREPARING', 'READY', 'SERVED'];
        for (let idx = FLOW.indexOf(item.status) + 1; idx < FLOW.length; idx += 1) {
            await ops.updateItemStatus(w.orderId, w.itemId, FLOW[idx], businessProfileId, {
                dineInTabId: tabId,
                authority: {
                    actor: { ...authority?.actor, id: actorId }, context: authority?.context,
                    method: 'POST', requireStored: true,
                    right: ['restaurant.floor.serve', 'restaurant.dinein.manage'],
                },
            });
        }
        served.push(w);
    }
    if (items != null && notReady.length && !served.length) {
        throw fail('NOT_READY', 'Only a dish ready on the pass can be served.', 409);
    }
    return { served, notReady, table: await readTable(prisma, businessProfileId, tabId, actorId) };
}

// The menu on the waiter's phone: sections in order, each dish with its
// confirmed cedi price. A dish without one says priceGhs null and cannot be
// added to a cedi tab (the server refuses it); a sold-out dish says so.
async function readMenu(prisma, { businessProfileId, locationId = null }) {
    if (locationId != null && locationId !== '' && !isId(locationId)) throw fail('INVALID_INPUT', 'locationId is not valid.');
    const branch = locationId ? { OR: [{ locationId: null }, { locationId }] } : {};
    const [sections, products] = await Promise.all([
        prisma.catalogSection.findMany({
            where: { businessProfileId, isActive: true, ...branch },
            select: { id: true, name: true, station: true, availableFrom: true, availableTo: true },
            orderBy: { displayOrder: 'asc' },
        }),
        prisma.businessProduct.findMany({
            where: { businessProfileId, isActive: true, ...branch },
            select: { id: true, name: true, catalogSectionId: true, isAvailable: true, soldOutUntil: true, imageUrls: true, preparationMins: true, variants: true, modifierGroups: true },
            orderBy: { name: 'asc' },
            take: 500,
        }),
    ]);
    const { resolveEffectiveGhsPrices, pesewasToGhsString, toPesewas: toP } = require('./businessPriceService');
    const prices = await resolveEffectiveGhsPrices(prisma, products.map((p) => p.id));
    // The choices and their cedi prices, as the guest's menu shows them. Choices
    // that cannot be priced in cedis are left out: the server would refuse them.
    const { serializeVariantGhs } = require('./marketplace/discoveryService')._internal;
    const choices = (p, row) => {
        try { return (row && serializeVariantGhs(p.variants, p.modifierGroups, row.amountExact)) || {}; } catch { return {}; }
    };
    const firstImage = (v) => (Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null);
    const dish = (p) => {
        const row = prices.get(p.id);
        const { variants = null, modifierGroups = null } = choices(p, row);
        return {
            id: p.id,
            name: p.name,
            sectionId: p.catalogSectionId || null,
            priceGhs: row ? pesewasToGhsString(toP(row.amountExact)) : null,
            soldOut: p.isAvailable === false,
            soldOutUntil: p.soldOutUntil || null,
            imageUrl: firstImage(p.imageUrls),
            preparationMins: p.preparationMins ?? null,
            variants,
            modifierGroups,
        };
    };
    const known = new Set(sections.map((s) => s.id));
    const out = sections.map((s) => ({
        id: s.id,
        name: s.name,
        station: s.station,
        availableFrom: s.availableFrom,
        availableTo: s.availableTo,
        dishes: products.filter((p) => p.catalogSectionId === s.id).map(dish),
    })).filter((s) => s.dishes.length);
    const loose = products.filter((p) => !p.catalogSectionId || !known.has(p.catalogSectionId)).map(dish);
    if (loose.length) out.push({ id: null, name: 'More', station: null, availableFrom: null, availableTo: null, dishes: loose });
    return { sections: out };
}

module.exports = {
    WAITER_RIGHTS,
    announceFloor,
    usernames,
    readMenu,
    ASSIGN_RIGHT,
    canServe,
    canAssign,
    readFloor,
    readTable,
    listWaiters,
    claim,
    release,
    assign,
    confirmToKitchen,
    declineTicket,
    serve,
    setPartySize,
    MAX_PARTY,
    _internal: { tableView, runningTotalGhs, toPesewas },
};
