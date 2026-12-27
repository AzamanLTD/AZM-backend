// services/businessOS/workNotices.js
// =============================================================================
// What staff and managers are told about work. The words live here; sending is
// services/tellBusiness.js. Call after the commit. Nobody is told what they
// did themselves. Times are Ghana time.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { tellBusiness, tellWorker } = require('../tellBusiness');
const { roleLabel } = require('../../config/permissionWords');

const TZ = 'Africa/Accra';
const part = (options) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...options });
const DAY = part({ weekday: 'short', day: 'numeric', month: 'short' });
const TIME = part({ hour: '2-digit', minute: '2-digit', hour12: false });

const day = (at) => DAY.format(new Date(at)).replace(',', '');
/** "Fri 2 Jan, 08:00 to 16:00" */
const when = (shift) => `${day(shift.startTime)}, ${TIME.format(new Date(shift.startTime))} to ${TIME.format(new Date(shift.endTime))}`;
/** "Fri 2 Jan" or "Fri 2 Jan to Mon 5 Jan" */
const days = (request) => {
    const [from, to] = [day(request.startDate), day(request.endDate)];
    return from === to ? from : `${from} to ${to}`;
};
const withNote = (text, note) => (typeof note === 'string' && note.trim() ? `${text} "${note.trim().slice(0, 140)}"` : text);

/** One notice to one person about their own work; skipped when they did it. */
async function tell(app, { userId, by, businessProfileId, title, body, opens, ids }) {
    if (userId === null || userId === undefined || userId === by) return false;
    try {
        const business = await app.get('prisma').businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessName: true } });
        const place = business?.businessName || 'your work';
        return await tellWorker(app, { userId, businessProfileId, title, body: body(place), opens, ids });
    } catch (err) {
        logger.warn({ err, userId, opens }, '[workNotices] notice failed');
        return false;
    }
}

const PERSON_WORDS = {
    ADDED: (role) => ['You have a new job', (place) => `${place} added you as ${role}. Open Work to see it.`],
    ROLE: (role) => ['Your role changed', (place) => `You are now ${role} at ${place}.`],
    PAUSED: () => ['Your work is paused', (place) => `You cannot work at ${place} until they resume you. Ask them if this is a mistake.`],
    RESUMED: () => ['You can work again', (place) => `${place} resumed your work.`],
    REMOVED: () => ['You left the team', (place) => `You no longer work at ${place}. You can still read your payslips.`],
    RETURNED: (role) => ['Welcome back', (place) => `${place} brought you back as ${role}.`],
};

function personNotice(app, { kind, employee, businessProfileId, by }) {
    const [title, body] = PERSON_WORDS[kind](roleLabel(employee.role));
    return tell(app, { userId: employee.userId, by, businessProfileId, title, body, opens: 'PERSON', ids: { employeeId: employee.id } });
}

function shiftGiven(app, { userId, shift, by }) {
    return tell(app, {
        userId, by, businessProfileId: shift.businessProfileId, opens: 'PERSON', ids: { shiftId: shift.id, employeeId: shift.employeeId },
        title: 'You have a new shift', body: (place) => `${when(shift)} at ${place}.`,
    });
}

/** A rotation is one notice for each person, not one for each shift. */
async function shiftsGiven(app, { shifts, by }) {
    const each = new Map();
    for (const shift of shifts) each.set(shift.userId, [...(each.get(shift.userId) || []), shift]);
    for (const [userId, list] of each) {
        if (list.length === 1) { await shiftGiven(app, { userId, shift: list[0], by }); continue; }
        const first = list.reduce((a, b) => (new Date(b.startTime) < new Date(a.startTime) ? b : a));
        await tell(app, {
            userId, by, businessProfileId: first.businessProfileId, opens: 'PERSON', ids: { employeeId: first.employeeId },
            title: 'You have new shifts', body: (place) => `${list.length} shifts at ${place}. The first is ${when(first)}.`,
        });
    }
}

const taken = (app, { userId, shift, by }) => tell(app, {
    userId, by, businessProfileId: shift.businessProfileId, opens: 'PERSON', ids: { employeeId: shift.employeeId },
    title: 'A shift was taken off', body: (place) => `You no longer work ${when(shift)} at ${place}.`,
});

const sameTime = (a, b) => +new Date(a.startTime) === +new Date(b.startTime) && +new Date(a.endTime) === +new Date(b.endTime);

/** After a planned shift was edited: `was` before, `shift` now. */
async function shiftChanged(app, { was, shift, closedSwaps = [], by }) {
    // Whoever had offered to cover this shift is no longer needed.
    for (const swap of closedSwaps) {
        if (swap.claimingUserId && swap.claimingUserId !== shift.userId) {
            await tell(app, {
                userId: swap.claimingUserId, by, businessProfileId: shift.businessProfileId, opens: 'SWAP', ids: { swapId: swap.id },
                title: 'The shift stays as it was', body: (place) => `Somebody else works ${when(shift)} at ${place}. Your own shifts did not change.`,
            });
        }
    }
    if (shift.status !== 'SCHEDULED' || new Date(shift.endTime) < new Date()) return;
    if (was.userId !== shift.userId) {
        const old = await app.get('prisma').businessEmployee.findFirst({ where: { id: was.employeeId }, select: { status: true } }).catch(() => null);
        if (old?.status !== 'TERMINATED') await taken(app, { userId: was.userId, shift: { ...shift, ...was, businessProfileId: shift.businessProfileId }, by });
        await shiftGiven(app, { userId: shift.userId, shift, by });
        return;
    }
    if (sameTime(was, shift)) return;
    await tell(app, {
        userId: shift.userId, by, businessProfileId: shift.businessProfileId, opens: 'PERSON', ids: { shiftId: shift.id, employeeId: shift.employeeId },
        title: 'Your shift moved', body: (place) => `It is now ${when(shift)} at ${place}. It was ${when(was)}.`,
    });
}

async function shiftRemoved(app, { shift, by }) {
    if (!shift || shift.status !== 'SCHEDULED' || shift.employee?.status === 'TERMINATED' || new Date(shift.endTime) < new Date()) return;
    await taken(app, { userId: shift.userId, shift, by });
}

const askerName = async (prisma, userId) => {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { username: true, displayName: true } }).catch(() => null);
    return user?.displayName?.trim() || user?.username || 'Somebody';
};

/** Time off waits for an answer. Never the reason: it may be private. */
async function timeOffAsked(app, { request, by }) {
    const name = await askerName(app.get('prisma'), request.userId);
    return tellBusiness(app, {
        businessProfileId: request.businessProfileId, rights: ['shifts.approve_timeoff'], except: by ?? request.userId,
        title: 'Time off to answer', body: `${name} asks for ${days(request)} off.`, opens: 'TIME_OFF', ids: { requestId: request.id },
    });
}

/** The business says it paid somebody itself. No amount: a locked phone shows this. */
const wagesMarkedPaid = (app, { record, how, month, by }) => tell(app, {
    userId: record.userId, by, businessProfileId: record.businessProfileId, opens: 'PERSON', ids: { employeeId: record.employeeId },
    title: `Your ${month} wages`, body: (place) => `${place} says it paid you ${how}. If that is not right, tell them.`,
});

/** That was a mistake: the wages wait again. */
const wagesNotPaid = (app, { record, month, by }) => tell(app, {
    userId: record.userId, by, businessProfileId: record.businessProfileId, opens: 'PERSON', ids: { employeeId: record.employeeId },
    title: `Your ${month} wages`, body: (place) => `${place} took back that it paid you. These wages are still waiting.`,
});

const timeOffAnswered = (app, { request, by }) => tell(app, {
    userId: request.userId, by, businessProfileId: request.businessProfileId, opens: 'TIME_OFF', ids: { requestId: request.id },
    title: request.status === 'APPROVED' ? 'Your time off is approved' : 'Your time off was not approved',
    body: (place) => withNote(request.status === 'APPROVED' ? `You are off ${days(request)} at ${place}.` : `${place} could not give you ${days(request)}.`, request.managerNote),
});

/** A colleague agreed to cover: now a manager can answer, and the asker knows. */
async function swapOffered(app, { swap, by }) {
    const prisma = app.get('prisma');
    const [from, to] = await Promise.all([askerName(prisma, swap.requestingUserId), askerName(prisma, swap.claimingUserId)]);
    const open = swap.requestingEmployee?.status === 'TERMINATED';
    await tellBusiness(app, {
        businessProfileId: swap.businessProfileId, rights: ['shifts.approve_swap'], except: by,
        title: 'A shift change to answer',
        body: open ? `${to} offers to take the open shift ${when(swap.requestingShift)}.` : `${to} offers to cover ${from}: ${when(swap.requestingShift)}.`,
        opens: 'SWAP', ids: { swapId: swap.id },
    });
    if (!open) {
        await tell(app, {
            userId: swap.requestingUserId, by, businessProfileId: swap.businessProfileId, opens: 'SWAP', ids: { swapId: swap.id },
            title: 'Somebody can cover you', body: () => `${to} offers to take ${when(swap.requestingShift)}. A manager answers next.`,
        });
    }
}

/** The worker took back their request: a colleague who had offered hears it. */
const swapWithdrawn = (app, { swap, by }) => tell(app, {
    userId: swap.claimingUserId, by, businessProfileId: swap.businessProfileId, opens: 'SWAP', ids: { swapId: swap.id },
    title: 'Cover is no longer needed', body: (place) => `Your colleague will work ${when(swap.requestingShift)} at ${place} after all.`,
});

/** The manager answered: both people hear it. `swap` carries its shift and who asked. */
async function swapAnswered(app, { swap, by }) {
    const yes = swap.status === 'APPROVED';
    const base = { by, businessProfileId: swap.businessProfileId, opens: 'SWAP', ids: { swapId: swap.id } };
    if (swap.requestingEmployee?.status !== 'TERMINATED') {
        await tell(app, {
            ...base, userId: swap.requestingUserId,
            title: yes ? 'Your cover is approved' : 'Your cover was not approved',
            body: (place) => withNote(yes ? `You no longer work ${when(swap.requestingShift)} at ${place}.` : `You still work ${when(swap.requestingShift)} at ${place}.`, swap.managerNote),
        });
    }
    if (swap.claimingUserId) {
        await tell(app, {
            ...base, userId: swap.claimingUserId,
            title: yes ? 'The shift is yours' : 'The shift stays as it was',
            body: (place) => withNote(yes ? `You now work ${when(swap.requestingShift)} at ${place}.` : `You do not take ${when(swap.requestingShift)} at ${place}.`, swap.managerNote),
        });
    }
}

/** After somebody left: colleagues whose cover or offer ended with it. */
async function afterLeaving(app, { businessProfileId, offers = [], refusedColleagues = [], by }) {
    for (const offer of offers) {
        await tell(app, {
            userId: offer.requestingUserId, by, businessProfileId, opens: 'SWAP', ids: { swapId: offer.id },
            title: 'Your shift needs cover again', body: () => `The colleague who offered to take ${when(offer.requestingShift)} can no longer do it.`,
        });
    }
    for (const colleague of refusedColleagues) {
        await tell(app, {
            userId: colleague.userId, by, businessProfileId, opens: 'SWAP', ids: { swapId: colleague.id },
            title: 'The shift stays as it was', body: () => `The swap for ${when(colleague.requestingShift)} was closed. Your own shifts did not change.`,
        });
    }
}

module.exports = {
    personNotice, wagesMarkedPaid, wagesNotPaid, shiftGiven, shiftsGiven, shiftChanged, shiftRemoved, timeOffAsked, timeOffAnswered, swapOffered, swapWithdrawn, swapAnswered, afterLeaving, when, days,
};
