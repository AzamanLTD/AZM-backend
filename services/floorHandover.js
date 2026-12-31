'use strict';

const { staffOnDuty } = require('./floorAttention');
const { usernames, announceFloor, ASSIGN_RIGHT } = require('./dineInFloorService');
const floorStaff = (tx, businessProfileId, now) =>
    staffOnDuty(tx, businessProfileId, now, undefined, { strictAssignments: true });
const reject = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const changed = () => reject(409, 'HANDOVER_CHANGED', 'This handover changed. Refresh the floor.');
const unavailable = () => reject(503, 'HANDOVERS_UNAVAILABLE', 'Table handovers are unavailable.');
const open = { in: ['OPEN', 'FINALIZED'] };
const columns = {
    id: true, locationId: true, waiterUserId: true, waiterAssignedAt: true,
    table: { select: { label: true } }, location: { select: { label: true } },
};

// Portal staff may not have an open floor snapshot. Never use guest names,
// phone numbers or the tab identifier as the visible handover label.
function venueLabel(tab) {
    const name = tab.table?.label?.trim();
    return name ? { label: [tab.location?.label?.trim(), name].filter(Boolean).join(' · ') } : {};
}
const lifetime = 10 * 60 * 1000;

async function run(db, fn) {
    if (!db.floorHandover) throw unavailable();
    try {
        return await db.$transaction(tx => fn(tx, new Date()), { isolationLevel: 'Serializable' });
    } catch (e) {
        if (e.code === 'P2021' || e.code === 'P2022') throw unavailable();
        if (e.code === 'P2034' || e.code === 'P2002') throw changed();
        throw e;
    }
}

// Unlike queue suggestions, a transfer needs an explicit matching shift
// location. A branchless shift can only take a branchless table.
function shift(staff, userId, location, expected) {
    const person = staff.find(s => s.userId === userId);
    return person?.shifts.find((s, i) => s.locationId === location &&
        (!expected || s.shiftId === expected) && person.can[i](location))?.shiftId;
}

function current(h, tab, staff, now) {
    return tab && h.expiresAt > now && h.locationId === tab.locationId &&
        tab.waiterUserId === h.fromUserId &&
        tab.waiterAssignedAt?.getTime() === h.assignedAt?.getTime() &&
        shift(staff, h.fromUserId, tab.locationId, h.fromShiftId) &&
        shift(staff, h.toUserId, tab.locationId, h.toShiftId);
}

// The manager sees only unresolved tables, without either party's
// explanation or contact details. The latest offer supersedes earlier ones.
async function unresolved(tx, businessProfileId, userId, staff, now) {
    const owner = await tx.businessProfile.findFirst({ where: { id: businessProfileId, userId }, select: { id: true } });
    const outlets = new Set();
    if (!owner) {
        const worker = staff.find(w => w.userId === userId);
        worker?.shifts.forEach((s, i) => {
            if (s.shiftId && s.employeeId && s.locationId && ['MANAGER', 'SUPERVISOR'].includes(s.role) &&
                worker.can[i](s.locationId, [ASSIGN_RIGHT])) outlets.add(s.locationId);
        });
        if (!outlets.size) return [];
    }
    const tabs = await tx.dineInTab.findMany({
        where: { businessProfileId, status: open, waiterUserId: { not: null },
            ...(!owner && { locationId: { in: [...outlets] } }) }, select: columns,
    });
    if (!tabs.length) return [];
    const latest = await tx.floorHandover.findMany({
        where: { businessProfileId, tabId: { in: tabs.map(t => t.id) } },
        distinct: ['tabId'], orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const byId = new Map(tabs.map(t => [t.id, t]));
    const alerts = [];
    for (const h of latest) {
        const t = byId.get(h.tabId);
        if (!t || (!owner && !outlets.has(t.locationId)) || t.locationId !== h.locationId || t.waiterUserId !== h.fromUserId ||
            t.waiterAssignedAt?.getTime() !== h.assignedAt?.getTime()) continue;
        let reason = h.status;
        if (h.status === 'PENDING') {
            if (current(h, t, staff, now)) continue;
            reason = h.expiresAt <= now ? 'EXPIRED' : 'SHIFT_UNAVAILABLE';
        } else if (h.status !== 'DECLINED' && h.status !== 'EXPIRED') continue;
        alerts.push({ tabId: t.id, waiterUserId: t.waiterUserId, ...venueLabel(t), reason });
    }
    return alerts;
}

async function list(db, businessProfileId, userId, { canAssign = false } = {}) {
    return run(db, async (tx, now) => {
        const staff = await floorStaff(tx, businessProfileId, now);
        const review = canAssign ? await unresolved(tx, businessProfileId, userId, staff, now) : [];
        if (!staff.some(s => s.userId === userId)) return { offers: [], eligible: [], review };
        const pending = await tx.floorHandover.findMany({ where: {
            businessProfileId, status: 'PENDING', expiresAt: { gt: now },
            OR: [{ fromUserId: userId }, { toUserId: userId }],
        } });
        const tabs = await tx.dineInTab.findMany({ where: {
            businessProfileId, status: open,
            OR: [{ waiterUserId: userId }, { id: { in: pending.map(h => h.tabId) } }],
        }, select: columns });
        const byId = new Map(tabs.map(t => [t.id, t]));
        const active = pending.filter(h => current(h, byId.get(h.tabId), staff, now));
        const taken = new Set(active.map(h => h.tabId));
        const names = await usernames(tx, staff.map(s => s.userId));
        const peer = id => ({ id, username: names.get(id) || null });
        const offers = active.map(h => ({
            id: h.id, tabId: h.tabId, expiresAt: h.expiresAt, ...venueLabel(byId.get(h.tabId)),
            direction: h.fromUserId === userId ? 'OUT' : 'IN',
            peer: peer(h.fromUserId === userId ? h.toUserId : h.fromUserId),
        }));
        const eligible = [];
        for (const t of tabs) {
            if (t.waiterUserId !== userId || taken.has(t.id) || !shift(staff, userId, t.locationId)) continue;
            const peers = staff.filter(s => s.userId !== userId && shift(staff, s.userId, t.locationId))
                .map(s => peer(s.userId));
            if (peers.length) eligible.push({ tabId: t.id, peers, ...venueLabel(t) });
        }
        return { offers, eligible, review };
    });
}

const table = (tx, businessProfileId, id) => tx.dineInTab.findFirst({
    where: { id, businessProfileId, status: open }, select: columns,
});

// Only nudge the other participant after commit. The phone refetches
// under its own current rights. A socket outage cannot undo a decision.
function refreshPeer(userId, businessProfileId) {
    if (!userId) return;
    try {
        const live = require('../src/sockets/liveChannels');
        live.emitUser(userId, live.EVENTS.FLOOR_TAB_UPDATED, { businessProfileId });
    } catch {
        // The normal floor refresh also retrieves the pending offers.
    }
}

async function offer(db, businessProfileId, userId, { tabId, toUserId }) {
    if (typeof tabId !== 'string' || !tabId.trim() || !Number.isSafeInteger(toUserId) ||
        toUserId <= 0 || toUserId === userId) throw changed();
    const offered = await run(db, async (tx, now) => {
        const tab = await table(tx, businessProfileId, tabId);
        if (tab?.waiterUserId !== userId) throw changed();
        const staff = await floorStaff(tx, businessProfileId, now);
        const fromShiftId = shift(staff, userId, tab.locationId);
        const toShiftId = shift(staff, toUserId, tab.locationId);
        if (!fromShiftId || !toShiftId) throw changed();
        const where = { businessProfileId, tabId, status: 'PENDING' };
        const old = await tx.floorHandover.findFirst({ where });
        if (old) {
            if (current(old, tab, staff, now)) {
                if (old.toUserId !== toUserId) throw changed();
                return { id: old.id, status: old.status, existing: true };
            }
            const status = old.expiresAt <= now ? 'EXPIRED' : 'SUPERSEDED';
            const updated = await tx.floorHandover.updateMany({ where: { ...where, id: old.id },
                data: { status, decidedAt: now } });
            if (updated.count !== 1) throw changed();
        }
        return tx.floorHandover.create({ data: {
            businessProfileId, tabId, locationId: tab.locationId, assignedAt: tab.waiterAssignedAt,
            fromUserId: userId, toUserId, fromShiftId, toShiftId,
            createdAt: now, expiresAt: new Date(+now + lifetime),
        }, select: { id: true, status: true } });
    });
    if (!offered.existing) refreshPeer(toUserId, businessProfileId);
    return { id: offered.id, status: offered.status };
}

async function decide(db, businessProfileId, userId, { id, decision }) {
    const outcomes = new Map([['ACCEPT', 'ACCEPTED'], ['DECLINE', 'DECLINED'], ['CANCEL', 'CANCELLED']]);
    const status = outcomes.get(decision);
    if (!status || typeof id !== 'string' || !id.trim()) throw changed();
    const result = await run(db, async (tx, now) => {
        const actor = decision === 'CANCEL' ? { fromUserId: userId } : { toUserId: userId };
        const where = { id, businessProfileId, ...actor, status: 'PENDING', expiresAt: { gt: now } };
        const h = await tx.floorHandover.findFirst({ where });
        if (!h) throw changed();
        const tab = await table(tx, businessProfileId, h.tabId);
        const staff = await floorStaff(tx, businessProfileId, now);
        if (!current(h, tab, staff, now)) throw changed();
        const updated = await tx.floorHandover.updateMany({ where, data: { status, decidedAt: now } });
        if (updated.count !== 1) throw changed();
        if (decision !== 'ACCEPT') return { peer: decision === 'CANCEL' ? h.toUserId : h.fromUserId };
        const moved = await tx.dineInTab.updateMany({
            where: { id: h.tabId, businessProfileId, status: open, locationId: h.locationId,
                waiterUserId: h.fromUserId, waiterAssignedAt: h.assignedAt },
            data: { waiterUserId: userId, waiterAssignedAt: now },
        });
        if (moved.count !== 1) throw changed();
        const names = await usernames(tx, [userId]);
        return { businessProfileId, tabId: h.tabId, locationId: h.locationId,
            waiter: { id: userId, username: names.get(userId) || null } };
    });
    if (result.tabId) announceFloor(result);
    else refreshPeer(result.peer, businessProfileId);
    return { id, status };
}

module.exports = { list, offer, decide };
