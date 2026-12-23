// services/presence/presentNowService.js
// =============================================================================
// "Present now" for a business: who is at its locations right now.
//
//   • customers — open CUSTOMER presence sessions, ONLY of people who chose to
//     let the place they are at see them (PresencePreference.shareWithVenue).
//     Everyone else is not listed and not counted.
//   • staff — open STAFF presence sessions, plus employees with a clocked-in
//     shift (at the location, or with no location on the shift), so the desk
//     sees who is working even before beacons are installed.
//
// Only the caller's own business is read (requirePermission resolves it).
// People rows carry the username and display name, nothing else.
// =============================================================================
'use strict';

const SHIFT_LOOKBACK_MS = 16 * 60 * 60 * 1000;

const iso = (d) => (d ? new Date(d).toISOString() : null);
const nameOf = (user) => (user && (user.displayName || user.username)) || 'Azaman member';

async function presentNow(prisma, businessProfileId, { locationId = null, now = new Date() } = {}) {
    const locationRows = await prisma.businessLocation.findMany({
        where: { businessProfileId },
        select: { id: true, label: true },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    const locations = locationRows.map((l) => ({ id: l.id, label: l.label }));
    const labelOf = new Map(locations.map((l) => [l.id, l.label]));
    const locFilter = locationId && labelOf.has(String(locationId)) ? String(locationId) : null;

    const open = { businessProfileId, endedAt: null, expiresAt: { gt: now } };
    if (locFilter) open.locationId = locFilter;

    const [customerSessions, staffSessions, shifts] = await Promise.all([
        prisma.presenceSession.findMany({
            where: { ...open, role: 'CUSTOMER', user: { presencePreference: { is: { shareWithVenue: true } } } },
            select: {
                id: true, userId: true, locationId: true, method: true, signal: true,
                startedAt: true, lastSeenAt: true, expiresAt: true,
                user: { select: { username: true, displayName: true } },
            },
            orderBy: { lastSeenAt: 'desc' },
            take: 200,
        }),
        prisma.presenceSession.findMany({
            where: { ...open, role: 'STAFF' },
            select: { userId: true, locationId: true, employeeId: true, startedAt: true },
            orderBy: { startedAt: 'asc' },
            take: 200,
        }),
        prisma.shift.findMany({
            where: {
                businessProfileId,
                status: 'CLOCKED_IN',
                clockOutTime: null,
                clockInTime: { gte: new Date(now.getTime() - SHIFT_LOOKBACK_MS) },
                ...(locFilter ? { OR: [{ locationId: locFilter }, { locationId: null }] } : {}),
            },
            select: { id: true, userId: true, employeeId: true, locationId: true, clockInTime: true },
            take: 200,
        }),
    ]);

    // Staff: one row per person, from their presence session and/or shift.
    const staffByUser = new Map();
    for (const s of staffSessions) {
        staffByUser.set(s.userId, {
            userId: s.userId, employeeId: s.employeeId, locationId: s.locationId,
            since: s.startedAt, viaPresence: true, onShift: false,
        });
    }
    for (const sh of shifts) {
        const row = staffByUser.get(sh.userId);
        if (row) {
            row.onShift = true;
            if (!row.employeeId) row.employeeId = sh.employeeId;
        } else {
            staffByUser.set(sh.userId, {
                userId: sh.userId, employeeId: sh.employeeId, locationId: sh.locationId,
                since: sh.clockInTime, viaPresence: false, onShift: true,
            });
        }
    }
    const userIds = [...staffByUser.keys()];
    const [employees, users] = userIds.length ? await Promise.all([
        prisma.businessEmployee.findMany({
            where: { businessProfileId, userId: { in: userIds } },
            select: { id: true, userId: true, role: true, title: true, status: true },
        }),
        prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, username: true, displayName: true } }),
    ]) : [[], []];
    const employeeOf = new Map(employees.map((e) => [e.userId, e]));
    const userOf = new Map(users.map((u) => [u.id, u]));

    const staff = [];
    for (const row of staffByUser.values()) {
        const e = employeeOf.get(row.userId);
        // A STAFF session is only ever opened for the owner or an ACTIVE
        // employee; someone whose employment ended since is not shown.
        if (e && e.status !== 'ACTIVE') continue;
        const u = userOf.get(row.userId);
        staff.push({
            employeeId: e ? e.id : null,
            userId: row.userId,
            displayName: nameOf(u),
            title: e ? e.title || null : null,
            role: e ? e.role : 'OWNER',
            locationId: row.locationId || null,
            locationLabel: row.locationId ? labelOf.get(row.locationId) || null : null,
            onShift: row.onShift,
            viaPresence: row.viaPresence,
            since: iso(row.since),
        });
    }
    staff.sort((a, b) => String(a.since).localeCompare(String(b.since)));

    const customers = customerSessions.map((s) => ({
        sessionId: s.id,
        userId: s.userId,
        displayName: nameOf(s.user),
        username: s.user ? s.user.username : null,
        locationId: s.locationId,
        locationLabel: labelOf.get(s.locationId) || null,
        method: s.method,
        signal: s.signal,
        since: iso(s.startedAt),
        lastSeenAt: iso(s.lastSeenAt),
        expiresAt: iso(s.expiresAt),
    }));

    return {
        generatedAt: now.toISOString(),
        locations,
        customers,
        staff,
        counts: { customers: customers.length, staff: staff.length },
    };
}

module.exports = { presentNow };
