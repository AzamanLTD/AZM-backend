// services/dineInWaiterBuzz.js
// =============================================================================
// The waiter's buzz (2026-12-08). When a dish of a table reaches the pass, the
// waiter looking after that table (DineInTab.waiterUserId) hears it on their
// phone: "Table 4: Jollof x2 ready". When a new dish waits for a waiter's
// confirmation (kitchen routing CONFIRM), that waiter hears it too.
//
// Called by kitchenRoutingService.announce() after every committed ticket
// change, with the tickets it just loaded. Sends:
//   • a live event to the waiter's own room (user_<id>):
//       waiter_pass_ready     { tabId, tableLabel, orderId, ticketNumber, lines, text }
//       waiter_confirm_needed { tabId, tableLabel, orderId, ticketNumber, lines, text }
//   • a push notification to the waiter's phone (FCM), when it has a token.
//
// A ticket that stays READY while something else on it changes would be
// announced again; the buzz goes out once per ticket per state (a small
// in-process memory, plus "readyAt within the last minute" for READY), so a
// waiter is not buzzed twice for the same dishes. Best effort: never throws.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const live = require('../src/sockets/liveChannels');
const { staffOnDuty } = require('./floorAttention');

const RECENT_MS = 60 * 1000;
const MEMORY_MAX = 2000;
const sent = new Map(); // `${orderId}:${state}` -> time

function remember(key) {
    if (sent.has(key)) return false;
    sent.set(key, Date.now());
    if (sent.size > MEMORY_MAX) {
        const cutoff = Date.now() - 10 * RECENT_MS;
        for (const [k, at] of sent) if (at < cutoff || sent.size > MEMORY_MAX) sent.delete(k);
    }
    return true;
}

const lineText = (items) => (items || [])
    .filter((i) => i.status !== 'CANCELLED')
    .map((i) => `${i.name} x${i.quantity || 1}`)
    .join(', ');

function tableName(order) {
    const label = order.dineInTab?.table?.label || order.tableNumber || order.dineInTab?.guestLabel;
    return label ? String(label) : 'A table';
}

function payloadFor(order, text) {
    return {
        tabId: order.dineInTabId,
        tableLabel: order.dineInTab?.table?.label || null,
        guestLabel: order.dineInTab?.guestLabel || null,
        orderId: order.id,
        ticketNumber: order.ticketNumber ?? null,
        status: order.status,
        lines: (order.items || [])
            .filter((i) => i.status !== 'CANCELLED')
            .map((i) => ({ itemId: i.id, tabItemId: i.dineInTabItemId || null, name: i.name, quantity: i.quantity || 1, status: i.status })),
        text,
    };
}

async function push(db, userId, title, body, data) {
    try {
        const user = await db.user.findUnique({ where: { id: userId }, select: { fcmToken: true } });
        if (!user?.fcmToken) return;
        const { sendPushNotification } = require('../utils/firebaseService');
        await sendPushNotification(user.fcmToken, title, body, data);
    } catch (err) {
        logger.warn({ err }, '[waiterBuzz] push failed');
    }
}

// tickets: rows in kitchenRoutingService's TICKET_INCLUDE shape.
// created: a Set of ticket ids that are new in this announcement.
async function buzzWaiters(db, tickets, { created = new Set() } = {}) {
    try {
        const rosters = new Map();
        for (const order of tickets || []) {
            const waiterId = order.dineInTab?.waiterUserId;
            if (waiterId == null || !order.dineInTabId || !order.businessProfileId) continue;
            if (order.status !== 'READY' && !(order.status === 'PENDING' && created.has(order.id))) continue;
            const dishes = lineText(order.items);
            if (!dishes) continue;
            if (!rosters.has(order.businessProfileId)) {
                rosters.set(order.businessProfileId, await staffOnDuty(db, order.businessProfileId, new Date()));
            }
            const roster = rosters.get(order.businessProfileId);
            if (!roster.some(s => s.userId === waiterId && s.can.some(allows => allows(order.locationId)))) continue;
            if (order.status === 'READY') {
                const readyAt = order.readyAt ? new Date(order.readyAt).getTime() : Date.now();
                if (Date.now() - readyAt > RECENT_MS) continue;
                if (!remember(`${order.id}:READY`)) continue;
                const text = `${tableName(order)}: ${dishes} ready`;
                live.emitUser(waiterId, live.EVENTS.WAITER_PASS_READY, payloadFor(order, text));
                await push(db, waiterId, 'Ready on the pass', text, { type: 'WAITER_PASS_READY', tabId: order.dineInTabId, orderId: order.id });
            } else if (order.status === 'PENDING' && created.has(order.id)) {
                if (!remember(`${order.id}:PENDING`)) continue;
                const text = `${tableName(order)}: ${dishes} waiting for you to confirm`;
                live.emitUser(waiterId, live.EVENTS.WAITER_CONFIRM_NEEDED, payloadFor(order, text));
                await push(db, waiterId, 'Confirm to the kitchen', text, { type: 'WAITER_CONFIRM_NEEDED', tabId: order.dineInTabId, orderId: order.id });
            }
        }
    } catch (err) {
        logger.warn({ err }, '[waiterBuzz] failed');
    }
}

module.exports = { buzzWaiters, _internal: { sent, lineText, tableName } };
