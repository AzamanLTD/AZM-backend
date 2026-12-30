// services/businessOS/kitchenRoutingService.js
// =============================================================================
// How a dish on a dine-in tab reaches the kitchen (owner decision, 7 Dec 2026).
//
// ROUTING (per restaurant, KitchenControl scopeKey '*'):
//   AUTO     a dish added to a tab, by the customer in the app or by staff,
//            becomes a kitchen ticket at once (NEW).
//   CONFIRM  it becomes a PENDING ticket that a waiter confirms (or declines)
//            from the counter or the kitchen screen. The default: before this
//            setting, nothing reached the kitchen until staff sent it.
//
// HOLD (per business, or per branch): whoever runs the pass pauses the kitchen
// during a rush. While it is on, a ticket that would enter the kitchen is
// queued as HELD ("waiting for the kitchen") and stays there until someone
// releases it (all of them, or the selected ones). Turning the hold off
// releases the queue unless asked not to.
//
// TICKET STATES  PENDING -> (confirm) -> NEW | HELD;  HELD -> (release) -> NEW;
//                NEW -> PREPARING -> READY (the pass) -> SERVED;
//                PENDING | HELD -> (decline) -> CANCELLED.
//                A line marked "out" by the kitchen is CANCELLED on its own and
//                its product is set sold out (BusinessProduct.isAvailable =
//                false, the existing 86 flag the public menu reads).
//
// CONCURRENCY. Every state move is one conditional UPDATE ... WHERE status =
// <from> ... RETURNING, so two staff confirming or releasing the same ticket
// move it exactly once; the loser sees it as skipped. Hold changes and
// confirms read the KitchenControl rows inside their transaction (FOR UPDATE /
// FOR SHARE), so a ticket confirmed while the hold is switched on lands on the
// right side of it. A tab line's automatic ticket is created inside the same
// transaction (and tab row lock) that adds the line.
//
// Live events go out after commit (src/sockets/liveChannels.js).
// =============================================================================
'use strict';

const { randomUUID } = require('crypto');
const logger = require('../../src/config/logger');
const live = require('../../src/sockets/liveChannels');
const { personName } = require('../names/personName');

const ROUTING = Object.freeze({ AUTO: 'AUTO', CONFIRM: 'CONFIRM' });
const DEFAULT_ROUTING = ROUTING.CONFIRM;
const BUSINESS_SCOPE = '*';
const DEFAULT_STATION = 'HOT';
const ACTIVE_STATUSES = Object.freeze(['PENDING', 'HELD', 'NEW', 'PREPARING', 'READY']);
const TABLE_NUMBER_MAX = 20;

const fail = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });

// What a kitchen ticket carries (same rule as restaurantOpsService: no
// customer detail beyond a name, the table and the tab).
const TICKET_INCLUDE = Object.freeze({
    items: { orderBy: { createdAt: 'asc' } },
    businessOrder: { select: { id: true, orderRef: true, status: true, customer: { select: { id: true, username: true, displayName: true } } } },
    dineInTab: {
        select: {
            id: true,
            status: true,
            guestLabel: true,
            // The waiter looking after the table (services/dineInWaiterBuzz).
            waiterUserId: true,
            customer: { select: { id: true, username: true, displayName: true } },
            table: { select: { id: true, label: true } },
        },
    },
});

const normalizeStation = (value) => {
    if (value == null) return null;
    if (typeof value !== 'string') throw fail('INVALID_INPUT', 'station must be text.');
    const trimmed = value.trim().toUpperCase();
    if (!trimmed) return null;
    if (trimmed.length > 50) throw fail('INVALID_INPUT', 'station must be at most 50 characters.');
    return trimmed;
};

const isScopeId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64;

// ── Controls ─────────────────────────────────────────────────────────────────

async function controlRows(db, businessProfileId, locationId, lock = '') {
    const scopes = [BUSINESS_SCOPE];
    if (locationId) scopes.push(locationId);
    // Raw so a transaction can lock the rows it decides on.
    return db.$queryRawUnsafe(
        `SELECT "scopeKey", "kitchenRouting", "holdActive", "holdSetById", "holdSetAt"
           FROM "KitchenControl" WHERE "businessProfileId" = $1 AND "scopeKey" = ANY($2::text[]) ${lock}`,
        businessProfileId, scopes,
    );
}

function effectiveControls(rows, locationId) {
    const business = rows.find((r) => r.scopeKey === BUSINESS_SCOPE) || null;
    const branch = locationId ? rows.find((r) => r.scopeKey === locationId) || null : null;
    const holder = business?.holdActive ? business : (branch?.holdActive ? branch : null);
    return {
        kitchenRouting: business?.kitchenRouting || DEFAULT_ROUTING,
        holdActive: Boolean(holder),
        businessWide: Boolean(business?.holdActive),
        holdSetById: holder?.holdSetById ?? null,
        holdSetAt: holder?.holdSetAt ?? null,
    };
}

// Which tickets are held right now: the whole business, or these branches.
async function holdMap(db, businessProfileId, lock = '') {
    const rows = await db.$queryRawUnsafe(
        `SELECT "scopeKey", "holdActive" FROM "KitchenControl" WHERE "businessProfileId" = $1 ${lock}`,
        businessProfileId,
    );
    return {
        businessWide: rows.some((r) => r.scopeKey === BUSINESS_SCOPE && r.holdActive),
        branches: rows.filter((r) => r.scopeKey !== BUSINESS_SCOPE && r.holdActive).map((r) => r.scopeKey),
    };
}

/** Is a ticket of this branch to wait now? Holds the switch to the end of the transaction. */
async function isOnHold(tx, businessProfileId, locationId) {
    return isHeldFor(await holdMap(tx, businessProfileId, 'FOR SHARE'), locationId);
}

const isHeldFor = (holds, locationId) => holds.businessWide || (locationId != null && holds.branches.includes(locationId));

async function userName(db, userId) {
    if (userId == null) return null;
    const user = await db.user.findUnique({ where: { id: userId }, select: { username: true, displayName: true } });
    return personName(user);
}

async function getSettings(db, businessProfileId, { locationId } = {}) {
    if (locationId != null && locationId !== '') {
        if (!isScopeId(locationId)) throw fail('NOT_FOUND', 'Location not found.', 404);
        const location = await db.businessLocation.findFirst({ where: { id: locationId, businessProfileId }, select: { id: true } });
        if (!location) throw fail('NOT_FOUND', 'Location not found.', 404);
    } else {
        locationId = null;
    }
    const controls = effectiveControls(await controlRows(db, businessProfileId, locationId), locationId);
    const scope = { businessProfileId };
    if (locationId) scope.locationId = locationId;
    const [queuedCount, pendingCount, sections] = await Promise.all([
        db.kitchenOrder.count({ where: { ...scope, status: 'HELD', courseHeldAt: null } }),
        db.kitchenOrder.count({ where: { ...scope, status: 'PENDING' } }),
        db.catalogSection.findMany({ where: { businessProfileId, station: { not: null } }, select: { station: true } }),
    ]);
    const stations = [...new Set([DEFAULT_STATION, ...sections.map((s) => s.station)])].sort();
    return {
        kitchenRouting: controls.kitchenRouting,
        hold: {
            locationId,
            holdActive: controls.holdActive,
            businessWide: controls.businessWide,
            holdSetById: controls.holdSetById,
            holdSetByName: await userName(db, controls.holdSetById),
            holdSetAt: controls.holdSetAt,
        },
        queuedCount,
        pendingCount,
        stations,
    };
}

async function setRouting(prisma, businessProfileId, kitchenRouting) {
    if (!Object.values(ROUTING).includes(kitchenRouting)) {
        throw fail('INVALID_INPUT', "kitchenRouting must be 'AUTO' (straight to the kitchen) or 'CONFIRM' (a waiter confirms first).");
    }
    await prisma.kitchenControl.upsert({
        where: { businessProfileId_scopeKey: { businessProfileId, scopeKey: BUSINESS_SCOPE } },
        create: { businessProfileId, scopeKey: BUSINESS_SCOPE, kitchenRouting },
        update: { kitchenRouting },
    });
    await live.emitKitchenEverywhere(prisma, businessProfileId, live.EVENTS.KITCHEN_SETTINGS_CHANGED, { businessProfileId, kitchenRouting });
    return getSettings(prisma, businessProfileId);
}

// ── Ticket loading and live events ───────────────────────────────────────────

async function loadTickets(db, ids) {
    if (!ids.length) return [];
    const rows = await db.kitchenOrder.findMany({ where: { id: { in: ids } }, include: TICKET_INCLUDE });
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.sort((a, b) => order.get(a.id) - order.get(b.id));
}

// The kitchen state of each tab line, from the tab's tickets.
//   NOT_SENT | AWAITING_CONFIRMATION | HELD | SENT | PREPARING | READY | SERVED | UNAVAILABLE
// A line split over several tickets shows its least advanced part; a part not
// yet on any ticket counts as NOT_SENT; a line whose every ticket line was
// cancelled (declined, or the kitchen ran out) is UNAVAILABLE.
const LINE_FLOW = ['PENDING', 'HELD', 'NEW', 'PREPARING', 'READY', 'SERVED'];
const LINE_STATE = { PENDING: 'AWAITING_CONFIRMATION', HELD: 'HELD', NEW: 'SENT', PREPARING: 'PREPARING', READY: 'READY', SERVED: 'SERVED' };

// When the ticket reached the state it is shown in: null when the server did
// not store that moment (never a guess, never "now").
function sinceOf(ticket, state) {
    const t = ticket || {};
    const at = {
        SERVED: t.servedAt,
        READY: t.readyAt,
        PREPARING: t.startedAt,
        SENT: t.releasedAt || t.confirmedAt || t.sentAt,
        AWAITING_CONFIRMATION: t.sentAt,
        HELD: t.sentAt,
    }[state];
    return at || null;
}

function lineKitchenStates(tabItems, kitchenOrders) {
    const parts = new Map();
    for (const ticket of kitchenOrders || []) {
        for (const item of ticket.items || []) {
            if (!item.dineInTabItemId) continue;
            const cancelled = item.status === 'CANCELLED' || ticket.status === 'CANCELLED';
            // An item never trails its ticket (a ticket bumped as a whole
            // moves its items with it in the cook's eyes).
            const status = cancelled ? 'CANCELLED'
                : LINE_FLOW[Math.max(LINE_FLOW.indexOf(item.status), LINE_FLOW.indexOf(ticket.status))];
            if (!parts.has(item.dineInTabItemId)) parts.set(item.dineInTabItemId, []);
            parts.get(item.dineInTabItemId).push({ status, quantity: item.quantity || 0, ticket });
        }
    }
    return (tabItems || []).map((line) => {
        const mine = parts.get(line.id) || [];
        const live = mine.filter((p) => p.status !== 'CANCELLED');
        let kitchenState;
        let since = null;
        if (!live.length) {
            kitchenState = mine.length ? 'UNAVAILABLE' : 'NOT_SENT';
        } else {
            const onTickets = live.reduce((sum, p) => sum + p.quantity, 0);
            const cancelledQty = mine.filter((p) => p.status === 'CANCELLED').reduce((sum, p) => sum + p.quantity, 0);
            if (onTickets + cancelledQty < (line.quantity || 0)) {
                kitchenState = 'NOT_SENT';
            } else {
                const least = live.reduce((min, p) => Math.min(min, LINE_FLOW.indexOf(p.status)), LINE_FLOW.length - 1);
                kitchenState = LINE_STATE[LINE_FLOW[least]] || 'SENT';
                const slowest = live.find((p) => LINE_FLOW.indexOf(p.status) === least);
                since = sinceOf(slowest && slowest.ticket, kitchenState);
            }
        }
        return { tabItemId: line.id, name: line.name, quantity: line.quantity, kitchenState, kitchenStateSince: since };
    });
}

async function tabKitchenPicture(db, tabId) {
    const tab = await db.dineInTab.findUnique({
        where: { id: tabId },
        select: {
            id: true, tableId: true, customerId: true,
            items: { select: { id: true, name: true, quantity: true }, orderBy: { addedAt: 'asc' } },
            kitchenOrders: { select: { status: true, sentAt: true, startedAt: true, readyAt: true, servedAt: true, confirmedAt: true, releasedAt: true, items: { select: { dineInTabItemId: true, quantity: true, status: true } } } },
        },
    });
    if (!tab) return null;
    return { tab, lines: lineKitchenStates(tab.items, tab.kitchenOrders) };
}

async function emitTabPicture(db, tabId) {
    if (!tabId || !live.getLiveIO()) return;
    const picture = await tabKitchenPicture(db, tabId);
    if (!picture) return;
    live.emitTab(picture.tab, live.EVENTS.TAB_KITCHEN_UPDATED, { tabId, lines: picture.lines });
}

// A kitchen event can outlive a worker's permissions. Once a ticket has
// changed, only the authorized board read carries its revised instructions.
// Keep the review flag in every update, including the pass after review.
function kitchenEventOrder(order) {
    const {
        instructionChangedAt, instructionAcknowledgedAt,
        instructionChangedById, instructionAcknowledgedById,
        specialInstructions, ...event
    } = order;
    if (!order.needsInstructionReview && instructionChangedAt == null && instructionAcknowledgedAt == null
        && instructionChangedById == null && instructionAcknowledgedById == null && specialInstructions !== undefined) {
        event.specialInstructions = specialInstructions;
    }
    return event;
}

// After a commit: tell the kitchen (and the tabs concerned) about these
// tickets. `created` lists tickets that are new. Never throws.
async function announce(db, ticketIds, { created = [] } = {}) {
    try {
        if (!live.getLiveIO()) return [];
        const ids = [...new Set([...ticketIds, ...created])];
        const tickets = await loadTickets(db, ids);
        const createdSet = new Set(created);
        const tabs = new Set();
        for (const order of tickets) {
            const payload = { businessProfileId: order.businessProfileId, locationId: order.locationId || null, order: kitchenEventOrder(order) };
            live.emitKitchen(order.businessProfileId, order.locationId,
                createdSet.has(order.id) ? live.EVENTS.KDS_NEW_ORDER : live.EVENTS.KDS_ORDER_UPDATED, payload);
            if (order.status === 'READY') live.emitKitchen(order.businessProfileId, order.locationId, live.EVENTS.KDS_PASS_READY, payload);
            if (order.dineInTabId) tabs.add(order.dineInTabId);
        }
        for (const tabId of tabs) await emitTabPicture(db, tabId);
        // The table's own waiter: "Table 4: jollof x2 ready", and dishes
        // waiting for their confirmation. Never throws.
        await require('../dineInWaiterBuzz').buzzWaiters(db, tickets, { created: createdSet });
        return tickets;
    } catch (err) {
        logger.warn({ err }, '[kitchenRouting] live announce failed');
        return [];
    }
}

// PENDING tickets a waiter replaced by sending the lines themselves
// (restaurantOpsService._createTabTicket) are gone: the screens drop them.
function announceWithdrawn(businessProfileId, locationId, ids) {
    for (const id of ids || []) {
        live.emitKitchen(businessProfileId, locationId, live.EVENTS.KDS_ORDER_UPDATED, {
            businessProfileId,
            locationId: locationId || null,
            order: { id, businessProfileId, locationId: locationId || null, status: 'CANCELLED', withdrawn: true, items: [] },
        });
    }
}

// ── What the cook reads ──────────────────────────────────────────────────────

/** A chosen { Size: 'Large', Sauce: ['Pepper'] } as ["Size: Large", "Sauce: Pepper"]. */
const optionWords = (selection) => (selection && typeof selection === 'object' && !Array.isArray(selection)
    ? Object.entries(selection).map(([group, value]) => `${group}: ${(Array.isArray(value) ? value : [value]).join(', ')}`)
    : []);

/**
 * One line of a ticket: the dish by its own name, and each choice as an entry
 * of its own. A bill keeps both in one name ("Suya — Size: Large"); `dish` is
 * the product's name, and `options` what was chosen, read from the name when
 * the line did not keep it. A note on the dish comes last.
 */
function kitchenWords({ name, dish, options, note }) {
    const full = String(name || '');
    const chosen = dish && full.startsWith(`${dish} — `) ? full.slice(dish.length + 3) : '';
    const words = (options || []).length ? options : (chosen ? chosen.split(' · ') : []);
    const said = note == null ? '' : String(note).trim();
    return { name: chosen ? dish : full, modifiers: [...words, ...(said ? [`Note: ${said}`] : [])] };
}

// ── A tab line's own ticket ──────────────────────────────────────────────────

async function dishFor(tx, productId) {
    const product = productId ? await tx.businessProduct.findUnique({
        where: { id: productId },
        select: { name: true, catalogSection: { select: { station: true } } },
    }) : null;
    return { dish: product?.name || null, station: product?.catalogSection?.station || DEFAULT_STATION };
}

async function nextTicketNumber(tx, businessProfileId, locationId) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const count = await tx.kitchenOrder.count({
        where: { businessProfileId, locationId: locationId || undefined, sentAt: { gte: today, lt: tomorrow } },
    });
    return count + 1;
}

// A room bill (DineInTab.reservationId) has no table: its ticket carries the
// room ("Room 204"), so room service knows where to go.
async function roomLabelFor(tx, tab) {
    if (tab.tableId || !tx?.dineInTab || typeof tx.dineInTab.findUnique !== 'function') return null;
    const row = await tx.dineInTab.findUnique({ where: { id: tab.id }, select: { reservationId: true, guestLabel: true } });
    const label = row?.reservationId && row.guestLabel ? String(row.guestLabel).trim() : '';
    return label ? label.slice(0, TABLE_NUMBER_MAX) : null;
}

async function tableLabel(tx, tableId) {
    if (!tableId) return null;
    const table = await tx.businessTable.findUnique({ where: { id: tableId }, select: { label: true } });
    const label = table?.label ? String(table.label).trim() : '';
    return label ? label.slice(0, TABLE_NUMBER_MAX) : null;
}

// Called inside the transaction that added `item` to `tab` (the tab row is
// locked). Creates the line's ticket: PENDING (CONFIRM), HELD (AUTO, kitchen on
// hold) or NEW (AUTO). `confirmedBy` is the member of staff who added the dish
// and sent it with the same tap: they are the one CONFIRM waits for, so nobody
// is asked again. It carries what was chosen and the note of the line.
// Returns the ticket id.
async function ticketForTabLine(tx, { tab, item, confirmedBy = null }) {
    const rows = await controlRows(tx, tab.businessProfileId, tab.locationId, 'FOR SHARE');
    const controls = effectiveControls(rows, tab.locationId);
    let status;
    if (controls.kitchenRouting === ROUTING.CONFIRM && confirmedBy === null) status = 'PENDING';
    else status = controls.holdActive ? 'HELD' : 'NEW';
    const { dish, station } = await dishFor(tx, item.productId);
    const ticket = await tx.kitchenOrder.create({
        data: {
            businessProfileId: tab.businessProfileId,
            locationId: tab.locationId || null,
            dineInTabId: tab.id,
            ticketNumber: await nextTicketNumber(tx, tab.businessProfileId, tab.locationId),
            tableNumber: (await tableLabel(tx, tab.tableId)) ?? (await roomLabelFor(tx, tab)),
            station,
            status,
            ...(confirmedBy !== null ? { confirmedAt: new Date(), confirmedById: confirmedBy } : {}),
            allergyAlerts: [],
            specialInstructions: item.note || null,
            items: {
                create: [{
                    productId: item.productId || null,
                    dineInTabItemId: item.id,
                    ...kitchenWords({ name: item.name, dish, options: item.options }),
                    quantity: item.quantity,
                    station,
                    status,
                }],
            },
        },
        select: { id: true },
    });
    return ticket.id;
}

// ── Moving tickets ───────────────────────────────────────────────────────────

const syncItems = async (tx, ticketIds, fromStatus) => {
    if (!ticketIds.length) return;
    await tx.$executeRawUnsafe(
        `UPDATE "KitchenOrderItem" ki SET "status" = ko."status"
           FROM "KitchenOrder" ko
          WHERE ko."id" = ki."kitchenOrderId" AND ko."id" = ANY($1::text[]) AND ki."status" = '${fromStatus}'`,
        ticketIds,
    );
};

// ── A later course ───────────────────────────────────────────────────────────

// The ticket of one dish on an open bill, locked after its bill. A dish added
// to a bill always has its own; one an older release put on a ticket with
// others cannot be held by itself.
async function lineTicket(tx, businessProfileId, tabId, lineId) {
    const [tab] = await tx.$queryRawUnsafe(
        'SELECT "id" FROM "DineInTab" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE', String(tabId || ''), businessProfileId,
    );
    const ticket = tab && await tx.kitchenOrder.findFirst({
        where: { dineInTabId: tab.id, status: { not: 'CANCELLED' }, items: { some: { dineInTabItemId: String(lineId || ''), status: { not: 'CANCELLED' } } } },
        select: { id: true, status: true, locationId: true, courseHeldAt: true, needsInstructionReview: true, items: { select: { dineInTabItemId: true } } },
        orderBy: { createdAt: 'desc' },
    });
    if (!ticket) throw fail('LINE_NOT_FOUND', 'This dish is not with the kitchen.', 404);
    if (ticket.items.some((i) => i.dineInTabItemId !== lineId)) throw fail('SHARED_TICKET', 'This dish went to the kitchen together with others.', 409);
    return ticket;
}

async function moveCourse(tx, businessProfileId, ticket, { from, status, courseHeldAt, actorId }) {
    // A held course leaves the active line, where a cook must read the change.
    if (ticket.needsInstructionReview) {
        throw fail('INSTRUCTION_REVIEW_REQUIRED', 'The kitchen must acknowledge the latest instructions first.', 409);
    }
    const moved = await tx.kitchenOrder.updateMany({
        where: { id: ticket.id, businessProfileId, status: { in: from }, needsInstructionReview: false },
        data: {
            status, courseHeldAt,
            // A later course starts a new prep clock. Its old estimate expires.
            prepTimeMinutes: null,
            // Fired by a waiter is confirmed by a waiter.
            ...(courseHeldAt ? {} : { confirmedAt: new Date(), confirmedById: actorId ?? null, sentAt: new Date() }),
        },
    });
    if (!moved.count) throw fail('COOKING', 'The kitchen has already started on this dish.', 409);
    await tx.kitchenOrderItem.updateMany({ where: { kitchenOrderId: ticket.id, status: { in: from } }, data: { status } });
}

/** Keep one dish back until the waiter fires it. Not once it is being cooked. */
async function holdCourse(prisma, businessProfileId, { tabId, lineId, actorId }) {
    const id = await prisma.$transaction(async (tx) => {
        const ticket = await lineTicket(tx, businessProfileId, tabId, lineId);
        if (ticket.status === 'HELD' && ticket.courseHeldAt) return ticket.id;
        await moveCourse(tx, businessProfileId, ticket, { from: ['PENDING', 'HELD', 'NEW'], status: 'HELD', courseHeldAt: new Date(), actorId });
        return ticket.id;
    });
    await announce(prisma, [id]);
}

/** The table is ready for it. A kitchen on hold still queues it. Firing twice changes nothing. */
async function fireCourse(prisma, businessProfileId, { tabId, lineId, actorId }) {
    const id = await prisma.$transaction(async (tx) => {
        const ticket = await lineTicket(tx, businessProfileId, tabId, lineId);
        if (ticket.status !== 'HELD' || !ticket.courseHeldAt) return ticket.id;
        const status = (await isOnHold(tx, businessProfileId, ticket.locationId)) ? 'HELD' : 'NEW';
        await moveCourse(tx, businessProfileId, ticket, { from: ['HELD'], status, courseHeldAt: null, actorId });
        return ticket.id;
    });
    await announce(prisma, [id]);
}

// PENDING -> NEW, or HELD when the kitchen (or that branch) is on hold.
async function confirm(prisma, businessProfileId, { orderIds, dineInTabId, actorId }) {
    const result = await prisma.$transaction(async (tx) => {
        const holds = await holdMap(tx, businessProfileId, 'FOR SHARE');
        let ids = orderIds;
        if (dineInTabId) {
            const rows = await tx.kitchenOrder.findMany({ where: { businessProfileId, dineInTabId, status: 'PENDING' }, select: { id: true } });
            ids = rows.map((r) => r.id);
        }
        if (!ids || !ids.length) return [];
        const moved = await tx.$queryRawUnsafe(
            `UPDATE "KitchenOrder" SET
                "status" = (CASE WHEN $3::boolean OR "locationId" = ANY($4::text[]) THEN 'HELD' ELSE 'NEW' END)::"KitchenOrderStatus",
                "confirmedAt" = NOW(), "confirmedById" = $5, "sentAt" = NOW(), "updatedAt" = NOW()
              WHERE "id" = ANY($1::text[]) AND "businessProfileId" = $2 AND "status" = 'PENDING'
              RETURNING "id"`,
            ids, businessProfileId, holds.businessWide, holds.branches, actorId ?? null,
        );
        const movedIds = moved.map((r) => r.id);
        await syncItems(tx, movedIds, 'PENDING');
        return movedIds;
    });
    const tickets = await announce(prisma, result);
    return { movedIds: result, tickets: tickets.length ? tickets : await loadTickets(prisma, result) };
}

async function confirmOne(prisma, businessProfileId, orderId, actorId) {
    if (!isScopeId(orderId)) throw fail('NOT_FOUND', 'Kitchen order not found.', 404);
    const exists = await prisma.kitchenOrder.findFirst({ where: { id: orderId, businessProfileId }, select: { id: true, status: true } });
    if (!exists) throw fail('NOT_FOUND', 'Kitchen order not found.', 404);
    const { movedIds, tickets } = await confirm(prisma, businessProfileId, { orderIds: [orderId], actorId });
    if (!movedIds.length) {
        throw fail('NOT_PENDING', 'This ticket is no longer waiting for confirmation.', 409);
    }
    return tickets[0];
}

// HELD -> NEW. Named tickets, or every held ticket in the scope (the whole
// business, or one branch), leaving out branches whose own hold is still on.
async function release(prisma, businessProfileId, { orderIds, locationId, actorId, expectedUpdatedAt } = {}) {
    // A malformed selection must never release the whole queue.
    const named = orderIds !== undefined;
    if (named && (!Array.isArray(orderIds) || !orderIds.length || orderIds.some((id) => !isScopeId(id)))) {
        throw fail('INVALID_INPUT', 'Choose at least one kitchen ticket.');
    }
    if (locationId != null && !isScopeId(locationId)) throw fail('INVALID_INPUT', 'Choose a valid outlet.');
    if (expectedUpdatedAt !== undefined && (!named || orderIds.length !== 1 || locationId === undefined ||
        typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
        new Date(expectedUpdatedAt).toISOString() !== expectedUpdatedAt)) {
        throw fail('INVALID_INPUT', 'Review one ticket at its current outlet before releasing it.');
    }
    const movedIds = await prisma.$transaction(async (tx) => {
        let rows;
        if (named) {
            rows = await tx.$queryRawUnsafe(
                `UPDATE "KitchenOrder" SET "status" = 'NEW', "releasedAt" = NOW(), "releasedById" = $3, "sentAt" = NOW(), "updatedAt" = NOW()
                  WHERE "id" = ANY($1::text[]) AND "businessProfileId" = $2 AND "status" = 'HELD'
                    AND "courseHeldAt" IS NULL
                    AND (NOT $4::boolean OR "locationId" IS NOT DISTINCT FROM $5::text)
                    AND ($6::timestamp IS NULL OR "updatedAt" = $6::timestamp)
                  RETURNING "id"`,
                orderIds, businessProfileId, actorId ?? null, locationId !== undefined, locationId ?? null, expectedUpdatedAt ?? null,
            );
        } else {
            const holds = await holdMap(tx, businessProfileId, 'FOR SHARE');
            const stillHeld = locationId ? [] : holds.branches;
            rows = await tx.$queryRawUnsafe(
                `UPDATE "KitchenOrder" SET "status" = 'NEW', "releasedAt" = NOW(), "releasedById" = $2, "sentAt" = NOW(), "updatedAt" = NOW()
                  WHERE "businessProfileId" = $1 AND "status" = 'HELD' AND "courseHeldAt" IS NULL
                    AND ($3::text IS NULL OR "locationId" = $3)
                    AND ("locationId" IS NULL OR NOT ("locationId" = ANY($4::text[])))
                  RETURNING "id"`,
                businessProfileId, actorId ?? null, locationId || null, stillHeld,
            );
        }
        const ids = rows.map((r) => r.id);
        await syncItems(tx, ids, 'HELD');
        return ids;
    });
    const tickets = await announce(prisma, movedIds);
    const released = tickets.length ? tickets : await loadTickets(prisma, movedIds);
    return { released, skipped: named ? orderIds.length - movedIds.length : 0 };
}

async function emitHold(prisma, businessProfileId, locationId) {
    if (!live.getLiveIO()) return;
    const settings = await getSettings(prisma, businessProfileId, { locationId });
    const payload = { businessProfileId, locationId: locationId || null, ...settings.hold, queuedCount: settings.queuedCount };
    if (locationId) live.emitKitchen(businessProfileId, locationId, live.EVENTS.KDS_HOLD_CHANGED, payload);
    else await live.emitKitchenEverywhere(prisma, businessProfileId, live.EVENTS.KDS_HOLD_CHANGED, payload);
}

async function setHold(prisma, businessProfileId, { on, locationId, releaseQueued, actorId }) {
    if (typeof on !== 'boolean') throw fail('INVALID_INPUT', 'on must be true or false.');
    if (releaseQueued != null && typeof releaseQueued !== 'boolean') throw fail('INVALID_INPUT', 'releaseQueued must be true or false.');
    let scopeKey = BUSINESS_SCOPE;
    if (locationId != null && locationId !== '') {
        if (!isScopeId(locationId)) throw fail('NOT_FOUND', 'Location not found.', 404);
        const location = await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId }, select: { id: true } });
        if (!location) throw fail('NOT_FOUND', 'Location not found.', 404);
        scopeKey = locationId;
    } else {
        locationId = null;
    }
    await prisma.$transaction(async (tx) => {
        // Insert-or-lock the row, so a confirm deciding HELD/NEW waits for us.
        await tx.$executeRawUnsafe(
            `INSERT INTO "KitchenControl" ("id", "businessProfileId", "scopeKey", "holdActive", "holdSetById", "holdSetAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
             ON CONFLICT ("businessProfileId", "scopeKey")
             DO UPDATE SET "holdActive" = EXCLUDED."holdActive", "holdSetById" = EXCLUDED."holdSetById",
                           "holdSetAt" = EXCLUDED."holdSetAt", "updatedAt" = NOW()`,
            randomUUID(), businessProfileId, scopeKey, on, actorId ?? null,
        );
    });
    let released = [];
    if (!on && releaseQueued !== false) {
        released = (await release(prisma, businessProfileId, { locationId, actorId })).released;
    }
    await emitHold(prisma, businessProfileId, locationId);
    return { settings: await getSettings(prisma, businessProfileId, { locationId }), released };
}

// ── Declining a ticket, and the kitchen running out of a dish ────────────────

// Take a tab line off the bill when the cancelled kitchen item was all of it
// and nothing else of it is on a live ticket. The tab must be OPEN (it is
// locked by the caller). Returns true when the line was removed.
async function dropUncookedLine(tx, tabId, kitchenItem) {
    if (!tabId || !kitchenItem.dineInTabItemId) return false;
    const line = await tx.dineInTabItem.findUnique({ where: { id: kitchenItem.dineInTabItemId }, select: { id: true, dineInTabId: true, quantity: true } });
    if (!line || line.dineInTabId !== tabId || line.quantity !== kitchenItem.quantity) return false;
    const others = await tx.kitchenOrderItem.count({
        where: {
            dineInTabItemId: line.id,
            id: { not: kitchenItem.id },
            status: { not: 'CANCELLED' },
            kitchenOrder: { status: { not: 'CANCELLED' } },
        },
    });
    if (others > 0) return false;
    await tx.dineInTabItem.delete({ where: { id: line.id } });
    return true;
}

// Lock the ticket's tab (when it has one and it is open) BEFORE the ticket,
// the order every tab mutation uses, then the ticket.
async function lockTabThenTicket(tx, businessProfileId, orderId) {
    const head = await tx.kitchenOrder.findFirst({ where: { id: orderId, businessProfileId }, select: { id: true, dineInTabId: true } });
    if (!head) throw fail('NOT_FOUND', 'Kitchen order not found.', 404);
    let tabOpen = false;
    if (head.dineInTabId) {
        const rows = await tx.$queryRawUnsafe('SELECT "status" FROM "DineInTab" WHERE "id" = $1 FOR UPDATE', head.dineInTabId);
        tabOpen = rows[0]?.status === 'OPEN';
    }
    const locked = await tx.$queryRawUnsafe('SELECT "id", "status"::text AS "status", "dineInTabId", "needsInstructionReview" FROM "KitchenOrder" WHERE "id" = $1 FOR UPDATE', orderId);
    return { ticket: locked[0], tabOpen };
}

async function decline(prisma, businessProfileId, orderId) {
    if (!isScopeId(orderId)) throw fail('NOT_FOUND', 'Kitchen order not found.', 404);
    const outcome = await prisma.$transaction(async (tx) => {
        const { ticket, tabOpen } = await lockTabThenTicket(tx, businessProfileId, orderId);
        if (ticket.status !== 'PENDING' && ticket.status !== 'HELD') {
            throw fail('NOT_DECLINABLE', 'Only a ticket waiting for confirmation or queued on hold can be declined.', 409);
        }
        await tx.kitchenOrder.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
        await tx.kitchenOrderItem.updateMany({ where: { kitchenOrderId: orderId }, data: { status: 'CANCELLED' } });
        const items = await tx.kitchenOrderItem.findMany({ where: { kitchenOrderId: orderId } });
        const removedLines = [];
        if (tabOpen) {
            for (const item of items) {
                if (await dropUncookedLine(tx, ticket.dineInTabId, item)) removedLines.push(item.dineInTabItemId);
            }
        }
        return { tabId: ticket.dineInTabId, removedLines };
    });
    const [order] = await announce(prisma, [orderId]);
    return { order: order || (await loadTickets(prisma, [orderId]))[0], removedTabItemIds: outcome.removedLines };
}

// The kitchen has run out of a dish: that ticket line is cancelled, the dish
// leaves the bill if it was all of that line, and the product is sold out at
// once (the 86 flag the menus read).
async function markItemOut(prisma, businessProfileId, orderId, itemId) {
    if (!isScopeId(orderId) || !isScopeId(itemId)) throw fail('NOT_FOUND', 'Kitchen item not found.', 404);
    const outcome = await prisma.$transaction(async (tx) => {
        const { ticket, tabOpen } = await lockTabThenTicket(tx, businessProfileId, orderId);
        const item = await tx.kitchenOrderItem.findFirst({ where: { id: itemId, kitchenOrderId: orderId } });
        if (!item) throw fail('NOT_FOUND', 'Kitchen item not found.', 404);
        if (item.status === 'SERVED' || ticket.status === 'SERVED') {
            throw fail('ALREADY_SERVED', 'This dish has already been served.', 409);
        }
        if (item.status !== 'CANCELLED') {
            await tx.kitchenOrderItem.update({ where: { id: item.id }, data: { status: 'CANCELLED' } });
        }
        // The ticket follows its remaining lines.
        const rest = await tx.kitchenOrderItem.findMany({ where: { kitchenOrderId: orderId }, select: { status: true } });
        const liveItems = rest.filter((i) => i.status !== 'CANCELLED');
        if (liveItems.length === 0) {
            await tx.kitchenOrder.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
        } else if (!ticket.needsInstructionReview && ['NEW', 'PREPARING'].includes(ticket.status) && liveItems.every((i) => i.status === 'READY' || i.status === 'SERVED')) {
            await tx.kitchenOrder.update({ where: { id: orderId }, data: { status: 'READY', readyAt: new Date() } });
        }
        let removed = false;
        if (tabOpen && item.status !== 'READY') removed = await dropUncookedLine(tx, ticket.dineInTabId, item);
        let product = null;
        if (item.productId) {
            const owned = await tx.businessProduct.findFirst({ where: { id: item.productId, businessProfileId }, select: { id: true } });
            if (owned) {
                product = await tx.businessProduct.update({
                    where: { id: owned.id },
                    data: { isAvailable: false },
                    select: { id: true, name: true, isAvailable: true },
                });
            }
        }
        return { product, removedTabItemId: removed ? item.dineInTabItemId : null };
    });
    // The last dish it waited for is out: what is left is ready.
    const after = await prisma.kitchenOrder.findUnique({ where: { id: orderId }, select: { status: true, businessOrderId: true } });
    if (after?.businessOrderId && after.status === 'READY') await require('../shopFulfilmentService').kitchenReady(prisma, after.businessOrderId);
    if (outcome.product) {
        await live.emitKitchenEverywhere(prisma, businessProfileId, live.EVENTS.MENU_ITEM_AVAILABILITY, {
            businessProfileId, productId: outcome.product.id, isAvailable: false,
        });
    }
    const [order] = await announce(prisma, [orderId]);
    return { order: order || (await loadTickets(prisma, [orderId]))[0], product: outcome.product, removedTabItemId: outcome.removedTabItemId };
}

module.exports = {
    ROUTING,
    DEFAULT_ROUTING,
    DEFAULT_STATION,
    ACTIVE_STATUSES,
    TICKET_INCLUDE,
    normalizeStation,
    getSettings,
    setRouting,
    setHold,
    release,
    confirm,
    confirmOne,
    decline,
    markItemOut,
    ticketForTabLine,
    kitchenWords,
    optionWords,
    nextTicketNumber,
    isOnHold,
    lineKitchenStates,
    emitTabPicture,
    announce,
    announceWithdrawn,
    loadTickets,
    holdCourse,
    fireCourse,
    _internal: { effectiveControls, isHeldFor },
};
