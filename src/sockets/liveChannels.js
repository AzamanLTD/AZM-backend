// src/sockets/liveChannels.js
// =============================================================================
// Live channels: Socket.IO rooms for a business's kitchen (whole business or
// one branch), a dine-in tab, a restaurant table and a transit trip, and the
// events sent into them. The catalogue of events is docs/live-events.md.
//
// Before this, sockets only had per-user rooms (user_<id>, order_<id>, ...),
// and the kitchen screen listened for kds_* events nobody sent, so it polled.
//
// Joining is always checked on the server against the database:
//   • a kitchen room: the business owner, or an active employee holding
//     restaurant.kitchen.view or restaurant.dinein.manage. The business is the
//     caller's own (resolveBusinessContext), never one the client names; a
//     branch room needs a location of that business;
//   • a tab room: the tab's customer, or staff of the tab's business holding
//     restaurant.dinein.manage or restaurant.kitchen.view;
//   • a table room: staff of the table's business holding
//     restaurant.dinein.manage or restaurant.tables.manage;
//   • a trip room: a passenger with a booking on the trip, or staff of the
//     trip's business holding transit.trips.view or transit.trips.manage;
//   • a business orders room (the shop's new-order buzz): the business owner,
//     or an active employee holding orders.view or orders.manage. A person
//     with several businesses may name one (businessProfileId); it is honoured
//     only when they own it or work there (services/businessSelection), and
//     otherwise refused, never swapped for their default business. A socket
//     follows one store's orders at a time.
// A refused join is answered { ok: false, code } and joins nothing; an
// unknown id is refused the same way as a foreign one.
//
// Emitting is best effort and never throws: a socket failure must not undo or
// fail the write that caused it. Callers emit AFTER their transaction commits.
// =============================================================================
'use strict';

const logger = require('../config/logger');

let io = null;
function setLiveIO(instance) { io = instance || null; }
function getLiveIO() { return io; }

const ROOMS = Object.freeze({
    menu: (id) => `menu:${id}`,
    businessKitchen: (businessProfileId) => `biz_${businessProfileId}_kitchen`,
    branchKitchen: (businessProfileId, locationId) => `biz_${businessProfileId}_loc_${locationId}_kitchen`,
    tab: (tabId) => `dinein_tab_${tabId}`,
    table: (tableId) => `dinein_table_${tableId}`,
    trip: (tripId) => `transit_trip_${tripId}`,
    businessOrders: (businessProfileId) => `biz_${businessProfileId}_orders`,
    user: (userId) => `user_${userId}`,
});

// Server -> client event names (docs/live-events.md).
const EVENTS = Object.freeze({
    KDS_NEW_ORDER: 'kds_new_order',
    KDS_ORDER_UPDATED: 'kds_order_updated',
    KDS_PASS_READY: 'kds_pass_ready',
    KDS_HOLD_CHANGED: 'kds_hold_changed',
    KITCHEN_SETTINGS_CHANGED: 'kitchen_settings_changed',
    MENU_CHANGED: 'business_menu_changed',
    MENU_ITEM_AVAILABILITY: 'menu_item_availability',
    TAB_KITCHEN_UPDATED: 'tab_kitchen_updated',
    DINE_IN_ITEM_ADDED: 'dine_in_item_added',
    TRIP_UPDATED: 'trip_updated',
    // The waiter's phone (services/dineInFloorService.js): sent to the
    // waiter's own user_<id> room, and FLOOR_TAB_UPDATED to the kitchen rooms.
    WAITER_PASS_READY: 'waiter_pass_ready',
    WAITER_CONFIRM_NEEDED: 'waiter_confirm_needed',
    WAITER_ESTIMATE_CHANGED: 'waiter_estimate_changed',
    WAITER_BILL_ASKED: 'waiter_bill_asked',
    FLOOR_TAB_UPDATED: 'floor_tab_updated',
    DUTY_HANDOVER_CHANGED: 'duty_handover_changed',
    SHOP_ORDER_NEW: 'shop_order_new',
    SHOP_ORDER_UPDATED: 'shop_order_updated',
    // A table booking or the app waitlist changed (2026-12-08): to the
    // kitchen rooms, where the counter and waiters listen.
    TABLE_BOOKING_UPDATED: 'table_booking_updated',
    // What a member of staff may do here changed, or their job ended.
    WORK_ACCESS_CHANGED: 'work_access_changed',
    // A basket a till is ringing up (services/till): to the customer on it, to the
    // cashier when the customer answers, and to whoever keeps the receipt.
    TILL_BASKET_CHANGED: 'till_basket_changed',
    TILL_CUSTOMER_CHANGED: 'till_customer_changed',
    TILL_RECEIPT_CHANGED: 'till_receipt_changed',
});

// restaurant.floor.serve: a waiter's phone follows the kitchen, its tabs and
// its tables like the counter does.
const KITCHEN_RIGHTS = ['restaurant.kitchen.view', 'restaurant.dinein.manage', 'restaurant.floor.serve'];
const TAB_RIGHTS = ['restaurant.dinein.manage', 'restaurant.kitchen.view', 'restaurant.floor.serve'];
const TABLE_RIGHTS = ['restaurant.dinein.manage', 'restaurant.tables.manage', 'restaurant.floor.serve'];
const TRIP_RIGHTS = ['transit.trips.view', 'transit.trips.manage'];
const ORDER_RIGHTS = ['orders.view', 'orders.manage'];
const BOARD_RIGHTS = ['restaurant.kitchen.view', 'restaurant.dinein.manage'];
const MENU_RIGHTS = ['restaurant.menu.view'];

const safeEmit = (target, event, payload) => {
    try {
        target.emit(event, payload);
    } catch (err) {
        logger.warn({ err, event }, '[liveChannels] emit failed');
    }
};

// One delivery per socket even when it sits in several of the rooms:
// io.to(a).to(b) is a union.
function emitToRooms(rooms, event, payload) {
    if (!io) return;
    const list = [...new Set(rooms.filter(Boolean))];
    if (!list.length) return;
    let target = io;
    for (const room of list) target = target.to(room);
    safeEmit(target, event, payload);
}

function kitchenRooms(businessProfileId, locationId) {
    if (!businessProfileId) return [];
    const rooms = [ROOMS.businessKitchen(businessProfileId)];
    if (locationId) rooms.push(ROOMS.branchKitchen(businessProfileId, locationId));
    return rooms;
}

function emitKitchen(businessProfileId, locationId, event, payload) {
    if (businessProfileId && (event === EVENTS.KDS_NEW_ORDER || event === EVENTS.KDS_ORDER_UPDATED)) {
        // Ticket details stay behind the board's HTTP permission check.
        emitToRooms([boardRoom(businessProfileId)], 'kitchen_board_changed', { businessProfileId });
    }
    emitToRooms(kitchenRooms(businessProfileId, locationId), event, payload);
}

// A business-wide kitchen change (settings) reaches every branch room too: a
// branch screen joins only its own room.
async function emitKitchenEverywhere(prisma, businessProfileId, event, payload) {
    if (!io || !businessProfileId) return;
    // The menu subscription conveys only an invalidation. It never grants
    // access to kitchen tickets or sends product data to a cached session.
    if (event === EVENTS.MENU_ITEM_AVAILABILITY) {
        emitToRooms([ROOMS.menu(businessProfileId)], EVENTS.MENU_CHANGED, { businessProfileId });
    }
    let locations = [];
    try {
        locations = await prisma.businessLocation.findMany({ where: { businessProfileId }, select: { id: true } });
    } catch (err) {
        logger.warn({ err }, '[liveChannels] could not list branches for a kitchen event');
    }
    emitToRooms([ROOMS.businessKitchen(businessProfileId), ...locations.map((l) => ROOMS.branchKitchen(businessProfileId, l.id))], event, payload);
}

function emitTab(tab, event, payload) {
    if (!tab?.id) return;
    emitToRooms([
        ROOMS.tab(tab.id),
        tab.tableId ? ROOMS.table(tab.tableId) : null,
        tab.customerId != null ? ROOMS.user(tab.customerId) : null,
    ], event, payload);
}

// One person's own room (the waiter's buzz).
function emitUser(userId, event, payload) {
    if (userId == null) return;
    emitToRooms([ROOMS.user(userId)], event, payload);
}

function emitTrip(tripId, payload) {
    if (!tripId) return;
    emitToRooms([ROOMS.trip(tripId)], EVENTS.TRIP_UPDATED, payload);
}

// A store order: staff in the business's orders room, and the customer.
function emitBusinessOrder(businessProfileId, customerId, event, payload) {
    emitToRooms([
        businessProfileId ? ROOMS.businessOrders(businessProfileId) : null,
        customerId != null ? ROOMS.user(customerId) : null,
    ], event, payload);
}

// ── Join authorisation ───────────────────────────────────────────────────────

const deny = (code) => ({ ok: false, code });
const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64;

// An administrator works in Azaman's own testing businesses as their owner
// would, so the live rooms open to them there and in no other business. The
// one rule decides (middleware/requirePermission).
async function testingAdminContext(prisma, userId, businessProfileId) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { isTesting: true } });
    if (!business?.isTesting) return null;
    const { authorizeAdminImpersonation } = require('../../middleware/requirePermission');
    const decision = await authorizeAdminImpersonation(prisma, { id: userId }, 'POST', { isTestingBusiness: true });
    return decision.ok ? { businessProfileId, permissions: ['*'], isOwner: true } : null;
}

// `about` is the business whose room is asked for, when that is known.
async function staffContext(prisma, userId, requestedBusinessId = null, about = requestedBusinessId) {
    const { resolveBusinessContext, resolvePermissions } = require('../../middleware/requirePermission');
    const context = await resolveBusinessContext(prisma, { id: userId }, { requestedBusinessId });
    if (about && context?.businessProfileId !== about) {
        const testing = await testingAdminContext(prisma, userId, about);
        if (testing) return testing;
    }
    if (!context) return null;
    const permissions = await resolvePermissions(prisma, userId, context.businessProfileId);
    return { businessProfileId: context.businessProfileId, permissions, isOwner: context.isBusinessOwner };
}

const holdsAny = (permissions, keys) => permissions.includes('*') || keys.some((k) => permissions.includes(k));

async function authorizeKitchen(prisma, userId, { locationId } = {}) {
    const staff = await staffContext(prisma, userId);
    if (!staff || !holdsAny(staff.permissions, KITCHEN_RIGHTS)) return deny('FORBIDDEN');
    if (locationId != null && locationId !== '') {
        if (!isId(locationId)) return deny('NOT_FOUND');
        const location = await prisma.businessLocation.findFirst({
            where: { id: locationId, businessProfileId: staff.businessProfileId },
            select: { id: true },
        });
        if (!location) return deny('NOT_FOUND');
        return { ok: true, rooms: [ROOMS.branchKitchen(staff.businessProfileId, locationId)], businessProfileId: staff.businessProfileId };
    }
    return { ok: true, rooms: [ROOMS.businessKitchen(staff.businessProfileId)], businessProfileId: staff.businessProfileId };
}

async function authorizeTab(prisma, userId, { tabId } = {}) {
    if (!isId(tabId)) return deny('NOT_FOUND');
    const tab = await prisma.dineInTab.findUnique({
        where: { id: tabId },
        select: { id: true, businessProfileId: true, customerId: true },
    });
    if (!tab) return deny('NOT_FOUND');
    if (tab.customerId != null && tab.customerId === userId) return { ok: true, rooms: [ROOMS.tab(tab.id)] };
    // A friend sharing the host's table bill (an ACTIVE guest) follows the
    // same tab live. Required here, not at the top, to keep the socket layer
    // free of a load-order cycle with the services.
    const { isActiveGuest } = require('../../services/sharedBillService');
    if (await isActiveGuest(prisma, tab.id, userId)) return { ok: true, rooms: [ROOMS.tab(tab.id)] };
    const staff = await staffContext(prisma, userId, null, tab.businessProfileId);
    if (staff && staff.businessProfileId === tab.businessProfileId && holdsAny(staff.permissions, TAB_RIGHTS)) {
        return { ok: true, rooms: [ROOMS.tab(tab.id)] };
    }
    return deny('NOT_FOUND');
}

async function authorizeTable(prisma, userId, { tableId } = {}) {
    if (!isId(tableId)) return deny('NOT_FOUND');
    const table = await prisma.businessTable.findUnique({
        where: { id: tableId },
        select: { id: true, location: { select: { businessProfileId: true } } },
    });
    if (!table) return deny('NOT_FOUND');
    const staff = await staffContext(prisma, userId, null, table.location?.businessProfileId);
    if (staff && staff.businessProfileId === table.location?.businessProfileId && holdsAny(staff.permissions, TABLE_RIGHTS)) {
        return { ok: true, rooms: [ROOMS.table(table.id)] };
    }
    return deny('NOT_FOUND');
}

async function authorizeTrip(prisma, userId, { tripId } = {}) {
    if (!isId(tripId)) return deny('NOT_FOUND');
    const trip = await prisma.transitTrip.findUnique({ where: { id: tripId }, select: { id: true, businessProfileId: true } });
    if (!trip) return deny('NOT_FOUND');
    const booking = await prisma.transitBooking.findFirst({
        where: { tripId: trip.id, customerId: userId },
        select: { id: true },
    });
    if (booking) return { ok: true, rooms: [ROOMS.trip(trip.id)] };
    const staff = await staffContext(prisma, userId, null, trip.businessProfileId);
    if (staff && staff.businessProfileId === trip.businessProfileId && holdsAny(staff.permissions, TRIP_RIGHTS)) {
        return { ok: true, rooms: [ROOMS.trip(trip.id)] };
    }
    return deny('NOT_FOUND');
}

// No businessProfileId: the caller's default business (the business portal and
// older apps). Any value that is present is a selection, so null, '' or a
// non-string is refused rather than read as "the default".
async function authorizeBusinessOrders(prisma, userId, { businessProfileId } = {}) {
    const named = businessProfileId !== undefined;
    if (named && !isId(businessProfileId)) return deny('FORBIDDEN');
    const staff = await staffContext(prisma, userId, named ? businessProfileId : null);
    if (named && staff && staff.businessProfileId !== businessProfileId) return deny('FORBIDDEN');
    if (!staff || !holdsAny(staff.permissions, ORDER_RIGHTS)) return deny('FORBIDDEN');
    // This room carries orders for the whole business. Apply the same
    // outlet rule as the HTTP orders feed before subscribing.
    const { outletScopingEnabled } = require('../../config/accessFlags');
    if (outletScopingEnabled()) {
        const { resolveOutletScope } = require('../../services/access/outletScope');
        const scope = await resolveOutletScope(prisma, {
            userId, businessProfileId: staff.businessProfileId, isOwner: staff.isOwner,
        });
        if (scope.limited) return deny('FORBIDDEN');
    }
    return { ok: true, rooms: [ROOMS.businessOrders(staff.businessProfileId)], businessProfileId: staff.businessProfileId };
}

// Leaving needs no check: a socket can only leave rooms it is in. The room is
// derived the same way as for a join, so a leave cannot name another room.
const leaveRooms = {
    kitchen: (socket, data) => {
        for (const room of socket.rooms || []) {
            if (!room.endsWith('_kitchen')) continue;
            const wantsBranch = isId(data?.locationId);
            if (!wantsBranch || room.includes(`_loc_${data.locationId}_`)) socket.leave(room);
        }
    },
    tab: (socket, data) => { if (isId(data?.tabId)) socket.leave(ROOMS.tab(data.tabId)); },
    table: (socket, data) => { if (isId(data?.tableId)) socket.leave(ROOMS.table(data.tableId)); },
    trip: (socket, data) => { if (isId(data?.tripId)) socket.leave(ROOMS.trip(data.tripId)); },
};

// Leaves every store's orders room, except `keep` when given.
function leaveOrderRooms(socket, keep = null) {
    for (const room of socket.rooms || []) {
        if (room.endsWith('_orders') && room !== keep) socket.leave(room);
    }
}

const boardRoom = (id) => 'kitchen_board:' + id;

// An explicit subscription keeps legacy kitchen clients on their existing
// protocol. A rejected switch must also stop notifications for the old job.
function registerBoardHandlers(socket, prisma, userId) {
    let current;
    const clear = () => {
        if (current) socket.leave(boardRoom(current.id));
        current = null;
    };
    socket.on('leave_kitchen_board', (data) => {
        if (current && data?.businessProfileId === current.id) clear();
    });
    socket.on('join_kitchen_board', async (data, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const id = data?.businessProfileId;
        clear();
        if (!isId(id) || !/^[a-zA-Z0-9_-]+$/.test(id)) return reply(deny('FORBIDDEN'));
        const selection = { id };
        current = selection;
        try {
            const staff = await staffContext(prisma, userId, id);
            if (staff?.businessProfileId !== id || !holdsAny(staff.permissions,
                BOARD_RIGHTS)) return reply(deny('FORBIDDEN'));
            if (require('../../config/accessFlags').outletScopingEnabled()) {
                const scope = await require('../../services/access/outletScope').resolveOutletScope(prisma, {
                    userId, businessProfileId: id, isOwner: staff.isOwner,
                });
                if (scope.limited) return reply(deny('FORBIDDEN'));
            }
            if (current !== selection || socket.connected === false) return reply(deny('SUPERSEDED'));
            socket.join(boardRoom(id));
            return reply({ ok: true, businessProfileId: id });
        } catch (err) {
            logger.warn({ err }, '[liveChannels] kitchen board subscription failed');
            return reply(deny('UNAVAILABLE'));
        }
    });
}

const asObject = (data, key) => (data && typeof data === 'object' ? data : { [key]: data });

// The orders room follows the socket's latest request. Authorising a join waits
// on the database, so a slow answer for store A may arrive after the person
// left or switched to store B; it is then dropped (SUPERSEDED), not joined.
function registerOrdersHandlers(socket, { prisma, userId }) {
    // The request being followed: a new object for every change of store and
    // null after a leave. Repeated joins of one store share it, so none of
    // them cancels another.
    let current = null;

    socket.on('join_business_orders', async (data, ack) => {
        // emit('join_business_orders', ack) sends no payload at all.
        const reply = [ack, data].find((arg) => typeof arg === 'function') || (() => {});
        const selection = data == null || typeof data === 'function'
            ? {} : asObject(data, 'businessProfileId');
        const store = selection.businessProfileId;
        const named = store !== undefined;
        if (!current || current.store !== store) current = { store };
        const request = current;
        // Naming a store stops following any other at once, even if the named
        // one is then refused.
        if (named) leaveOrderRooms(socket, isId(store) ? ROOMS.businessOrders(store) : null);
        try {
            const decision = await authorizeBusinessOrders(prisma, userId, selection);
            // A socket that closed meanwhile must not be put back in a room.
            if (current !== request || socket.connected === false) return reply(deny('SUPERSEDED'));
            if (!decision.ok) {
                if (named) leaveOrderRooms(socket);
                return reply(deny(decision.code));
            }
            const [room] = decision.rooms;
            leaveOrderRooms(socket, room);
            socket.join(room);
            return reply({ ok: true, rooms: decision.rooms });
        } catch (err) {
            logger.warn({ err, event: 'join_business_orders' }, '[liveChannels] join failed');
            return reply(deny('UNAVAILABLE'));
        }
    });

    socket.on('leave_business_orders', (data, ack) => {
        const store = data == null || typeof data === 'function'
            ? undefined : asObject(data, 'businessProfileId').businessProfileId;
        // A late leave for store A does not undo a newer choice of store B.
        const stale = isId(store) && isId(current?.store) && current.store !== store;
        if (!stale) {
            current = null;
            leaveOrderRooms(socket);
        }
        const reply = [ack, data].find((arg) => typeof arg === 'function');
        if (reply) reply({ ok: true });
    });
}

// Keep the menu separate from branch ticket subscriptions. A failed switch
// or a leave while permission checks run must not retain the previous room.
function registerMenuHandlers(socket, { prisma, userId }) {
    let current = null;
    function clear() {
        if (current) socket.leave(ROOMS.menu(current.id));
        current = null;
    }
    socket.on('join_business_menu', async (data, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const id = data?.businessProfileId;
        clear();
        if (!isId(id) || !/^[a-zA-Z0-9_-]+$/.test(id)) return reply(deny('FORBIDDEN'));
        const request = { id };
        current = request;
        try {
            const staff = await staffContext(prisma, userId, id);
            if (current !== request || socket.connected === false) return reply(deny('SUPERSEDED'));
            if (staff?.businessProfileId !== id || !holdsAny(staff.permissions, MENU_RIGHTS)) {
                return reply(deny('FORBIDDEN'));
            }
            socket.join(ROOMS.menu(id));
            return reply({ ok: true, businessProfileId: id });
        } catch (err) {
            logger.warn({ err }, '[liveChannels] menu subscription failed');
            return reply(deny('UNAVAILABLE'));
        }
    });
    socket.on('leave_business_menu', (data) => {
        if (current && data?.businessProfileId === current.id) clear();
    });
}

// ── After a person's access changed ──────────────────────────────────────────
// Rights are checked on joining, so a phone that was already in a room went on
// receiving after its person was paused, removed or lost a right.

/** May this person stay in `room` with the rights they now hold at this business? */
async function mayStayIn(prisma, room, { userId, businessProfileId, permissions }) {
    const biz = businessProfileId;
    if (room === ROOMS.businessOrders(biz)) return holdsAny(permissions, ORDER_RIGHTS);
    if (room === ROOMS.businessKitchen(biz) || room.startsWith(`biz_${biz}_loc_`)) return holdsAny(permissions, KITCHEN_RIGHTS);
    if (room === boardRoom(biz)) return holdsAny(permissions, BOARD_RIGHTS);
    if (room === ROOMS.menu(biz)) return holdsAny(permissions, MENU_RIGHTS);
    if (room.startsWith(ROOMS.tab(''))) {
        const tab = await prisma.dineInTab.findUnique({
            where: { id: room.slice(ROOMS.tab('').length) },
            select: { id: true, businessProfileId: true, customerId: true },
        });
        if (!tab || tab.businessProfileId !== biz || holdsAny(permissions, TAB_RIGHTS) || tab.customerId === userId) return true;
        const { isActiveGuest } = require('../../services/sharedBillService');
        return Boolean(await isActiveGuest(prisma, tab.id, userId));
    }
    if (room.startsWith(ROOMS.table(''))) {
        const table = await prisma.businessTable.findUnique({
            where: { id: room.slice(ROOMS.table('').length) },
            select: { location: { select: { businessProfileId: true } } },
        });
        return table?.location?.businessProfileId !== biz || holdsAny(permissions, TABLE_RIGHTS);
    }
    if (room.startsWith(ROOMS.trip(''))) {
        const tripId = room.slice(ROOMS.trip('').length);
        const trip = await prisma.transitTrip.findUnique({ where: { id: tripId }, select: { businessProfileId: true } });
        if (trip?.businessProfileId !== biz || holdsAny(permissions, TRIP_RIGHTS)) return true;
        return Boolean(await prisma.transitBooking.findFirst({ where: { tripId, customerId: userId }, select: { id: true } }));
    }
    return true; // their own room, another business, a chat
}

/**
 * Takes a person's open phones out of the rooms of one business they may no
 * longer be in, and tells those phones to read their work again. Call after
 * the commit. If it cannot be checked the connections are closed: the phone
 * connects again and every join is checked.
 */
async function leaveLostRooms(prisma, { userId, businessProfileId }) {
    if (!io) return 0;
    let left = 0;
    try {
        const sockets = await io.in(ROOMS.user(userId)).fetchSockets();
        if (sockets.length) {
            const { resolvePermissions } = require('../../middleware/requirePermission');
            const permissions = await resolvePermissions(prisma, userId, businessProfileId);
            const known = new Map();
            for (const socket of sockets) {
                for (const room of [...socket.rooms]) {
                    if (!known.has(room)) known.set(room, await mayStayIn(prisma, room, { userId, businessProfileId, permissions }));
                    if (!known.get(room)) { socket.leave(room); left += 1; }
                }
            }
        }
    } catch (err) {
        logger.warn({ err, userId }, '[liveChannels] could not check rooms after a change of access; closing connections');
        try { io.in(ROOMS.user(userId)).disconnectSockets(true); } catch (e) { logger.error({ err: e }, '[liveChannels] could not close connections'); }
    }
    emitUser(userId, EVENTS.WORK_ACCESS_CHANGED, { businessProfileId });
    return left;
}

function registerLiveChannelHandlers(socket, { prisma, userId }) {
    const join = (event, key, authorize) => {
        socket.on(event, async (data, ack) => {
            const reply = typeof ack === 'function' ? ack : () => {};
            try {
                const decision = await authorize(prisma, userId, asObject(data, key));
                if (!decision.ok) return reply({ ok: false, code: decision.code });
                for (const room of decision.rooms) socket.join(room);
                return reply({ ok: true, rooms: decision.rooms });
            } catch (err) {
                logger.warn({ err, event }, '[liveChannels] join failed');
                return reply({ ok: false, code: 'UNAVAILABLE' });
            }
        });
    };
    registerBoardHandlers(socket, prisma, userId);
    join('join_business_kitchen', 'locationId', authorizeKitchen);
    join('join_dinein_tab', 'tabId', authorizeTab);
    join('join_dinein_table', 'tableId', authorizeTable);
    join('join_transit_trip', 'tripId', authorizeTrip);
    registerOrdersHandlers(socket, { prisma, userId });
    registerMenuHandlers(socket, { prisma, userId });

    const leave = (event, key, fn) => socket.on(event, (data, ack) => {
        fn(socket, asObject(data, key));
        if (typeof ack === 'function') ack({ ok: true });
    });
    leave('leave_business_kitchen', 'locationId', leaveRooms.kitchen);
    leave('leave_dinein_tab', 'tabId', leaveRooms.tab);
    leave('leave_dinein_table', 'tableId', leaveRooms.table);
    leave('leave_transit_trip', 'tripId', leaveRooms.trip);
}

module.exports = {
    ROOMS,
    EVENTS,
    setLiveIO,
    getLiveIO,
    emitKitchen,
    emitKitchenEverywhere,
    emitTab,
    emitUser,
    emitTrip,
    emitBusinessOrder,
    emitToRooms,
    registerLiveChannelHandlers,
    leaveLostRooms,
    _internal: { authorizeKitchen, authorizeTab, authorizeTable, authorizeTrip, authorizeBusinessOrders, kitchenRooms },
};
