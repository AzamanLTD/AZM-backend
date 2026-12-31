'use strict';

const { normalizePermissions } = require('../config/permissionTemplates');
const { employeeRights } = require('./access/effectiveRights');
const { scopeOf } = require('./access/outletScope');
const { billRequestedAt } = require('./dineInBillRequestService');

const rights = ['restaurant.floor.serve', 'restaurant.dinein.manage'];
const TURN_MS = 120000;

// Use the open clock record, including late starts. Never infer attendance
// from a schedule, a device near the restaurant, or ownership alone.
async function staffOnDuty(db, businessProfileId, now, required = rights, { strictAssignments = false } = {}) {
    const rows = await db.shift.findMany({
        where: { businessProfileId, status: { in: ['CLOCKED_IN', 'LATE'] },
            clockInTime: strictAssignments ? { lte: now } : { not: null }, clockOutTime: null,
            employee: { status: 'ACTIVE', businessProfileId } },
        select: { id: true, employeeId: true, userId: true, locationId: true, employee: { select: {
            userId: true, businessProfileId: true, permissions: true, role: true, status: true,
            roleAssignments: { include: { role: true } },
        } } },
        orderBy: [{ clockInTime: 'asc' }, { id: 'asc' }],
    });
    const staff = new Map();
    for (const { id: shiftId, employeeId, userId, locationId, employee } of rows) {
        if (employee.userId !== userId || employee.businessProfileId !== businessProfileId || employee.status !== 'ACTIVE') continue;
        const keys = normalizePermissions(employee.permissions || []);
        const stored = key => keys.includes(key) || (employee.permissions || []).includes('*');
        if (!required.some(stored)) continue;
        const effective = employeeRights(employee, now, { strictAssignments });
        const scope = scopeOf(effective);
        if (!staff.has(userId)) staff.set(userId, { userId, load: 0, can: [], shifts: [] });
        staff.get(userId).shifts.push({ shiftId, locationId, employeeId, role: employee.role });
        // Additional grants must come from this shift's employee and outlet.
        staff.get(userId).can.push((id, also = []) => (!locationId || locationId === id)
            && ((!strictAssignments && effective.source === 'stored') || required.some(k => scope.can(k, id)))
            && also.every(k => stored(k) && scope.can(k, id)));
    }
    return [...staff.values()];
}

// A suggestion never claims a table. Independently polling devices compute
// the same queue from the same ordered rows. The conditional claim is final.
function distribute(staff, tabs, bills, userId, now) {
    const alerts = [];
    const assigned = new Map(staff.map(s => [s.userId, s]));
    for (const t of tabs) {
        const server = assigned.get(t.waiterUserId);
        if (server) server.load++;
    }
    for (const t of tabs) {
        const bill = bills.get(t.id);
        const ready = t.kitchenOrders.find(o => o.status === 'READY');
        const pending = t.kitchenOrders.find(o => o.status === 'PENDING');
        const kind = bill ? 'BILL' : ready ? 'READY' : pending ? 'ORDER'
            : t.openedVia === 'TABLE_QR' && t.waiterUserId == null ? 'ARRIVAL' : null;
        if (!kind) continue;
        const eligible = staff.filter(s => s.can.some(allows => allows(t.locationId)));
        if (!eligible.length) continue;
        if (t.waiterUserId != null) {
            if (t.waiterUserId !== userId || !eligible.some(s => s.userId === userId)) continue;
        } else {
            const since = bill || ready?.readyAt || pending?.createdAt || t.openedAt;
            const turn = Math.max(0, Math.floor((now - since) / TURN_MS));
            eligible.sort((a, b) => a.load - b.load);
            const next = eligible[turn % eligible.length];
            next.load++;
            if (next.userId !== userId) continue;
        }
        alerts.push({ tabId: t.id, tableName: t.table?.label || null, kind, mine: t.waiterUserId === userId,
            ...(kind === 'READY' && ready.id ? { ticketId: ready.id } : {}) });
    }
    return alerts;
}

function estimateFor(tab, ticket) {
    if (tab.status !== 'OPEN' || ticket.locationId !== tab.locationId ||
        !['NEW', 'PREPARING'].includes(ticket.status) || !(ticket.prepTimeMinutes > 0) || !ticket.sentAt) return null;
    return new Date(+ticket.sentAt + ticket.prepTimeMinutes * 60000);
}

// Load only tickets this waiter may see, in one read. A ticket can have
// several dishes at different stages. Leave out dishes already on the pass
// and never forward customer notes, choices or allergy details in an alert.
async function addEstimateDishes(db, businessProfileId, userId, estimates) {
    if (!estimates.length) return;
    const byTicket = new Map(estimates.map(estimate => [estimate.ticketId, estimate]));
    const lines = await db.kitchenOrderItem.findMany({
        where: {
            kitchenOrderId: { in: [...byTicket.keys()] },
            status: { in: ['NEW', 'PREPARING'] },
            kitchenOrder: { is: {
                businessProfileId, status: { in: ['NEW', 'PREPARING'] },
                dineInTab: { is: { businessProfileId, status: 'OPEN', waiterUserId: userId } },
            } },
        },
        select: { kitchenOrderId: true, name: true, quantity: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    for (const { kitchenOrderId, name, quantity } of lines) {
        const estimate = byTicket.get(kitchenOrderId);
        if (!estimate || !name.trim() || !Number.isInteger(quantity) || quantity < 1) continue;
        (estimate.dishes ??= []).push({ name: name.trim(), quantity });
    }
}

async function attention(db, businessProfileId, userId, now = new Date()) {
    const staff = await staffOnDuty(db, businessProfileId, now);
    if (!staff.some(s => s.userId === userId)) return { onDuty: false, alerts: [] };
    const tabs = await db.dineInTab.findMany({
        where: { businessProfileId, status: 'OPEN' },
        orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
        select: {
            id: true, status: true, businessProfileId: true, openedAt: true, openedVia: true, locationId: true,
            waiterUserId: true, table: { select: { label: true } },
            kitchenOrders: { where: { businessProfileId, OR: [
                { status: { in: ['PENDING', 'READY'] } },
                { status: { in: ['NEW', 'PREPARING'] }, prepTimeMinutes: { gt: 0 } },
            ] },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { id: true, locationId: true, ticketNumber: true, sentAt: true, prepTimeMinutes: true,
                    status: true, readyAt: true, createdAt: true } },
        },
    });
    const bills = await billRequestedAt(db, tabs);
    const alerts = distribute(staff, tabs, bills, userId, now);
    // Keep estimates separate. Existing portal clients reject unfamiliar alert
    // kinds, and a new estimate should never replace a bill or a ready dish.
    const estimates = [];
    const waiter = staff.find(s => s.userId === userId);
    for (const tab of tabs) {
        if (tab.waiterUserId !== userId || !waiter.can.some(allows => allows(tab.locationId))) continue;
        for (const ticket of tab.kitchenOrders) {
            const readyBy = estimateFor(tab, ticket);
            if (!readyBy) continue;
            estimates.push({
                tabId: tab.id, tableName: tab.table?.label || null, ticketId: ticket.id,
                ticketNumber: ticket.ticketNumber, readyBy,
            });
        }
    }
    await addEstimateDishes(db, businessProfileId, userId, estimates);
    return { onDuty: true, alerts, ...(estimates.length ? { estimates } : {}) };
}

module.exports = { attention, staffOnDuty, distribute, estimateFor };
