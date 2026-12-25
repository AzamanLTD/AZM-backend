// services/businessOS/endAccess.js
// =============================================================================
// What must stop when a person's access here changes. Pausing, removing,
// changing a role and taking rights away used to change one row and nothing
// else: an open phone went on receiving orders, a paired phone went on
// scanning into the till, and planned shifts stayed with somebody who had left.
//
//   endAccess(tx, ...)     inside the change itself, all of it or none of it
//   afterCommit(app, ...)  the live connections, once it is saved
//
//   RIGHTS  rights were taken away: paired phones end.
//   PAUSE   paired phones end and an open shift is closed. Planned shifts,
//           swaps and time off stay for when they are resumed.
//   REMOVE  all of that, and: planned shifts become open for colleagues to
//           take, waiting swaps and time off are closed.
//
// An open shift is a request for cover from the person who left: colleagues
// see it where they already look for cover, take it, and a manager approves.
// =============================================================================
'use strict';

const pairings = require('../devicePairingService');
const { leaveLostRooms } = require('../../src/sockets/liveChannels');
const { normalizePermissions } = require('../../config/permissionTemplates');
const { finishShift, OPEN_SHIFT } = require('./shiftService');

const OPEN_REASON = 'Open shift';

const plannedAhead = (employeeId, businessProfileId, now) => ({ employeeId, businessProfileId, status: 'SCHEDULED', startTime: { gt: now } });

/** Closes the shift they have open now. The number of hours counts as usual. */
async function closeOpenShift(tx, { employee, businessProfileId, now }) {
    const open = await tx.shift.findFirst({ where: { employeeId: employee.id, businessProfileId, ...OPEN_SHIFT } });
    if (!open) return false;
    return Boolean(await finishShift(tx, open, { employee, businessProfileId, at: now }));
}

async function closeRequests(tx, { employee, businessProfileId, now }) {
    // Cover they had offered goes back to whoever asked for it.
    const offers = await tx.shiftSwap.findMany({
        where: { businessProfileId, claimingEmployeeId: employee.id, status: 'PENDING' },
        select: { id: true, requestingUserId: true, requestingShift: { select: { startTime: true, endTime: true } } },
    });
    await tx.shiftSwap.updateMany({
        where: { id: { in: offers.map((o) => o.id) }, status: 'PENDING' },
        data: { claimingEmployeeId: null, claimingUserId: null, claimingShiftId: null },
    });
    const timeOff = await tx.timeOffRequest.updateMany({
        where: { businessProfileId, employeeId: employee.id, status: 'PENDING' }, data: { status: 'CANCELLED' },
    });

    // Their own requests for cover. One a colleague has already agreed to stays
    // for the manager to approve, unless the colleague wanted a shift in return.
    const own = await tx.shiftSwap.findMany({
        where: { businessProfileId, requestingEmployeeId: employee.id, status: 'PENDING' },
        select: { id: true, requestingShiftId: true, claimingEmployeeId: true, claimingShiftId: true, claimingUserId: true, requestingShift: { select: { status: true, startTime: true, endTime: true } } },
    });
    const covered = own.filter((s) => s.claimingEmployeeId && !s.claimingShiftId
        && s.requestingShift.status === 'SCHEDULED' && s.requestingShift.startTime > now);
    const closed = own.filter((s) => !covered.includes(s));
    await tx.shiftSwap.updateMany({
        where: { id: { in: closed.map((s) => s.id) }, status: 'PENDING' }, data: { status: 'CANCELLED', respondedAt: now },
    });
    return {
        offers, timeOff: timeOff.count, swaps: closed.length,
        coveredShiftIds: covered.map((s) => s.requestingShiftId),
        refusedColleagues: closed.filter((s) => s.claimingUserId).map((s) => ({ id: s.id, userId: s.claimingUserId, requestingShift: s.requestingShift })),
    };
}

async function openPlannedShifts(tx, { employee, businessProfileId, now, except }) {
    const planned = await tx.shift.findMany({ where: plannedAhead(employee.id, businessProfileId, now), select: { id: true } });
    const free = planned.filter((s) => !except.includes(s.id));
    if (free.length) {
        await tx.shiftSwap.createMany({
            data: free.map((s) => ({
                businessProfileId, requestingShiftId: s.id, requestingEmployeeId: employee.id, requestingUserId: employee.userId, reason: OPEN_REASON,
            })),
        });
    }
    return planned.length;
}

/**
 * @param employee  the whole row as it was BEFORE the change, locked by the caller
 * @param act       'RIGHTS' | 'PAUSE' | 'REMOVE'
 * @param lost      the rights that were taken away (RIGHTS)
 * @param byUserId  who did it
 */
async function endAccess(tx, { employee, businessProfileId, act, lost = [], byUserId, now = new Date() }) {
    const gone = act !== 'RIGHTS';
    const done = { act, openShifts: 0, closedShift: false, endedPairings: [], closedSwaps: 0, closedTimeOff: 0, offers: [], refusedColleagues: [] };
    if (!gone && lost.length === 0) return done;
    done.endedPairings = await pairings.endForPerson(tx, {
        businessProfileId, userId: employee.userId, byUserId, now,
        started: gone || lost.includes('devices.manage'),
    });
    if (gone) done.closedShift = await closeOpenShift(tx, { employee, businessProfileId, now });
    if (act === 'REMOVE') {
        const closed = await closeRequests(tx, { employee, businessProfileId, now });
        done.closedSwaps = closed.swaps;
        done.closedTimeOff = closed.timeOff;
        done.offers = closed.offers;
        done.refusedColleagues = closed.refusedColleagues;
        done.openShifts = await openPlannedShifts(tx, { employee, businessProfileId, now, except: closed.coveredShiftIds });
    }
    return done;
}

/** Somebody came back: their planned shifts nobody has offered to take are theirs again. */
async function takeBackPlannedShifts(tx, { employee, businessProfileId, now = new Date() }) {
    const waiting = await tx.shiftSwap.updateMany({
        where: {
            businessProfileId, requestingEmployeeId: employee.id, status: 'PENDING', claimingEmployeeId: null, reason: OPEN_REASON,
            requestingShift: { employeeId: employee.id, status: 'SCHEDULED', startTime: { gt: now } },
        },
        data: { status: 'CANCELLED', respondedAt: now },
    });
    return waiting.count;
}

/** The live side, once the change is saved. Never throws. */
async function afterCommit(app, { userId, businessProfileId, endedPairings = [] }) {
    pairings.tellEnded(app.get('socketio') || app.get('io'), endedPairings);
    await leaveLostRooms(app.get('prisma'), { userId, businessProfileId });
}

/** What a pause or a removal would do now, for the question before it. */
async function effectOf(prisma, { employee, businessProfileId, now = new Date() }) {
    const { id: employeeId, userId } = employee;
    const [futureShifts, openShift, pairedPhones, waitingTimeOff, waitingSwaps] = await Promise.all([
        prisma.shift.count({ where: plannedAhead(employeeId, businessProfileId, now) }),
        prisma.shift.count({ where: { employeeId, businessProfileId, ...OPEN_SHIFT } }),
        pairings.countForPerson(prisma, { businessProfileId, userId, now }),
        prisma.timeOffRequest.count({ where: { businessProfileId, employeeId, status: 'PENDING' } }),
        prisma.shiftSwap.count({ where: { businessProfileId, requestingEmployeeId: employeeId, status: 'PENDING' } }),
    ]);
    return { futureShifts, openShift: openShift > 0, pairedPhones, waitingTimeOff, waitingSwaps };
}

/** The rights in `before` that are not in `after`. */
const lostRights = (before, after) => {
    const kept = new Set(normalizePermissions(after || []));
    if (kept.has('*')) return [];
    return normalizePermissions(before || []).filter((p) => !kept.has(p));
};

module.exports = { endAccess, takeBackPlannedShifts, afterCommit, effectOf, lostRights };
