// services/dineInBillRequestService.js
// =============================================================================
// "Request bill" at a restaurant table.
//
// The customer at an OPEN tab asks for the bill from the app. The business
// gets a DINE_IN_BILL_REQUESTED notification (the bell of the owner and of the
// staff who serve tables, realtime), the waiter's phone buzzes, and
// every tab list shows when the table asked (billRequestedAt), so the waiter's
// screen shows the table waiting. Nothing about the tab or its money changes:
// the waiter still finalizes the bill as before.
//
// A tab asks at most once every REPEAT_AFTER_MS; asking again sooner answers
// the earlier request instead of notifying again.
// =============================================================================

const logger = require('../src/config/logger');
const { notifyDineInEvent } = require('./bizNotificationService');

const TYPE = 'DINE_IN_BILL_REQUESTED';
const REPEAT_AFTER_MS = 2 * 60 * 1000;

const fail = (status, code, message) => Object.assign(new Error(message), { httpStatus: status, code });

async function _latestRequest(prisma, { businessProfileId, tabId, since }) {
    return prisma.businessNotification.findFirst({
        where: {
            businessProfileId,
            type: TYPE,
            metadata: { path: ['tabId'], equals: tabId },
            ...(since ? { createdAt: { gte: since } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, createdAt: true },
    });
}

/** The customer asks for the bill on their own OPEN tab. */
async function requestBill(prisma, { tabId, customerId, io = null, now = new Date() }) {
    if (!tabId) throw fail(400, 'BAD_REQUEST', 'tabId is required.');
    const tab = await prisma.dineInTab.findUnique({
        where: { id: tabId },
        select: {
            id: true, status: true, customerId: true, businessProfileId: true, openedAt: true, locationId: true, waiterUserId: true,
            table: { select: { id: true, label: true } },
        },
    });
    // The host, or a guest at the host's table (shared bills).
    const atTable = tab && (tab.customerId === customerId
        || await require('./sharedBillService').isActiveGuest(prisma, tab.id, customerId));
    if (!atTable) throw fail(404, 'NOT_FOUND', 'Tab not found.');
    if (tab.status === 'FINALIZED') throw fail(409, 'BILL_READY', 'Your bill is ready. You can pay it now.');
    if (tab.status !== 'OPEN') throw fail(409, 'TAB_CLOSED', 'This tab is closed.');

    const recent = await _latestRequest(prisma, {
        businessProfileId: tab.businessProfileId, tabId, since: new Date(now.getTime() - REPEAT_AFTER_MS),
    });
    if (recent) return { success: true, requestedAt: recent.createdAt, alreadyRequested: true };

    // A table may be called "4" or "Table 4".
    const label = tab.table && tab.table.label ? String(tab.table.label).trim() : '';
    const table = !label ? 'A table' : /^\d+[a-z]?$/i.test(label) ? `Table ${label}` : label;
    const notification = await notifyDineInEvent(prisma, {
        businessProfileId: tab.businessProfileId,
        tabId,
        type: TYPE,
        title: `${table} asks for the bill`,
        body: `${table} would like the bill. Finalize the tab to send it.`,
        extraMetadata: { tableId: tab.table ? tab.table.id : null, tableLabel: tab.table ? tab.table.label : null },
        io,
    });
    if (!notification) {
        // The notification store refused it: say so rather than pretend.
        logger.error({ tabId }, '[dineInBillRequest] notification not written');
        throw fail(503, 'BILL_REQUEST_UNAVAILABLE', 'We could not reach the restaurant just now. Please ask your waiter.');
    }
    await require('./dineInWaiterBuzz').buzzBill(prisma, { tab, text: `${table} would like the bill` });
    return { success: true, requestedAt: notification.createdAt, alreadyRequested: false };
}

/**
 * When each tab last asked for the bill (since it opened), for tab lists.
 * Returns a Map tabId → Date. One query per business.
 */
async function billRequestedAt(prisma, tabs) {
    const out = new Map();
    const open = (tabs || []).filter((t) => t && t.id && t.businessProfileId && t.status === 'OPEN');
    if (!open.length) return out;
    const byBusiness = new Map();
    for (const t of open) {
        if (!byBusiness.has(t.businessProfileId)) byBusiness.set(t.businessProfileId, []);
        byBusiness.get(t.businessProfileId).push(t);
    }
    for (const [businessProfileId, list] of byBusiness) {
        const since = new Date(Math.min(...list.map((t) => new Date(t.openedAt || 0).getTime())));
        const ids = new Set(list.map((t) => t.id));
        const rows = await prisma.businessNotification.findMany({
            where: { businessProfileId, type: TYPE, createdAt: { gte: since } },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true, metadata: true },
            take: 500,
        });
        for (const r of rows) {
            const id = r.metadata && r.metadata.tabId;
            if (ids.has(id) && !out.has(id)) out.set(id, r.createdAt);
        }
    }
    return out;
}

/** The same tabs with billRequestedAt (null when the table has not asked). */
async function withBillRequests(prisma, tabs) {
    try {
        const map = await billRequestedAt(prisma, tabs);
        return (tabs || []).map((t) => (t ? { ...t, billRequestedAt: map.get(t.id) || null } : t));
    } catch (err) {
        // The tab list still answers; only the "asked for the bill" mark is missing.
        logger.error({ err }, '[dineInBillRequest] could not read bill requests');
        return tabs;
    }
}

module.exports = { requestBill, billRequestedAt, withBillRequests, TYPE, REPEAT_AFTER_MS };
