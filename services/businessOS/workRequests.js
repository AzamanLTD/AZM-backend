// services/businessOS/workRequests.js
// =============================================================================
// Requests staff make about their work, and the answers: time off, and cover
// for a shift. The rules are in timeOffService and shiftService; this adds the
// record of who answered, and tells the people it concerns after the commit.
//
// `act` is made from the session: people.actOf.
// =============================================================================
'use strict';

const { TimeOffService } = require('./timeOffService');
const { ShiftService } = require('./shiftService');
const { logBusinessAudit } = require('../../utils/businessAudit');
const { audit } = require('../../utils/audit');
const { NAME_SELECT, nameOf } = require('./employeeFields');
const notices = require('./workNotices');

const TX = { maxWait: 10_000, timeout: 20_000 };
const lockSchedule = (tx, employeeId) => new ShiftService(tx)._lockEmployeeSchedule(tx, employeeId);

/** `by`: who files it; tells those who can answer, except the one who files. */
async function askTimeOff(app, { by, ...request }) {
    const made = await app.get('prisma').$transaction(async (tx) => {
        // Two requests at once, or a shift planned at this moment, wait in turn.
        await lockSchedule(tx, request.employeeId);
        return new TimeOffService(tx).requestTimeOff(request);
    }, TX);
    await notices.timeOffAsked(app, { request: made, by });
    return made;
}

async function answerTimeOff(app, act, requestId, { approve, managerNote }) {
    const { request, plannedShifts } = await app.get('prisma').$transaction(async (tx) => {
        const row = await tx.timeOffRequest.findFirst({
            where: { id: String(requestId), businessProfileId: act.businessProfileId },
            select: { employeeId: true, employee: { select: { user: { select: NAME_SELECT } } } },
        });
        if (row) await lockSchedule(tx, row.employeeId);
        const service = new TimeOffService(tx);
        const done = approve
            ? await service.approveTimeOff(requestId, act.actor.id, managerNote, act.businessProfileId)
            : await service.rejectTimeOff(requestId, act.actor.id, managerNote, act.businessProfileId);
        await audit(tx, {
            actorId: act.actor.id,
            actorName: act.actor.name,
            action: approve ? 'TIME_OFF_APPROVED' : 'TIME_OFF_REFUSED',
            targetType: 'TIME_OFF',
            targetId: done.id,
            // Not the reason: it may be private.
            metadata: {
                name: nameOf(row?.employee?.user), startDate: done.startDate, endDate: done.endDate, type: done.type,
                businessProfileId: act.businessProfileId, _bizAudit: true,
            },
            ipAddress: act.ip,
        }, { throwOnError: true });
        // Shifts already planned for those days stay until a manager moves them.
        return { request: done, plannedShifts: approve ? await service.shiftsDuring(done) : 0 };
    }, TX);
    await notices.timeOffAnswered(app, { request, by: act.actor.id });
    return { request, plannedShifts };
}

/** Everything an answer about a swap says: its shift, and who asked. */
const swapFacts = (prisma, id) => prisma.shiftSwap.findUnique({
    where: { id },
    include: {
        requestingShift: { select: { startTime: true, endTime: true } },
        requestingEmployee: { select: { status: true, user: { select: NAME_SELECT } } },
        claimingEmployee: { select: { user: { select: NAME_SELECT } } },
    },
});

async function answerSwap(app, act, swapId, { approve, managerNote }) {
    const prisma = app.get('prisma');
    const service = new ShiftService(prisma);
    const swap = approve ? await service.approveShiftSwap(swapId, managerNote) : await service.rejectShiftSwap(swapId, managerNote);
    const facts = await swapFacts(prisma, swap.id);
    await logBusinessAudit(prisma, {
        businessProfileId: act.businessProfileId,
        actorId: act.actor.id,
        actorName: act.actor.name,
        action: approve ? 'SHIFT_SWAP_APPROVED' : 'SHIFT_SWAP_REFUSED',
        targetType: 'SHIFT_SWAP',
        targetId: swap.id,
        metadata: {
            name: nameOf(facts.requestingEmployee?.user),
            takenBy: facts.claimingEmployee ? nameOf(facts.claimingEmployee.user) : null,
            startTime: facts.requestingShift.startTime, endTime: facts.requestingShift.endTime,
        },
        ipAddress: act.ip,
    });
    await notices.swapAnswered(app, { swap: facts, by: act.actor.id });
    return swap;
}

module.exports = { askTimeOff, answerTimeOff, answerSwap };
