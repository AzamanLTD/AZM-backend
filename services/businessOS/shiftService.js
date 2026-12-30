// 📁 services/businessOS/shiftService.js
// services/businessOS/shiftService.js
// =============================================================================
// Shift Management Service — scheduling, clock in/out, rotations, swaps,
// and team view ("who's on now / who's next").
// =============================================================================

const crypto = require('crypto');
const { audit } = require('../../utils/audit');
const { nameOf, NAME_SELECT } = require('./employeeFields');
const { getBusinessRequestContext } = require('../../src/lib/businessRequestContext');
const { earned } = require('./cediPay');
const { EMPLOYEE_PEER_SELECT, OWN_EMPLOYEE_OMIT } = require('./employeeFields');

const SERIALIZABLE_RETRY_LIMIT = 3;
const SERIALIZABLE_BACKOFF_MS = 10;

const { isTransactionConflict } = require('../../utils/transactionConflict');
const isSerializableConflict = (error) => isTransactionConflict(error) || error?.code === 'SCHEDULE_BUSY';

// A shift that still occupies its worker's time.
const ACTIVE_SHIFT_STATUSES = ['SCHEDULED', 'CLOCKED_IN', 'LATE'];
const SWAP_REASON_MAX = 500; // ShiftSwap.reason VarChar(500)

// Use the same lock as unscheduled clock-in. A revocation that wins the
// race must prevent attendance and payroll changes on a stale phone.
async function lockActiveWorker(tx, employeeId, businessProfileId, userId) {
    const held = await tx.$queryRaw`SELECT id FROM "BusinessEmployee" WHERE id = ${employeeId} AND "businessProfileId" = ${businessProfileId} AND "userId" = ${userId} AND status = 'ACTIVE' FOR UPDATE`;
    if (held.length !== 1) throw swapRefusal(403, 'NOT_STAFF_HERE', 'Only active staff can record a shift here.');
}

// Clocked in and not out: what "on shift" means everywhere.
const OPEN_SHIFT = { status: { in: ['CLOCKED_IN', 'LATE'] }, clockInTime: { not: null }, clockOutTime: null };

// endTime is required on a shift. An unplanned one has no planned end, so it
// gets eight hours. Pay is counted from the clock-out, never from this.
const UNPLANNED_SHIFT_MS = 8 * 60 * 60 * 1000;

// One rule for the phone and the tablet at the door: somebody who starts
// within five minutes is on time. The minutes are counted from the start.
const LATE_GRACE_MS = 5 * 60 * 1000;
function lateness(startTime, now) {
    const lateBy = now - new Date(startTime);
    const isLate = lateBy > LATE_GRACE_MS;
    return { isLate, lateMinutes: isLate ? Math.floor(lateBy / 60000) : 0 };
}

const CLOCK_REASON_MAX = 200;
const SHIFTS_AT_ONCE = 200;

// Attendance decisions use the worker and times reviewed before the write.
// A concurrent reassignment or time edit must cancel that decision.
function reviewedPlan(shift, businessProfileId) {
    return {
        id: shift.id, businessProfileId, status: 'SCHEDULED',
        employeeId: shift.employeeId, startTime: shift.startTime, endTime: shift.endTime,
    };
}

/** The one way a shift is started. False when it was no longer waiting to start. */
async function startShift(tx, shift, { businessProfileId, now }) {
    const { isLate, lateMinutes } = lateness(shift.startTime, now);
    const started = await tx.shift.updateMany({
        where: reviewedPlan(shift, businessProfileId),
        data: { status: isLate ? 'LATE' : 'CLOCKED_IN', clockInTime: now, isLate, lateMinutes },
    });
    if (started.count !== 1) return false;
    if (isLate) {
        await tx.businessEmployee.update({ where: { id: shift.employeeId }, data: { lateCount: { increment: 1 } } });
    }
    return true;
}

/**
 * The one way a shift is ended: by the worker, at the tablet, by a manager for
 * somebody who forgot, and when a person's job ends. The break comes off the
 * hours and off the pay. Null when it was already ended.
 */
async function finishShift(tx, shift, { employee, businessProfileId, at }) {
    const actualMinutes = Math.max(0, Math.round((at - new Date(shift.clockInTime)) / 60000));
    const workedHours = Math.max(0, (actualMinutes - (shift.breakMinutes || 0)) / 60);
    const closed = await tx.shift.updateMany({
        where: { id: shift.id, businessProfileId, status: { in: ['CLOCKED_IN', 'LATE'] }, clockOutTime: null },
        data: { status: 'CLOCKED_OUT', clockOutTime: at, actualMinutes },
    });
    if (closed.count !== 1) return null;

    let accrued = 0;
    if (employee.payrollType === 'HOURLY' && employee.hourlyRate) {
        accrued = workedHours * parseFloat(employee.hourlyRate);
    } else if (employee.payrollType === 'SALARY' && employee.salaryAmount) {
        accrued = workedHours * (parseFloat(employee.salaryAmount) / 160);
    }
    await tx.businessEmployee.update({
        where: { id: shift.employeeId },
        data: {
            totalShifts: { increment: 1 },
            totalHours: { increment: workedHours },
            ...(accrued > 0 ? { accruedWages: { increment: accrued } } : {}),
        },
    });
    // What the person is told: in cedis when their pay is agreed in cedis.
    const cedis = earned(employee, [{ actualMinutes, breakMinutes: shift.breakMinutes }]);
    return { actualMinutes, workedHours, accrued: cedis === null ? accrued : Number(cedis), currency: cedis === null ? null : 'GHS' };
}

// One clock-in request, one row: the shift's id is made from the person's
// employment and the request's own key, so a resend can only find the shift
// the first send made, even after it has ended.
function unplannedShiftId(employeeId, idempotencyKey) {
    if (!idempotencyKey) return crypto.randomUUID();
    const h = crypto.createHash('sha256').update(`unplanned-clock-in:${employeeId}:${idempotencyKey}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// What a swap answer carries beside its own columns.
const SWAP_INCLUDE = {
    requestingShift: true,
    claimingShift: true,
    requestingEmployee: { select: EMPLOYEE_PEER_SELECT },
    claimingEmployee: { select: EMPLOYEE_PEER_SELECT },
};

// A refusal the route wrapper passes on as { code, message } with its status,
// so the app branches on the code and never on the wording.
const swapRefusal = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

const hasStarted = (shift, now = new Date()) => !(new Date(shift.startTime) > now);

const refuseBadTimes = (start, end) => {
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw swapRefusal(400, 'INVALID_TIME', 'Choose a start and an end time.');
    if (end <= start) throw swapRefusal(400, 'INVALID_TIME', 'The end must be after the start.');
};

function scheduledTime(value) {
    const time = typeof value === 'string' || value instanceof Date ? new Date(value) : null;
    if (!time || Number.isNaN(time.getTime())) {
        throw swapRefusal(400, 'INVALID_TIME', 'Choose a valid date and time.');
    }
    return time;
}

// Older rotations may have midnight in shiftDate, and a moved shift may
// still carry its original pay date. List it once, on the day it starts.
function scheduleWindow(startDate, endDate) {
    if (startDate == null && endDate == null) return {};
    const startTime = {};
    if (startDate != null) startTime.gte = scheduledTime(startDate);
    if (endDate != null) {
        const last = scheduledTime(endDate);
        // A calendar date includes the whole final day in Ghana. Keep an
        // explicit timestamp (including midnight) as the exact cutoff.
        if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
            last.setUTCDate(last.getUTCDate() + 1);
            startTime.lt = last;
        } else {
            startTime.lte = last;
        }
    }
    return { startTime };
}

// A planned shift of somebody who has left is open: nobody is coming unless a
// colleague takes it or a manager gives it to someone.
const isOpenShift = (shift) => shift.status === 'SCHEDULED' && shift.employee?.status === 'TERMINATED';

// Who may still hand a shift over: somebody working here, or somebody who
// left (their planned shifts are waiting to be taken).
const canHandOver = (employee) => employee?.status === 'ACTIVE' || employee?.status === 'TERMINATED';

const overlaps = (a, b) => new Date(a.startTime) < new Date(b.endTime) && new Date(a.endTime) > new Date(b.startTime);

/** A short reason somebody typed, or null. */
function reasonText(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw swapRefusal(400, 'INVALID_REASON', 'The reason must be text.');
    const text = value.trim();
    if (text.length > CLOCK_REASON_MAX) throw swapRefusal(400, 'INVALID_REASON', `Keep the reason under ${CLOCK_REASON_MAX} characters.`);
    return text || null;
}

const waitForSerializableRetry = (attempt) => new Promise((resolve) => {
    setTimeout(resolve, SERIALIZABLE_BACKOFF_MS * (2 ** attempt));
});

class ShiftService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    _getBusinessContext() {
        const context = getBusinessRequestContext();
        if (!context?.businessProfileId) {
            throw new Error('Business scope is required for this mutation.');
        }
        // requirePermission names the caller as `user`, the ban guard as
        // `userId`: without this nobody's own shift would be recognised.
        return { ...context, userId: context.userId ?? context.user?.id };
    }

    // forOthers: the route has checked the right to edit shifts, which covers
    // correcting a colleague's shift and never one's own.
    _assertMayCorrect(employeeUserId, context, { forOthers }) {
        if (context.isAdmin || context.isBusinessOwner) return;
        if (String(employeeUserId) === String(context.userId)) {
            throw swapRefusal(403, 'SELF_ACTION_FORBIDDEN', "You can't correct your own shift. Ask another manager or the owner.");
        }
        if (!forOthers) throw new Error('You can only perform this action for your own employee record.');
    }

    // Nobody is planned in on a day they were given off.
    async _assertNotOnLeave(tx, { businessProfileId, employeeId, start, end }) {
        const day = new Date(start);
        day.setUTCHours(0, 0, 0, 0);
        const off = await tx.timeOffRequest.findFirst({
            where: { businessProfileId, employeeId, status: 'APPROVED', startDate: { lt: end }, endDate: { gte: day } },
            select: { id: true },
        });
        if (off) throw swapRefusal(409, 'ON_LEAVE', 'This person has the day off then.');
    }

    _assertActorCanOperateEmployee(employeeUserId, context) {
        if (context.isAdmin || context.isBusinessOwner) return;
        if (String(employeeUserId) !== String(context.userId)) {
            throw new Error('You can only perform this action for your own employee record.');
        }
    }

    // ── Scheduling mutation boundary ────────────────────────────────────────
    // createShift/updateShift serialize on a transaction-scoped PostgreSQL
    // advisory lock scoped to ONE employee's schedule, so concurrent create /
    // update / create-vs-update calls cannot both observe a conflict-free
    // schedule. Same pattern as businessTaxPresetService / orderTracking
    // mutation-safe services. Acquired through `tx` only — held until commit.
    async _lockEmployeeSchedule(tx, employeeId) {
        // pg_advisory_xact_lock() returns void, which Prisma's query engine
        // cannot deserialize in either $queryRaw form (CI-proven failure).
        // Selecting a constant FROM the lock function yields a real int column
        // while still acquiring the lock inside the transaction.
        await tx.$queryRawUnsafe(
            'SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))',
            'business_shift_schedule:' + String(employeeId),
        );
    }

    // The same locks for several employees, always in the same order so two
    // swaps over the same pair cannot deadlock.
    async _lockEmployeeSchedules(tx, employeeIds) {
        for (const id of [...new Set(employeeIds)].sort()) {
            await this._lockEmployeeSchedule(tx, id);
        }
    }

    // For a Serializable transaction, whose snapshot is taken by its first
    // statement: waiting for the lock would leave it reading the schedule as
    // it was BEFORE the other change committed. It takes a free lock or gives
    // up, and the caller starts again with a fresh snapshot.
    async _tryLockEmployeeSchedules(tx, employeeIds) {
        for (const id of [...new Set(employeeIds)].sort()) {
            const rows = await tx.$queryRawUnsafe(
                'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
                'business_shift_schedule:' + String(id),
            );
            if (rows?.[0]?.locked !== true) {
                throw swapRefusal(409, 'SCHEDULE_BUSY', 'This schedule is being changed right now. Try again.');
            }
        }
    }

    // ── Create Shift ───────────────────────────────────────────────────────
    async createShift({ businessProfileId, employeeId, startTime, endTime, locationId, breakMinutes = 30, shiftLabel, rotationId, notes }) {
        const employee = await this.prisma.businessEmployee.findUnique({
            where: { id: employeeId },
        });
        if (!employee || employee.businessProfileId !== businessProfileId) {
            throw swapRefusal(404, 'PERSON_NOT_FOUND', 'Employee not found in this business.');
        }
        if (employee.status !== 'ACTIVE') {
            throw swapRefusal(409, 'PERSON_NOT_ACTIVE', 'Cannot schedule an inactive employee.');
        }
        if (locationId) {
            const own = await this.prisma.businessLocation.findFirst({
                where: { id: locationId, businessProfileId }, select: { id: true },
            });
            if (!own) throw swapRefusal(404, 'BRANCH_NOT_FOUND', 'Location not found for this business.');
        }
        const start = scheduledTime(startTime);
        const end = scheduledTime(endTime);
        refuseBadTimes(start, end);

        // Conflict check + insert in ONE serialized transaction. The
        // read-then-write shape below could race two concurrent createShift
        // calls into both observing a conflict-free schedule; the advisory
        // lock plus in-transaction check closes that window.
        return this.prisma.$transaction(async (tx) => {
            await this._lockEmployeeSchedule(tx, employeeId);

            // By the times alone: shiftDate carries a time of its own, so two
            // shifts of one day need not have the same one.
            const existing = await tx.shift.findFirst({
                where: {
                    businessProfileId,
                    employeeId,
                    status: { in: ['SCHEDULED', 'CLOCKED_IN', 'LATE'] },
                    startTime: { lt: end },
                    endTime: { gt: start },
                },
            });
            if (existing) {
                throw swapRefusal(409, 'SHIFT_OVERLAP', 'Employee already has a conflicting shift at this time.');
            }
            await this._assertNotOnLeave(tx, { businessProfileId, employeeId, start, end });

            return tx.shift.create({
                data: {
                    businessProfileId,
                    employeeId,
                    userId: employee.userId,
                    locationId,
                    // Payroll uses shiftDate, including for overnight work.
                    shiftDate: start,
                    startTime: start,
                    endTime: end,
                    breakMinutes,
                    shiftLabel,
                    rotationId,
                    notes,
                },
                include: {
                    employee: { select: EMPLOYEE_PEER_SELECT },
                },
            });
        });
    }

    /**
     * Several shifts at once: some days for one person, or a whole week again.
     * skipRefused: a shift that cannot be (a day off, another shift then, somebody
     * who left) is left out and answered with its reason, and the others are made.
     * Without it the first refusal ends the call, after the ones before it.
     */
    async createShiftRotation({ businessProfileId, rotationPattern, locationId, shiftLabel, breakMinutes = 30, skipRefused = false }) {
        if (!Array.isArray(rotationPattern) || rotationPattern.length === 0) {
            throw swapRefusal(400, 'SHIFTS_REQUIRED', 'Choose at least one shift.');
        }
        if (rotationPattern.length > SHIFTS_AT_ONCE) {
            throw swapRefusal(400, 'TOO_MANY_SHIFTS', `Plan at most ${SHIFTS_AT_ONCE} shifts at once.`);
        }
        const shifts = [];
        const skipped = [];
        for (const [index, pattern] of rotationPattern.entries()) {
            try {
                shifts.push(await this.createShift({
                    businessProfileId,
                    employeeId: pattern?.employeeId,
                    startTime: pattern?.startTime,
                    endTime: pattern?.endTime,
                    locationId: pattern?.locationId ?? locationId,
                    breakMinutes: pattern?.breakMinutes ?? breakMinutes,
                    shiftLabel: pattern?.label || shiftLabel,
                    rotationId: pattern?.rotationId,
                }));
            } catch (error) {
                // Only what the plan itself caused: a server in trouble ends the call.
                if (!skipRefused || !(error.statusCode >= 400 && error.statusCode < 500)) throw error;
                skipped.push({ index, code: error.code, message: error.message });
            }
        }
        return { shifts, skipped };
    }

    // ── Clock In ───────────────────────────────────────────────────────────
    // oneAtATime: refuse while the worker has another shift open here (a worker
    // clocking themselves in; the employee row is locked as in clockInUnplanned).
    async clockIn(shiftId, { oneAtATime = false, selfEmployeeId = null } = {}) {
        const context = this._getBusinessContext();
        const shift = await this.prisma.shift.findFirst({
            where: { id: shiftId, businessProfileId: context.businessProfileId },
            include: { employee: true },
        });
        if (!shift) throw new Error('Shift not found.');
        this._assertActorCanOperateEmployee(shift.employee.userId, context);
        if (shift.status === 'CLOCKED_IN' || shift.status === 'LATE') throw new Error('Already clocked in.');
        if (shift.status === 'CLOCKED_OUT') throw new Error('Shift already completed.');
        if (shift.status === 'NO_SHOW') throw new Error('Shift marked as no-show.');

        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            if (oneAtATime) {
                if (selfEmployeeId) {
                    if (shift.employeeId !== selfEmployeeId) throw new Error('Shift assignment changed.');
                    await lockActiveWorker(tx, selfEmployeeId, context.businessProfileId, context.userId);
                } else {
                    await tx.$queryRaw`SELECT id FROM "BusinessEmployee" WHERE id = ${shift.employeeId} FOR UPDATE`;
                }
                const open = await tx.shift.findFirst({
                    where: { employeeId: shift.employeeId, businessProfileId: context.businessProfileId, ...OPEN_SHIFT },
                    select: { id: true },
                });
                if (open) throw swapRefusal(409, 'ALREADY_ON_SHIFT', 'Already clocked in. End the open shift first.');
            }
            if (!(await startShift(tx, shift, { businessProfileId: context.businessProfileId, now }))) {
                // The initial read may have preceded a committed deletion.
                // Check only after a failed conditional write, within this business.
                const remaining = await tx.shift.findFirst({
                    where: { id: shiftId, businessProfileId: context.businessProfileId },
                    select: { id: true },
                });
                if (!remaining) throw swapRefusal(404, 'SHIFT_NOT_FOUND', 'Shift not found.');
                throw swapRefusal(409, 'SHIFT_CHANGED', 'Check for a changed schedule or a shift already resolved or clocked in.');
            }

            return tx.shift.findUnique({ where: { id: shiftId } });
        });
    }

    // ── Clock In without a planned shift ───────────────────────────────────
    // Owner's decision, 16 Dec 2026: staff may clock in when nothing was
    // planned for them. `employee` is the caller's own ACTIVE employment, found
    // by the route. The employee row is locked first (the lock the kiosk
    // takes), so two requests never open two shifts.
    //
    //   already on shift here      that shift, unchanged (alreadyOpen)
    //   the same request again     the shift it made; refused once that ended
    //   a shift planned for today  that shift is started, not a second one
    //   otherwise                  a new shift, and an audit row with it
    // The tablet at the door uses this too, so both count a shift alike.
    async clockInUnplanned({ employee, idempotencyKey = null, actorName = null, ipAddress = null, locationId = null, now = new Date() }) {
        const { id: employeeId, businessProfileId, userId } = employee;
        return this.prisma.$transaction(async (tx) => {
            await lockActiveWorker(tx, employeeId, businessProfileId, userId);

            const open = await tx.shift.findFirst({
                where: { employeeId, businessProfileId, ...OPEN_SHIFT },
                orderBy: { clockInTime: 'desc' },
            });
            if (open) return { shift: open, alreadyOpen: true };

            const id = unplannedShiftId(employeeId, idempotencyKey);
            if (await tx.shift.findUnique({ where: { id }, select: { id: true } })) {
                throw swapRefusal(409, 'SHIFT_ALREADY_ENDED', 'That shift has already ended. Start a new one.');
            }

            const endOfDay = new Date(now);
            endOfDay.setHours(23, 59, 59, 999);
            const planned = await tx.shift.findFirst({
                where: { employeeId, businessProfileId, status: 'SCHEDULED', startTime: { lte: endOfDay }, endTime: { gt: now } },
                orderBy: { startTime: 'asc' },
            });
            if (planned) {
                if (!(await startShift(tx, planned, { businessProfileId, now }))) {
                    throw swapRefusal(409, 'SCHEDULE_BUSY', 'This schedule is being changed right now. Try again.');
                }
                return { shift: await tx.shift.findUnique({ where: { id: planned.id } }), planned: true };
            }

            const shift = await tx.shift.create({
                data: {
                    id,
                    businessProfileId,
                    employeeId,
                    userId,
                    locationId,
                    shiftDate: now,
                    startTime: now,
                    endTime: new Date(now.getTime() + UNPLANNED_SHIFT_MS),
                    // Nobody planned a break, so none is taken off the pay.
                    breakMinutes: 0,
                    status: 'CLOCKED_IN',
                    clockInTime: now,
                    notes: 'Clocked in without a planned shift',
                },
            });
            // In the same transaction: no unplanned hours without a record.
            await audit(tx, {
                actorId: userId,
                actorName,
                action: 'UNPLANNED_CLOCK_IN',
                targetType: 'SHIFT',
                targetId: shift.id,
                metadata: { businessProfileId, employeeId, clockInTime: now.toISOString(), _bizAudit: true },
                ipAddress,
            }, { throwOnError: true });
            return { shift };
        });
    }

    // The tablet at the door ends whatever shift this person has open, with the
    // same count as the phone. The employee row is locked as for the clock-in.
    async clockOutOpen({ id: employeeId, businessProfileId }, { now = new Date() } = {}) {
        return this.prisma.$transaction(async (tx) => {
            const held = await tx.$queryRaw`SELECT id FROM "BusinessEmployee" WHERE id = ${employeeId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
            if (held.length !== 1) throw swapRefusal(404, 'PERSON_NOT_FOUND', 'Employee not found');
            const shift = await tx.shift.findFirst({
                where: { employeeId, businessProfileId, ...OPEN_SHIFT }, orderBy: { clockInTime: 'desc' }, include: { employee: true },
            });
            if (!shift) throw swapRefusal(404, 'NO_OPEN_SHIFT', 'No open shift to clock out from');
            const done = await finishShift(tx, shift, { employee: shift.employee, businessProfileId, at: now });
            if (!done) throw swapRefusal(409, 'SHIFT_ALREADY_ENDED', 'Shift was already clocked out');
            return { shift: await tx.shift.findUnique({ where: { id: shift.id } }), actualMinutes: done.actualMinutes, workedHours: done.workedHours };
        });
    }

    /** The shift this employment has open now, or null. */
    async openShiftOf({ id: employeeId, businessProfileId }) {
        return this.prisma.shift.findFirst({
            where: { employeeId, businessProfileId, ...OPEN_SHIFT },
            orderBy: { clockInTime: 'desc' },
            select: { id: true },
        });
    }

    // ── Clock Out ──────────────────────────────────────────────────────────
    // For oneself: now. For a colleague (forOthers, the route checked the right
    // to edit shifts): now, or the time they really left with the reason. Every
    // clock-out for somebody else is written down.
    async clockOut(shiftId, { selfEmployeeId = null, forOthers = false, at = null, reason = null, actorName = null, ipAddress = null } = {}) {
        const context = this._getBusinessContext();
        const now = new Date();
        const end = at === null || at === undefined || at === '' ? now : new Date(at);
        if (Number.isNaN(end.getTime())) throw swapRefusal(400, 'INVALID_TIME', 'Choose the time they left.');
        const why = reasonText(reason);
        return this.prisma.$transaction(async (tx) => {
            if (selfEmployeeId) await lockActiveWorker(tx, selfEmployeeId, context.businessProfileId, context.userId);
            const shift = await tx.shift.findFirst({
                where: {
                    id: shiftId, businessProfileId: context.businessProfileId,
                    ...(selfEmployeeId ? { employeeId: selfEmployeeId, userId: context.userId } : {}),
                },
                include: { employee: true },
            });
            if (!shift) throw new Error('Shift not found.');
            const forSomebodyElse = String(shift.employee.userId) !== String(context.userId);
            if (forSomebodyElse || end !== now) this._assertMayCorrect(shift.employee.userId, context, { forOthers });
            if (shift.status !== 'CLOCKED_IN' && shift.status !== 'LATE') {
                throw new Error('Must be clocked in to clock out.');
            }
            if (end !== now) {
                if (end > now) throw swapRefusal(400, 'INVALID_TIME', 'The time they left cannot be in the future.');
                if (end <= new Date(shift.clockInTime)) throw swapRefusal(400, 'INVALID_TIME', 'The time they left must be after they started.');
                if (!why) throw swapRefusal(400, 'REASON_REQUIRED', 'Say why the time is being corrected.');
            }

            const done = await finishShift(tx, shift, { employee: shift.employee, businessProfileId: context.businessProfileId, at: end });
            if (!done) throw new Error('Shift was already clocked out.');

            if (forOthers && forSomebodyElse) {
                await this._record(tx, {
                    context, shift, actorName, ipAddress, action: 'SHIFT_CLOCKED_OUT_FOR',
                    details: { clockInTime: shift.clockInTime, clockOutTime: end, reason: why },
                });
            }
            const updated = await tx.shift.findUnique({ where: { id: shiftId } });
            return { shift: updated, workedHours: done.workedHours, accruedThisShift: done.accrued, currency: done.currency };
        });
    }

    // Who corrected whose shift, in the same transaction as the correction.
    async _record(tx, { context, shift, actorName, ipAddress, action, details }) {
        const person = await tx.businessEmployee.findUnique({ where: { id: shift.employeeId }, select: { user: { select: NAME_SELECT } } });
        await audit(tx, {
            actorId: context.userId,
            actorName,
            action,
            targetType: 'SHIFT',
            targetId: shift.id,
            metadata: { ...details, name: nameOf(person?.user), employeeId: shift.employeeId, businessProfileId: context.businessProfileId, _bizAudit: true },
            ipAddress,
        }, { throwOnError: true });
    }

    // ── Mark No-Show ───────────────────────────────────────────────────────
    async markNoShow(shiftId, { forOthers = false, reason = null, actorName = null, ipAddress = null } = {}) {
        const context = this._getBusinessContext();
        if (!forOthers && !context.isAdmin && !context.isBusinessOwner) {
            throw new Error('Only a business owner or administrator can mark a no-show.');
        }
        const why = reasonText(reason);

        return this.prisma.$transaction(async (tx) => {
            const shift = await tx.shift.findFirst({
                where: { id: shiftId, businessProfileId: context.businessProfileId },
                include: { employee: true },
            });
            if (!shift) throw new Error('Shift not found.');
            if (forOthers) this._assertMayCorrect(shift.employee.userId, context, { forOthers });
            if (isOpenShift(shift)) throw swapRefusal(409, 'SHIFT_OPEN', 'Nobody was planned for this shift, so nobody missed it.');
            if (shift.status !== 'SCHEDULED') throw new Error('Can only mark SCHEDULED shifts as no-show.');
            if (new Date() < new Date(shift.endTime)) throw new Error('Cannot mark no-show before shift ends.');

            const updated = await tx.shift.updateMany({
                where: reviewedPlan(shift, context.businessProfileId),
                data: { status: 'NO_SHOW' },
            });
            if (updated.count !== 1) throw swapRefusal(409, 'SHIFT_CHANGED', 'Shift was already resolved or changed. Check the current schedule.');

            await tx.businessEmployee.update({
                where: { id: shift.employeeId },
                data: { noShowCount: { increment: 1 } },
            });
            if (forOthers) {
                await this._record(tx, {
                    context, shift, actorName, ipAddress, action: 'SHIFT_NO_SHOW',
                    details: { startTime: shift.startTime, endTime: shift.endTime, reason: why },
                });
            }

            return tx.shift.findUnique({ where: { id: shiftId } });
        });
    }

    async getShifts(businessProfileId, { startDate, endDate, employeeId, status, locationId } = {}) {
        const where = { businessProfileId, ...scheduleWindow(startDate, endDate) };
        if (employeeId) where.employeeId = employeeId;
        if (status) where.status = status;
        if (locationId) where.locationId = locationId;

        const shifts = await this.prisma.shift.findMany({
            where,
            include: {
                employee: { select: EMPLOYEE_PEER_SELECT },
            },
            orderBy: { startTime: 'asc' },
        });
        return shifts.map((shift) => ({ ...shift, isOpen: isOpenShift(shift) }));
    }

    async getEmployeeSchedule(employeeId, { startDate, endDate } = {}) {
        const where = { employeeId, ...scheduleWindow(startDate, endDate) };
        return this.prisma.shift.findMany({ where, orderBy: { startTime: 'asc' } });
    }

    async getUserSchedule(userId, { startDate, endDate, businessProfileId } = {}) {
        // The planned shifts of a job that ended are open, not theirs.
        const where = { userId, NOT: { status: 'SCHEDULED', employee: { status: 'TERMINATED' } }, ...scheduleWindow(startDate, endDate) };
        if (businessProfileId) where.businessProfileId = businessProfileId;
        return this.prisma.shift.findMany({
            where,
            include: {
                // The caller's own employee record: all but the PIN hash.
                employee: {
                    omit: OWN_EMPLOYEE_OMIT,
                    include: {
                        businessProfile: { select: { businessName: true, logoUrl: true } },
                    },
                },
            },
            orderBy: { startTime: 'asc' },
        });
    }

    async getTeamOnDuty(businessProfileId) {
        return this.prisma.shift.findMany({
            where: {
                businessProfileId,
                status: { in: ['CLOCKED_IN', 'LATE'] },
            },
            include: {
                employee: { select: EMPLOYEE_PEER_SELECT },
            },
            orderBy: { clockInTime: 'asc' },
        });
    }

    async getUpcomingTeam(businessProfileId) {
        const now = new Date();
        return this.prisma.shift.findMany({
            where: {
                businessProfileId,
                status: 'SCHEDULED',
                startTime: { gte: now },
                employee: { status: { not: 'TERMINATED' } },
            },
            include: {
                employee: { select: EMPLOYEE_PEER_SELECT },
            },
            orderBy: { startTime: 'asc' },
            take: 20,
        });
    }

    // employeeId in `updates` gives the shift to somebody else.
    // detail: answer { shift, before, closedSwaps } for the caller who tells people.
    async updateShift(shiftId, updates, { detail = false } = {}) {
        const context = this._getBusinessContext();
        if (Object.prototype.hasOwnProperty.call(updates, 'status')) {
            throw new Error('Shift status must be changed through the clock-in, clock-out, or no-show actions.');
        }
        const allowed = ['startTime', 'endTime', 'breakMinutes', 'shiftLabel', 'locationId', 'notes', 'rotationId'];
        const data = {};
        for (const key of allowed) {
            if (key in updates) {
                data[key] = key === 'startTime' || key === 'endTime' ? scheduledTime(updates[key]) : updates[key];
            }
        }
        return this.prisma.$transaction(async (tx) => {
            const existing = await tx.shift.findFirst({
                where: { id: shiftId, businessProfileId: context.businessProfileId },
                select: { id: true, employeeId: true, userId: true, status: true, startTime: true, endTime: true },
            });
            if (!existing) throw new Error('Shift not found.');
            const before = { ...existing };
            if (data.locationId) {
                const own = await tx.businessLocation.findFirst({
                    where: { id: String(data.locationId), businessProfileId: context.businessProfileId }, select: { id: true },
                });
                if (!own) throw new Error('Location not found for this business.');
            }

            // Who works it from now on.
            let worker = null;
            if (updates.employeeId !== undefined && updates.employeeId !== null && updates.employeeId !== existing.employeeId) {
                worker = await tx.businessEmployee.findFirst({
                    where: { id: String(updates.employeeId), businessProfileId: context.businessProfileId },
                    select: { id: true, userId: true, status: true },
                });
                if (!worker) throw swapRefusal(404, 'PERSON_NOT_FOUND', 'That person is not on your team.');
                if (worker.status !== 'ACTIVE') throw swapRefusal(409, 'PERSON_NOT_ACTIVE', 'That person is not working here right now.');
                if (existing.status !== 'SCHEDULED') throw swapRefusal(409, 'SHIFT_NOT_SCHEDULED', 'Only a planned shift can be given to somebody else.');
            }

            const changesTime = 'startTime' in data || 'endTime' in data;
            if (changesTime || worker) {
                // Serialize against createShift and other time-changing
                // updateShift calls for this employee, then check the overlap
                // INSIDE the transaction — never from a pre-read snapshot.
                await this._lockEmployeeSchedules(tx, worker ? [existing.employeeId, worker.id] : [existing.employeeId]);

                // An approved swap may have handed the shift over while this
                // waited for the lock; the overlap check below would then
                // read the wrong worker's schedule.
                const current = await tx.shift.findFirst({
                    where: { id: shiftId, businessProfileId: context.businessProfileId },
                    select: { employeeId: true, startTime: true, endTime: true, status: true },
                });
                if (!current || current.employeeId !== existing.employeeId) {
                    throw swapRefusal(409, 'SHIFT_CHANGED', 'This shift was just given to someone else. Check it and try again.');
                }
                if (current.status !== 'SCHEDULED') {
                    throw swapRefusal(409, 'SHIFT_NOT_SCHEDULED', 'Only a planned shift can be rescheduled.');
                }
                before.startTime = current.startTime;
                before.endTime = current.endTime;

                const candidateStart = data.startTime ?? current.startTime;
                const candidateEnd = data.endTime ?? current.endTime;
                refuseBadTimes(new Date(candidateStart), new Date(candidateEnd));
                if (data.startTime) data.shiftDate = data.startTime;
                const workerId = worker ? worker.id : existing.employeeId;

                const conflict = await tx.shift.findFirst({
                    where: {
                        id:    { not: shiftId },
                        businessProfileId: context.businessProfileId,
                        employeeId: workerId,
                        status: { in: ['SCHEDULED', 'CLOCKED_IN', 'LATE'] },
                        startTime: { lt: candidateEnd },
                        endTime:   { gt: candidateStart },
                    },
                    select: { id: true },
                });
                if (conflict) {
                    throw swapRefusal(409, 'SHIFT_OVERLAP', 'Employee already has a conflicting shift at this time.');
                }
                await this._assertNotOnLeave(tx, {
                    businessProfileId: context.businessProfileId, employeeId: workerId, start: candidateStart, end: candidateEnd,
                });
            }

            let closedSwaps = [];
            if (worker) {
                // Whoever asked for cover, or offered this shift in return,
                // no longer has it to give.
                const waiting = { businessProfileId: context.businessProfileId, status: 'PENDING', OR: [{ requestingShiftId: shiftId }, { claimingShiftId: shiftId }] };
                closedSwaps = await tx.shiftSwap.findMany({ where: waiting, select: { id: true, requestingUserId: true, claimingUserId: true } });
                await tx.shiftSwap.updateMany({ where: waiting, data: { status: 'CANCELLED', respondedAt: new Date() } });
                const moved = await tx.shift.updateMany({
                    where: { id: shiftId, businessProfileId: context.businessProfileId, employeeId: existing.employeeId, status: 'SCHEDULED' },
                    data: { employeeId: worker.id, userId: worker.userId },
                });
                if (moved.count !== 1) throw swapRefusal(409, 'SHIFT_CHANGED', 'This shift was just changed. Check it and try again.');
            }

            // A clock-in can race even after the schedule lock. Keep a time
            // edit from moving an attended shift into another payroll period.
            const where = { id: shiftId, businessProfileId: context.businessProfileId };
            if (changesTime) where.status = 'SCHEDULED';
            let shift;
            try {
                shift = await tx.shift.update({ where, data });
            } catch (error) {
                if (error.code !== 'P2025') throw error;
                throw swapRefusal(409, 'SHIFT_CHANGED', 'This shift was just changed. Check it and try again.');
            }
            return detail ? { shift, before, closedSwaps } : shift;
        });
    }

    // detail: answer the shift that was there, for the caller who tells its worker.
    async deleteShift(shiftId, { detail = false } = {}) {
        const context = this._getBusinessContext();
        // Guarded delete: the NOT-active status predicate is part of the
        // DELETE itself, so a stale SCHEDULED read can never authorize
        // deleting a shift that a concurrent clockIn() activated between the
        // check and the delete. (No scheduling lock is taken here — clockIn()
        // does not participate in that lock namespace, so the conditional
        // delete is the actual authority against it.)
        return this.prisma.$transaction(async (tx) => {
            const was = detail
                ? await tx.shift.findFirst({ where: { id: shiftId, businessProfileId: context.businessProfileId }, include: { employee: { select: EMPLOYEE_PEER_SELECT } } })
                : null;
            const deleted = await tx.shift.deleteMany({
                where: {
                    id: shiftId,
                    businessProfileId: context.businessProfileId,
                    status: { notIn: ['CLOCKED_IN', 'LATE'] },
                },
            });
            if (deleted.count !== 1) {
                const current = await tx.shift.findFirst({
                    where: { id: shiftId, businessProfileId: context.businessProfileId },
                    select: { status: true },
                });
                if (!current) throw new Error('Shift not found.');
                throw new Error('Cannot delete an active shift.');
            }
            // deleteMany does not return the row; keep the historical response
            // shape (the deleted shift's data) without re-reading a gone row.
            return was;
        });
    }

    // ── Shift Swaps ────────────────────────────────────────────────────────
    // A swap is a request for cover: PENDING and unclaimed (open), then
    // PENDING and claimed (a colleague has agreed), then APPROVED or REJECTED
    // by a manager. The shift changes hands only at the approval.

    // Another shift of this worker, at any workplace of theirs when userId is
    // given, that takes up the same time.
    async _findOverlappingShift(tx, owner, shift, exceptIds = []) {
        return tx.shift.findFirst({
            where: {
                ...owner,
                id: { notIn: [shift.id, ...exceptIds] },
                status: { in: ACTIVE_SHIFT_STATUSES },
                startTime: { lt: shift.endTime },
                endTime: { gt: shift.startTime },
            },
            select: { id: true },
        });
    }

    async requestShiftSwap({ businessProfileId, shiftId, requestingEmployeeId, reason }) {
        const context = this._getBusinessContext();
        if (businessProfileId !== context.businessProfileId) {
            throw new Error('Shift swap business scope mismatch.');
        }
        if (reason !== undefined && reason !== null && typeof reason !== 'string') {
            throw swapRefusal(400, 'INVALID_REASON', 'The reason must be text.');
        }
        const cleanReason = reason?.trim() || null;
        if (cleanReason && cleanReason.length > SWAP_REASON_MAX) {
            throw swapRefusal(400, 'INVALID_REASON', `Keep the reason under ${SWAP_REASON_MAX} characters.`);
        }

        return this.prisma.$transaction(async (tx) => {
            const employee = await tx.businessEmployee.findFirst({
                where: { id: requestingEmployeeId, businessProfileId: context.businessProfileId, status: 'ACTIVE' },
            });
            if (!employee) throw swapRefusal(403, 'NOT_ACTIVE_EMPLOYEE', 'You are not an active employee at this business.');
            this._assertActorCanOperateEmployee(employee.userId, context);

            // Two taps, or two devices, ask one after the other: the second
            // sees the first one's request and is refused.
            await this._lockEmployeeSchedule(tx, employee.id);

            const shift = await tx.shift.findFirst({
                where: { id: shiftId, businessProfileId: context.businessProfileId },
            });
            if (!shift) throw swapRefusal(404, 'SHIFT_NOT_FOUND', 'Shift not found.');
            if (shift.employeeId !== employee.id) {
                throw swapRefusal(403, 'NOT_YOUR_SHIFT', 'Only the employee assigned to the shift can request its swap.');
            }
            if (shift.status !== 'SCHEDULED') throw swapRefusal(409, 'SHIFT_NOT_SCHEDULED', 'Can only swap scheduled shifts.');
            if (hasStarted(shift)) throw swapRefusal(409, 'SHIFT_STARTED', 'This shift has already started.');

            const waiting = await tx.shiftSwap.count({
                where: { requestingShiftId: shift.id, requestingEmployeeId: employee.id, status: 'PENDING' },
            });
            if (waiting > 0) throw swapRefusal(409, 'SWAP_ALREADY_REQUESTED', 'You have already asked for cover for this shift.');

            return tx.shiftSwap.create({
                data: {
                    businessProfileId: context.businessProfileId,
                    requestingShiftId: shift.id,
                    requestingEmployeeId: employee.id,
                    requestingUserId: employee.userId,
                    reason: cleanReason,
                },
                include: SWAP_INCLUDE,
            });
        });
    }

    // claimingEmployeeId is the caller's own employment, resolved by the route
    // from the session. Nobody, the owner included, agrees to a shift for
    // someone else. expectedStartTime/expectedEndTime are the times the worker
    // was shown and agreed to; the claim is refused when they have moved.
    async claimShiftSwap({ swapId, claimingEmployeeId, claimingShiftId, expectedStartTime, expectedEndTime }) {
        const context = this._getBusinessContext();
        const expected = [expectedStartTime, expectedEndTime].map((value) => {
            if (value === undefined || value === null) return null;
            const at = typeof value === 'string' || value instanceof Date ? new Date(value) : new Date(NaN);
            if (Number.isNaN(at.getTime())) throw swapRefusal(400, 'INVALID_TIME', 'The shift time is not valid.');
            return at.getTime();
        });
        if (claimingShiftId !== undefined && claimingShiftId !== null && typeof claimingShiftId !== 'string') {
            throw swapRefusal(400, 'INVALID_SHIFT', 'The shift to give back is not valid.');
        }

        return this.prisma.$transaction(async (tx) => {
            const readSwap = () => tx.shiftSwap.findFirst({
                where: { id: swapId, businessProfileId: context.businessProfileId },
                include: {
                    requestingShift: true,
                    requestingEmployee: { select: { id: true, status: true } },
                },
            });
            const refuseUnlessOpen = (row) => {
                if (!row) throw swapRefusal(404, 'SWAP_NOT_FOUND', 'Swap request not found.');
                if (row.status !== 'PENDING') throw swapRefusal(409, 'SWAP_CLOSED', 'Swap is no longer pending.');
                // A swap stays PENDING once claimed (until a manager decides),
                // so PENDING alone let a second worker replace the first.
                if (row.claimingEmployeeId && row.claimingEmployeeId === claimingEmployeeId) {
                    throw swapRefusal(409, 'SWAP_CLAIMED_BY_YOU', 'You have already offered to cover this shift.');
                }
                if (row.claimingEmployeeId) throw swapRefusal(409, 'SWAP_ALREADY_CLAIMED', 'Swap has already been claimed.');
            };

            let swap = await readSwap();
            refuseUnlessOpen(swap);

            const employee = await tx.businessEmployee.findFirst({
                where: { id: claimingEmployeeId, businessProfileId: context.businessProfileId, status: 'ACTIVE' },
            });
            if (!employee) throw swapRefusal(403, 'NOT_ACTIVE_EMPLOYEE', 'You are not an active employee at this business.');
            if (String(employee.userId) !== String(context.userId)) {
                throw swapRefusal(403, 'NOT_YOUR_RECORD', 'You can only perform this action for your own employee record.');
            }
            if (employee.id === swap.requestingEmployeeId) {
                throw swapRefusal(409, 'OWN_SWAP', 'You cannot cover your own shift.');
            }

            // Hold both schedules, then read again: neither worker's shifts
            // can be created, moved or handed over until this commits.
            await this._lockEmployeeSchedules(tx, [employee.id, swap.requestingEmployeeId]);
            swap = await readSwap();
            refuseUnlessOpen(swap);

            const shift = swap.requestingShift;
            if (!shift || shift.employeeId !== swap.requestingEmployeeId || shift.status !== 'SCHEDULED'
                || !canHandOver(swap.requestingEmployee)) {
                throw swapRefusal(409, 'SHIFT_CHANGED', 'This shift is no longer available for cover.');
            }
            if (hasStarted(shift)) throw swapRefusal(409, 'SHIFT_STARTED', 'This shift has already started.');
            const actual = [new Date(shift.startTime).getTime(), new Date(shift.endTime).getTime()];
            if (expected.some((at, i) => at !== null && at !== actual[i])) {
                throw swapRefusal(409, 'SHIFT_CHANGED', 'The time of this shift has changed. Check it before you agree.');
            }

            const giveBackIds = [];
            if (claimingShiftId && swap.requestingEmployee.status !== 'ACTIVE') {
                throw swapRefusal(409, 'NOBODY_TO_SWAP_WITH', 'This shift is open. Take it without giving one back.');
            }
            if (claimingShiftId) {
                const claimingShift = await tx.shift.findFirst({
                    where: {
                        id: claimingShiftId,
                        businessProfileId: context.businessProfileId,
                        employeeId: employee.id,
                        status: 'SCHEDULED',
                    },
                });
                if (!claimingShift) throw swapRefusal(404, 'SHIFT_NOT_FOUND', 'Claiming shift not found in this business.');
                if (hasStarted(claimingShift)) throw swapRefusal(409, 'SHIFT_STARTED', 'The shift to give back has already started.');
                giveBackIds.push(claimingShift.id);
            }

            if (await this._findOverlappingShift(tx, { userId: employee.userId }, shift, giveBackIds)) {
                throw swapRefusal(409, 'SHIFT_OVERLAP', 'You already have a shift at this time.');
            }
            const otherOffers = await tx.shiftSwap.count({
                where: {
                    id: { not: swap.id },
                    claimingUserId: employee.userId,
                    status: 'PENDING',
                    requestingShift: { startTime: { lt: shift.endTime }, endTime: { gt: shift.startTime } },
                },
            });
            if (otherOffers > 0) {
                throw swapRefusal(409, 'SHIFT_OVERLAP', 'You have already offered to cover another shift at this time.');
            }

            // Conditional on still being pending AND unclaimed: of two
            // workers claiming at once, one wins and the other is refused.
            const claimed = await tx.shiftSwap.updateMany({
                where: {
                    id: swapId,
                    businessProfileId: context.businessProfileId,
                    status: 'PENDING',
                    claimingEmployeeId: null,
                },
                data: { claimingEmployeeId: employee.id, claimingUserId: employee.userId, claimingShiftId: claimingShiftId || null },
            });
            if (claimed.count !== 1) {
                throw swapRefusal(409, 'SWAP_ALREADY_CLAIMED', 'Swap is no longer pending or has already been claimed.');
            }
            return tx.shiftSwap.findUnique({ where: { id: swapId }, include: SWAP_INCLUDE });
        });
    }

    /** The worker takes back their own request while nobody has decided it. */
    async withdrawShiftSwap(swapId, { employeeId }) {
        const context = this._getBusinessContext();
        const mine = { id: swapId, businessProfileId: context.businessProfileId, requestingEmployeeId: employeeId };
        const swap = await this.prisma.shiftSwap.findFirst({ where: mine, include: SWAP_INCLUDE });
        if (!swap) throw swapRefusal(404, 'SWAP_NOT_FOUND', 'Swap request not found.');
        if (swap.status === 'CANCELLED') return { swap, changed: false };
        const done = await this.prisma.shiftSwap.updateMany({
            where: { ...mine, status: 'PENDING' }, data: { status: 'CANCELLED', respondedAt: new Date() },
        });
        const now = await this.prisma.shiftSwap.findFirst({ where: mine, include: SWAP_INCLUDE });
        if (done.count !== 1 && now?.status !== 'CANCELLED') {
            throw swapRefusal(409, 'SWAP_CLOSED', 'This request has already been answered.');
        }
        return { swap: now, changed: done.count === 1 };
    }

    async approveShiftSwap(swapId, managerNote) {
        const context = this._getBusinessContext();

        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                return await this.prisma.$transaction(async (tx) => {
                    const swap = await tx.shiftSwap.findFirst({
                        where: { id: swapId, businessProfileId: context.businessProfileId },
                        include: { requestingShift: true, claimingShift: true },
                    });
                    if (!swap) throw new Error('Swap not found.');
                    if (swap.status !== 'PENDING') throw new Error('Swap is no longer pending.');
                    if (!swap.claimingEmployeeId) throw new Error('No employee has claimed this swap yet.');

                    const origShift = swap.requestingShift;
                    const claimShift = swap.claimingShift;
                    if (!origShift || origShift.businessProfileId !== context.businessProfileId) {
                        throw new Error('Original shift not found in this business.');
                    }
                    if (claimShift && claimShift.businessProfileId !== context.businessProfileId) {
                        throw new Error('Claiming shift not found in this business.');
                    }

                    const claimedEmployee = await tx.businessEmployee.findFirst({
                        where: { id: swap.claimingEmployeeId, businessProfileId: context.businessProfileId },
                        select: { id: true, userId: true, status: true },
                    });
                    const requestingEmployee = await tx.businessEmployee.findFirst({
                        where: { id: swap.requestingEmployeeId, businessProfileId: context.businessProfileId },
                        select: { id: true, userId: true, status: true },
                    });
                    if (!claimedEmployee || !requestingEmployee) throw new Error('Swap employee is not part of this business.');
                    if (claimedEmployee.status !== 'ACTIVE' || !canHandOver(requestingEmployee) || (claimShift && requestingEmployee.status !== 'ACTIVE')) {
                        throw new Error('Both employees must be active to approve a swap.');
                    }
                    if (origShift.employeeId !== requestingEmployee.id) {
                        throw new Error('The requested shift assignment changed before approval.');
                    }
                    if (claimShift && claimShift.employeeId !== claimedEmployee.id) {
                        throw new Error('The claiming shift assignment changed before approval.');
                    }
                    if (claimShift && claimShift.status !== 'SCHEDULED') {
                        throw new Error('The claiming shift must still be scheduled.');
                    }
                    if (origShift.status !== 'SCHEDULED') {
                        throw swapRefusal(409, 'SHIFT_NOT_SCHEDULED', 'The requested shift is no longer scheduled.');
                    }
                    if (hasStarted(origShift) || (claimShift && hasStarted(claimShift))) {
                        throw swapRefusal(409, 'SHIFT_STARTED', 'This shift has already started, so it can no longer change hands.');
                    }
                    // The claim is the swap's last write while it waits, so a
                    // shift written after it is not the one agreed to.
                    if ([origShift, claimShift].some((shift) => shift && shift.updatedAt > swap.updatedAt)) {
                        throw swapRefusal(409, 'SHIFT_CHANGED', 'The shift was edited after a colleague agreed to take it. Turn this request down so it can be asked again.');
                    }

                    // The claimer's schedule may have filled up since.
                    await this._tryLockEmployeeSchedules(tx, [claimedEmployee.id, requestingEmployee.id]);
                    const swapping = claimShift ? [origShift.id, claimShift.id] : [origShift.id];
                    if (await this._findOverlappingShift(tx, { businessProfileId: context.businessProfileId, employeeId: claimedEmployee.id }, origShift, swapping)) {
                        throw swapRefusal(409, 'SHIFT_OVERLAP', 'The colleague covering this shift now has another shift at that time.');
                    }
                    if (claimShift && await this._findOverlappingShift(tx, { businessProfileId: context.businessProfileId, employeeId: requestingEmployee.id }, claimShift, swapping)) {
                        throw swapRefusal(409, 'SHIFT_OVERLAP', 'The employee asking for cover has another shift at the time given back.');
                    }

                    await tx.shift.update({
                        where: { id: origShift.id },
                        data: { employeeId: claimedEmployee.id, userId: claimedEmployee.userId },
                    });

                    if (claimShift) {
                        await tx.shift.update({
                            where: { id: claimShift.id },
                            data: { employeeId: requestingEmployee.id, userId: requestingEmployee.userId },
                        });
                    }

                    const finalized = await tx.shiftSwap.updateMany({
                        where: {
                            id: swapId,
                            businessProfileId: context.businessProfileId,
                            status: 'PENDING',
                        },
                        data: { status: 'APPROVED', managerNote, respondedAt: new Date() },
                    });
                    if (finalized.count !== 1) throw new Error('Swap was already resolved.');
                    return tx.shiftSwap.findUnique({ where: { id: swapId } });
                }, { isolationLevel: 'Serializable' });
            } catch (error) {
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) {
                    throw error;
                }
                await waitForSerializableRetry(attempt);
            }
        }

        throw new Error('Shift swap approval failed after retries.');
    }

    async rejectShiftSwap(swapId, managerNote) {
        const context = this._getBusinessContext();
        const result = await this.prisma.shiftSwap.updateMany({
            where: {
                id: swapId,
                businessProfileId: context.businessProfileId,
                status: 'PENDING',
            },
            data: { status: 'REJECTED', managerNote, respondedAt: new Date() },
        });
        if (result.count !== 1) throw new Error('Swap not found or already resolved.');
        return this.prisma.shiftSwap.findUnique({ where: { id: swapId } });
    }

    // unclaimed: only swaps nobody has claimed yet (claimingEmployeeId null),
    // the ones a worker can still take.
    async getShiftSwaps(businessProfileId, { status, unclaimed = false } = {}) {
        const where = { businessProfileId };
        if (status) where.status = status;
        if (unclaimed) where.claimingEmployeeId = null;
        return this.prisma.shiftSwap.findMany({
            where,
            include: SWAP_INCLUDE,
            orderBy: { createdAt: 'desc' },
        });
    }

    // The open swaps as one worker sees them, soonest first. A swap whose
    // shift has started, changed hands or lost its worker cannot be claimed,
    // so it is left out. Each row says whether THIS worker may claim it; the
    // claim itself checks everything again.
    async getOpenShiftSwaps({ businessProfileId, employeeId, userId }) {
        const now = new Date();
        const rows = (await this.getShiftSwaps(businessProfileId, { status: 'PENDING', unclaimed: true }))
            .filter((swap) => swap.requestingShift
                && swap.requestingShift.employeeId === swap.requestingEmployeeId
                && swap.requestingShift.status === 'SCHEDULED'
                && canHandOver(swap.requestingEmployee)
                && !hasStarted(swap.requestingShift, now))
            .sort((a, b) => new Date(a.requestingShift.startTime) - new Date(b.requestingShift.startTime));
        if (rows.length === 0) return [];

        const [own, offers] = await Promise.all([
            this.prisma.shift.findMany({
                where: { userId, status: { in: ACTIVE_SHIFT_STATUSES }, endTime: { gt: now } },
                select: { id: true, startTime: true, endTime: true },
            }),
            this.prisma.shiftSwap.findMany({
                where: { claimingUserId: userId, status: 'PENDING', requestingShift: { endTime: { gt: now } } },
                select: { requestingShift: { select: { startTime: true, endTime: true } } },
            }),
        ]);
        const taken = [...own, ...offers.map((offer) => offer.requestingShift)];
        return rows.map((swap) => {
            const isMine = swap.requestingEmployeeId === employeeId;
            const clash = !isMine && taken.some((shift) => overlaps(shift, swap.requestingShift));
            return {
                ...swap,
                isMine,
                canClaim: !isMine && !clash,
                blockedCode: isMine ? 'OWN_SWAP' : clash ? 'SHIFT_OVERLAP' : null,
            };
        });
    }

    // The swaps this person asked for or offered to cover, newest first, so
    // the app shows the server's state and never its own guess.
    async getUserShiftSwaps(userId, businessProfileId) {
        const rows = await this.prisma.shiftSwap.findMany({
            where: {
                ...(businessProfileId ? { businessProfileId } : {}),
                OR: [{ requestingUserId: userId }, { claimingUserId: userId }],
                // The shifts left open when their job ended are not requests of theirs.
                NOT: { requestingUserId: userId, status: 'PENDING', requestingEmployee: { status: 'TERMINATED' } },
            },
            include: SWAP_INCLUDE,
            orderBy: { createdAt: 'desc' },
            take: 100,
        });
        return rows.map((swap) => ({ ...swap, isMine: swap.requestingUserId === userId }));
    }
}

module.exports = { ShiftService, finishShift, lateness, OPEN_SHIFT };
