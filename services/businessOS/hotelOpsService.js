// 📁 services/businessOS/hotelOpsService.js
// services/businessOS/hotelOpsService.js
// =============================================================================
// Hotel Operations Service — room management, housekeeping Kanban,
// and front desk (arrivals, departures, in-house guests).
// =============================================================================

const { EMPLOYEE_PEER_SELECT } = require('./employeeFields');
const { withTaskRoom, lockRoomAuthority } = require('../housekeepingWrite');
const { employeeRights } = require('../access/effectiveRights');
const { lockWorkAuthority } = require('../access/lockWorkAuthority');
const { scopeOf, resolveOutletScope } = require('../access/outletScope');
const roomAvailability = require('../hotelRoomAvailability');
const hotelRooms = require('../hotelRooms');
const hotelRates = require('../hotelRates');
const { startOfUtcDay, addUtcDays, findNightlyRates, nightlyGhsTotal } = require('../hotelPricingService');
const { dayPriceOf } = require('../hotelDayStay');
const { withGuest, otherDatesOf, nightsBetween, stayKind, guestTimes, timeWords, ghs2 } = require('../reservationView');

// The housekeeping tasks that clean a room (and the inspection of a clean):
// only these put a CLEANING room back on sale (_freeAfterTask).
// The task type is free text: any "..._CLEAN" a hotel uses (STAYOVER_CLEAN)
// is a clean too. A repair (MAINTENANCE) or something brought to the room
// (GUEST_TOWELS, GUEST_AMENITY) is not.
const ROOM_CLEAN_TASKS = Object.freeze(['CHECKOUT_CLEAN', 'DAILY_REFRESH', 'DEEP_CLEAN', 'GUEST_HOUSEKEEPING', 'INSPECTION']);
const isRoomClean = (taskType) => typeof taskType === 'string' && (ROOM_CLEAN_TASKS.includes(taskType) || /_CLEAN$/.test(taskType));

// What a guest asked for and leaves with: theirs is over when they check out.
// A repair they asked for (MAINTENANCE) still has to be done.
const GUEST_ERRANDS = Object.freeze(['GUEST_TOWELS', 'GUEST_HOUSEKEEPING', 'GUEST_AMENITY']);
// An open clean that readies the room for the next guest: not an inspection,
// and not something the guest who was in it asked for.
const isTurnover = (taskType) => isRoomClean(taskType) && taskType !== 'INSPECTION' && !GUEST_ERRANDS.includes(taskType);
const CHECKOUT_CHECKLIST = Object.freeze([
    'Strip & remake beds', 'Clean bathroom & restock amenities', 'Vacuum/sweep floor', 'Dust surfaces & furniture',
    'Empty trash & replace liners', 'Check mini-bar & restock', 'Replace towels',
]);

const MAX_INSPECTION_NOTE = 500; // HotelHousekeepingTask.inspectionNote
const refusal = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

class HotelOpsService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    // ═══ ROOM MANAGEMENT ═══════════════════════════════════════════════════

    // The rooms themselves: services/hotelRooms.js.
    createRoom(body) { return hotelRooms.createRoom(this.prisma, body); }
    getRooms(businessProfileId, query) { return hotelRooms.listRooms(this.prisma, businessProfileId, query); }
    updateRoom(roomId, body, businessProfileId) { return hotelRooms.updateRoom(this.prisma, roomId, body, businessProfileId); }
    bulkCreateRooms(businessProfileId, body) { return hotelRooms.bulkCreateRooms(this.prisma, businessProfileId, body); }
    retireRoom(roomId, businessProfileId) { return hotelRooms.retireRoom(this.prisma, roomId, businessProfileId); }
    bringBackRoom(roomId, businessProfileId) { return hotelRooms.bringBackRoom(this.prisma, roomId, businessProfileId); }
    blockRoom(roomId, body, businessProfileId) { return hotelRooms.blockRoom(this.prisma, roomId, body, businessProfileId); }
    deleteRoomBlock(blockId, businessProfileId) { return hotelRooms.deleteRoomBlock(this.prisma, blockId, businessProfileId); }

    // r34/F — ROOM-STATUS AUTHORITY. The status mutation is a competing
    // authority against moveRoom / createWalkIn / housekeeping, so it must
    // never corrupt the occupancy projection ({ currentReservationId,
    // status, checkedInAt, checkoutDueAt }) under concurrency:
    //   • the mutation carries the tenant predicate itself (conditional
    //     updateMany on { id, businessProfileId }) — a pre-read no longer
    //     doubles as authorization;
    //   • a room currently held by a reservation (currentReservationId set)
    //     can never be flipped to AVAILABLE by a bare status edit —
    //     availability is the checkout/move flows' exclusive transition,
    //     and OCCUPIED without a holding reservation cannot be fabricated
    //     here either (both would desync the occupancy projection);
    //   • the update is CAS'd on the occupancy state observed by the read
    //     (currentReservationId): if a concurrent check-in/move/checkout
    //     changed it between read and write, count === 0, the loop re-reads
    //     committed truth and re-validates instead of overwriting blindly.
    async updateRoomStatus(roomId, status, notes, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const VALID_STATUSES = ['AVAILABLE', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'RESERVED'];
        if (!VALID_STATUSES.includes(status)) throw new Error('Invalid room status.');

        for (let attempt = 0; attempt < 3; attempt += 1) {
            const room = await this.prisma.hotelRoom.findFirst({
                where: { id: roomId, businessProfileId },
                select: { id: true, status: true, currentReservationId: true, retiredAt: true },
            });
            if (!room) throw new Error('Room not found.');
            if (room.retiredAt) throw refusal(409, 'ROOM_RETIRED', 'This room was taken out of your list. Bring it back first.');

            // Occupancy integrity: while a reservation holds the room, the
            // status authority may not claim it is AVAILABLE; when no
            // reservation holds it, it may not claim OCCUPIED.
            if (room.currentReservationId && status === 'AVAILABLE') {
                throw new Error('Room is held by a checked-in reservation — release it through checkout or a room move before marking it available.');
            }
            if (!room.currentReservationId && status === 'OCCUPIED') {
                throw new Error('Room has no checked-in reservation — OCCUPIED is set exclusively by check-in, walk-in, and room moves.');
            }

            const claimed = await this.prisma.hotelRoom.updateMany({
                where: {
                    id: roomId,
                    businessProfileId,
                    currentReservationId: room.currentReservationId,
                },
                data: { status, notes },
            });
            if (claimed.count === 1) {
                return this.prisma.hotelRoom.findFirst({ where: { id: roomId, businessProfileId } });
            }
            // count === 0: the occupancy state changed under us — retry
            // against committed truth; the loop's re-read re-validates the
            // integrity rules on the fresh state.
        }
        throw new Error('Room state changed concurrently; retry the status update.');
    }

    /**
     * GET /hotel/room-rack?date&days — every room and who is in it on `date`,
     * and, for a week view, all its stays over `days` days from then, with the
     * days it is closed (blocks) beside them.
     */
    async getRoomRack(businessProfileId, date, days = 1) {
        const targetDate = startOfUtcDay(date || new Date());
        if (!targetDate) throw refusal(400, 'DATES_INVALID', 'Send the day as a date.');
        const count = Math.min(Math.max(Number.parseInt(days, 10) || 1, 1), 62);
        const nextDay = addUtcDays(targetDate, 1);
        const rooms = await this.prisma.hotelRoom.findMany({
            where: { businessProfileId, retiredAt: null },
            include: { roomBlocks: hotelRooms.blocksFrom(targetDate) },
            orderBy: [{ floor: 'asc' }, { roomNumber: 'asc' }],
        });

        // Stays that cover these days: they start before the last one is over
        // and end after the first one begins.
        const reservations = await this.prisma.reservation.findMany({
            where: {
                businessProfileId,
                status: { in: ['CONFIRMED', 'CHECKED_IN', 'PENDING'] },
                startDatetime: { lt: addUtcDays(targetDate, count) },
                endDatetime: { gt: targetDate },
            },
            include: { customer: { select: { username: true, displayName: true } } },
        });

        // A room is occupied on the date when a checked-in or confirmed stay
        // covers it; a pending request is shown but does not occupy it. When
        // several stays touch the date (one leaving, one arriving), the
        // checked-in one is shown first, then a confirmed one, and of two
        // alike the one for the day before the one for the night.
        const RANK = { CHECKED_IN: 0, CONFIRMED: 1, PENDING: 2 };
        const OCCUPYING = new Set(['CHECKED_IN', 'CONFIRMED']);
        return rooms.map((row) => {
            const room = hotelRooms.withBlocks(row);
            const stays = reservations.filter((r) => r.serviceItemId === room.id).map((r) => ({ ...withGuest(r), ...stayKind(r) }));
            const reservation = stays
                .filter((r) => count === 1 || (r.startDatetime < nextDay && r.endDatetime > targetDate))
                .sort((a, b) => RANK[a.status] - RANK[b.status] || Number(b.dayStay) - Number(a.dayStay))[0];
            const today = targetDate.toISOString().slice(0, 10);
            return {
                ...room,
                reservation: reservation || null,
                isOccupied: !!reservation && OCCUPYING.has(reservation.status),
                guestName: reservation?.guest.name || null,
                isClosed: room.blocks.some((b) => b.firstDay <= today && b.lastDay >= today),
                // One day too: a room can have a day guest and a night guest.
                stays: stays.sort((a, b) => a.startDatetime - b.startDatetime).map((r) => ({
                    id: r.id, reservationRef: r.reservationRef, status: r.status, guestName: r.guest.name,
                    startDatetime: r.startDatetime, endDatetime: r.endDatetime, kind: r.kind, from: r.from, until: r.until,
                })),
            };
        });
    }

    // ═══ HOUSEKEEPING ═══════════════════════════════════════════════════════

    // Auto-generate housekeeping task on checkout
    async generateHousekeepingTask(reservationId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const reservation = await this.prisma.reservation.findFirst({
            where: { id: reservationId, businessProfileId },
            include: { businessProfile: true },
        });
        if (!reservation) throw new Error('Reservation not found.');
        if (!reservation.serviceItemId) throw new Error('Reservation has no room assigned.');

        const room = await this.prisma.hotelRoom.findFirst({
            where: { id: reservation.serviceItemId, businessProfileId },
            select: { id: true },
        });
        if (!room) throw new Error('Reservation room not found for this business.');

        return this.sendToClean({ businessProfileId, roomId: room.id, reservationId });
    }

    /**
     * A guest left the room (checkout, or a move to another one): it ends in a
     * clean whose finishing puts it back on sale, always. What that guest had
     * asked for and nobody brought yet is closed with them. A clean already
     * open for the room is this one; towels or a repair are not a clean. The
     * room goes to CLEANING only when nobody holds it (r34/F) and it is in
     * service: a MAINTENANCE room stays out of service.
     * Call inside the transaction that releases the room. Returns the clean.
     */
    async sendToClean({ businessProfileId, roomId, reservationId = null, now = new Date() }) {
        if (reservationId) {
            await this.prisma.hotelHousekeepingTask.updateMany({
                where: { businessProfileId, reservationId, taskType: { in: GUEST_ERRANDS }, status: { in: ['PENDING', 'IN_PROGRESS'] } },
                data: { status: 'COMPLETED', completedAt: now },
            });
        }
        const open = await this.prisma.hotelHousekeepingTask.findMany({
            where: { roomId, businessProfileId, status: { in: ['PENDING', 'IN_PROGRESS'] } },
        });
        const task = open.find((t) => isTurnover(t.taskType)) || await this.prisma.hotelHousekeepingTask.create({
            data: {
                businessProfileId,
                roomId,
                reservationId,
                taskType: 'CHECKOUT_CLEAN',
                priority: 5,
                checklistItems: CHECKOUT_CHECKLIST.map((item) => ({ task: item, done: false })),
            },
        });
        await this.prisma.hotelRoom.updateMany({
            where: { id: roomId, businessProfileId, currentReservationId: null, status: { not: 'MAINTENANCE' } },
            data: { status: 'CLEANING' },
        });
        return task;
    }

    async assignHousekeepingTask(taskId, employeeId, businessProfileId, access = null) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (typeof employeeId !== 'string' || !employeeId.trim()) throw refusal(400, 'EMPLOYEE_REQUIRED', 'Choose an employee.');
        const changed = () => refusal(409, 'HOUSEKEEPING_CHANGED', 'The task changed. Refresh your rooms.');
        return withTaskRoom(this.prisma, taskId, businessProfileId, async tx => {
            if (typeof tx.$queryRaw === 'function') {
                await tx.$queryRaw`
                    SELECT id FROM "BusinessEmployee" WHERE "businessProfileId" = ${businessProfileId}
                    AND (id = ${employeeId} OR "userId" = ${access?.actorId ?? null}) ORDER BY id FOR SHARE`;
            }
            const employee = await tx.businessEmployee.findFirst({
                where: { id: employeeId, businessProfileId, status: 'ACTIVE' },
                select: {
                    id: true, userId: true, role: true, businessProfileId: true, permissions: true,
                    roleAssignments: { include: { role: true } },
                },
            });
            if (!employee) throw refusal(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found.');
            if (!['HOUSEKEEPER', 'MANAGER', 'SUPERVISOR'].includes(employee.role)) {
                throw refusal(400, 'HOUSEKEEPER_REQUIRED', 'Only housekeepers, supervisors, or managers can be assigned.');
            }
            const where = { id: taskId, businessProfileId };
            const task = await tx.hotelHousekeepingTask.findFirst({
                where, include: { room: { select: { locationId: true, location: { select: { businessProfileId: true, isActive: true } } } } },
            });
            if (!task) throw refusal(404, 'TASK_NOT_FOUND', 'Task not found.');
            if (!['PENDING', 'IN_PROGRESS'].includes(task.status)) throw changed();
            const outlet = task.room?.locationId ?? null;
            if (access?.locationId !== undefined && access.locationId !== outlet) throw changed();
            if (outlet && (task.room.location?.businessProfileId !== businessProfileId || !task.room.location.isActive)) throw changed();
            // The /mine, /take and /done routes use the same work right.
            // Being eligible for inspection alone does not let someone clean.
            const right = 'hotel.housekeeping.manage';
            if (access && !access.admin) {
                const owner = await tx.businessProfile.findFirst({ where: { id: businessProfileId, userId: access.actorId }, select: { id: true } });
                const scope = await resolveOutletScope(tx, { businessProfileId, userId: access.actorId, isOwner: Boolean(owner) });
                if (!scope.can(right, outlet)) throw refusal(403, 'OUTLET_FORBIDDEN', 'You cannot assign work at this hotel.');
            }
            if (!scopeOf(employeeRights(employee)).can(right, outlet)) {
                throw refusal(403, 'HOUSEKEEPER_NOT_AT_OUTLET', 'Choose someone who can clean rooms at this hotel.');
            }
            if (task.status === 'IN_PROGRESS' && task.employeeId === employeeId && task.userId === employee.userId) {
                const { room, ...current } = task;
                void room;
                return current;
            }
            const at = new Date();
            const write = await tx.hotelHousekeepingTask.updateMany({
                where: { ...where, status: task.status, updatedAt: task.updatedAt, employeeId: task.employeeId, userId: task.userId },
                data: { employeeId, userId: employee.userId, status: 'IN_PROGRESS', assignedAt: at, startedAt: at },
            });
            if (write.count !== 1) throw changed();
            return tx.hotelHousekeepingTask.findFirst({ where });
        });
    }

    async updateChecklist(taskId, itemIndex, done, businessProfileId, actorId, authority) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const guarded = arguments.length >= 5;
        return withTaskRoom(this.prisma, taskId, businessProfileId, async (tx, room) => {
            if (guarded) await lockRoomAuthority(tx, room, { businessProfileId, userId: actorId, authority }, { method: 'PATCH' });
            return new HotelOpsService(tx)._updateChecklist(taskId, itemIndex, done, businessProfileId, actorId, guarded);
        });
    }

    async _updateChecklist(taskId, itemIndex, done, businessProfileId, actorId, guarded) {
        const task = await this.prisma.hotelHousekeepingTask.findFirst({
            where: { id: taskId, businessProfileId },
        });
        if (!task) throw new Error('Task not found.');

        const conflict = () => Object.assign(new Error('The task changed or is no longer yours. Refresh your rooms.'), {
            statusCode: 409, code: 'NOT_YOUR_TASK',
        });
        if (guarded && (!actorId || task.userId !== actorId || task.status !== 'IN_PROGRESS')) throw conflict();
        if (!Array.isArray(task.checklistItems) || !Number.isInteger(itemIndex) || itemIndex < 0 ||
            itemIndex >= task.checklistItems.length || typeof done !== 'boolean') {
            throw Object.assign(new Error('Choose a checklist item and its checked state.'), { statusCode: 400, code: 'INVALID_CHECKLIST_ITEM' });
        }
        const checklist = [...task.checklistItems];
        if (itemIndex >= 0 && itemIndex < checklist.length) {
            checklist[itemIndex] = { ...checklist[itemIndex], done };
        }

        // A malformed entry or a string flag cannot put a room back on sale.
        const allDone = checklist.every(item => item?.done === true &&
            typeof item.task === 'string' && item.task.trim().length > 0);
        const completesNow = allDone && task.status !== 'COMPLETED' && task.status !== 'INSPECTED';
        const at = new Date();

        const data = { checklistItems: checklist, ...(completesNow && { status: 'COMPLETED', completedAt: at }) };
        let updated;
        if (guarded) {
            // A reassignment or another tick between the read and the write must not be overwritten.
            const result = await this.prisma.hotelHousekeepingTask.updateMany({
                where: { id: taskId, businessProfileId, userId: actorId, status: 'IN_PROGRESS',
                    checklistItems: { equals: task.checklistItems } },
                data,
            });
            if (result.count !== 1) throw conflict();
            updated = { ...task, ...data };
        } else {
            updated = await this.prisma.hotelHousekeepingTask.update({ where: { id: taskId }, data });
        }
        // Ticking the last item completes the task: the room moves on as
        // when /complete is used. It used to stay CLEANING, off sale.
        if (completesNow) await this._freeAfterTask(task, businessProfileId, at, { justDone: true });
        return updated;
    }

    // The one step every way of finishing a clean shares (/complete, the last
    // checklist item, a passed inspection): the room goes from CLEANING back
    // to AVAILABLE, and from DIRTY too when the clean was finished just now
    // (justDone): a room somebody marked dirty is clean when its clean is done.
    // An old clean, inspected or repeated later, says nothing about a room that
    // became dirty since. r34/F — a CONDITIONAL transition: if the room was
    // re-occupied (walk-in/move) or re-blocked while housekeeping ran, the
    // task completes but the room is NOT forced AVAILABLE — a bare update
    // used to be able to mark a currently-occupied room as available,
    // silently desyncing the occupancy projection.
    //
    // completedAt, when given, is the task's completion time, written as the
    // room's updatedAt: the room then records that this task's clean is what
    // put it on sale, until anything else writes to the room (a failed
    // inspection relies on it; see inspectHousekeeping).
    // Only a clean puts a room back on sale: finishing a repair, towels or
    // something brought to the room leaves the room as it is. And only the
    // last open clean of the room does: with another clean still waiting or
    // under way, the room stays CLEANING.
    async _freeAfterTask(task, businessProfileId, completedAt = null, { justDone = false } = {}) {
        if (!task || !isRoomClean(task.taskType)) return { count: 0 };
        const open = await this.prisma.hotelHousekeepingTask.findMany({
            where: { businessProfileId, roomId: task.roomId, id: { not: task.id }, status: { in: ['PENDING', 'IN_PROGRESS'] } },
            select: { id: true, taskType: true },
        });
        if (open.some((t) => isRoomClean(t.taskType))) return { count: 0 };
        return this._freeCleanedRoom(task.roomId, businessProfileId, completedAt, justDone ? { in: ['CLEANING', 'DIRTY'] } : 'CLEANING');
    }

    async _freeCleanedRoom(roomId, businessProfileId, completedAt = null, from = 'CLEANING') {
        return this.prisma.hotelRoom.updateMany({
            where: { id: roomId, businessProfileId, status: from, currentReservationId: null },
            data: { status: 'AVAILABLE', ...(completedAt ? { updatedAt: completedAt } : {}) },
        });
    }

    // No route calls this: it does not check whose task it is. A person's
    // "done" goes through hotelStaffService (finishTask, completeTask).
    async completeHousekeeping(taskId, { photoProofUrl, notes }, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const task = await this.prisma.hotelHousekeepingTask.findFirst({
            where: { id: taskId, businessProfileId },
        });
        if (!task) throw new Error('Task not found.');

        const room = await this.prisma.hotelRoom.findFirst({ where: { id: task.roomId, businessProfileId }, select: { id: true } });
        if (!room) throw new Error('Task room not found for this business.');

        const at = new Date();
        const updated = await this.prisma.hotelHousekeepingTask.update({
            where: { id: taskId },
            data: {
                status: 'COMPLETED',
                completedAt: at,
                afterPhotoUrl: photoProofUrl,
                description: notes,
            },
        });

        await this._freeAfterTask(task, businessProfileId, at, { justDone: true });

        return updated;
    }

    /**
     * POST /api/business-os/hotel/housekeeping/:id/inspect { passed, notes } —
     * an inspector's answer on finished work. Only a COMPLETED task can be
     * inspected, once per clean, and failing it needs a reason for whoever
     * must do it again.
     */
    async inspectCompletedTask(taskId, { passed, notes, expectedCompletedAt } = {}, businessProfileId, authority) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (typeof passed !== 'boolean') throw refusal(400, 'INSPECTION_RESULT_REQUIRED', 'Say whether the task passed or failed.');
        if (notes != null && typeof notes !== 'string') throw refusal(400, 'INVALID_NOTE', 'The inspection note must be text.');
        const reason = (notes || '').trim();
        if (!passed && !reason) throw refusal(400, 'REASON_REQUIRED', 'Say why it failed, so it can be put right.');
        if (reason.length > MAX_INSPECTION_NOTE) throw refusal(400, 'NOTE_TOO_LONG', `Keep it under ${MAX_INSPECTION_NOTE} characters.`);
        return withTaskRoom(this.prisma, taskId, businessProfileId, tx =>
            new HotelOpsService(tx)._inspectCompletedTask(taskId, { passed, reason, expectedCompletedAt }, businessProfileId, authority));
    }

    async _inspectCompletedTask(taskId, { passed, reason, expectedCompletedAt }, businessProfileId, authority) {
        const where = { id: String(taskId), businessProfileId };
        const task = await this.prisma.hotelHousekeepingTask.findFirst({
            where, include: { room: { select: { locationId: true, location: { select: { businessProfileId: true, isActive: true } } } } },
        });
        if (!task) throw refusal(404, 'TASK_NOT_FOUND', 'Task not found.');
        // A supervisor can lose this room while the inspection waits for
        // its lock. Read the outlet from the locked room and check again.
        const locationId = task.room?.locationId ?? null;
        if (locationId && (task.room.location?.businessProfileId !== businessProfileId || !task.room.location.isActive)) {
            throw refusal(409, 'HOUSEKEEPING_CHANGED', 'The room changed. Refresh your rooms.');
        }
        await lockWorkAuthority(this.prisma, {
            ...authority, businessProfileId, locationId,
            right: 'hotel.housekeeping.inspect', method: 'POST', requireStored: true,
        });
        const notReady = () => refusal(409, 'NOT_READY_TO_INSPECT', 'Only a finished task that has not been inspected yet can be inspected.');
        if (task.status !== 'COMPLETED') throw notReady();
        // Older clients omit this. A review opened before rework must not
        // decide a later clean, even if it has the same task ID.
        if (expectedCompletedAt !== undefined &&
            (!task.completedAt || task.completedAt.toISOString() !== expectedCompletedAt)) {
            throw notReady();
        }
        // completedAt too: this answer is about the clean that was read, not
        // one sent back and done again in the meantime.
        const written = await this.prisma.hotelHousekeepingTask.updateMany({
            where: { ...where, status: 'COMPLETED', completedAt: task.completedAt },
            data: {
                status: passed ? 'INSPECTED' : 'IN_PROGRESS',
                inspectedAt: new Date(),
                inspectionNote: reason || null,
                inspectionPassed: passed,
            },
        });
        if (written.count === 0) throw notReady();
        await this._roomAfterInspection(task, passed, businessProfileId);
        return this.prisma.hotelHousekeepingTask.findFirst({ where });
    }

    // No route calls this: it takes a task in any state (inspectCompletedTask).
    async inspectHousekeeping(taskId, { passed, notes }, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const task = await this.prisma.hotelHousekeepingTask.findFirst({
            where: { id: taskId, businessProfileId },
        });
        if (!task) throw new Error('Task not found.');

        // A failed inspection reopens the task in the same write. The userId
        // belongs to the assignee, including an owner working without a staff row.
        const newStatus = passed ? 'INSPECTED' : 'IN_PROGRESS';

        const updated = await this.prisma.hotelHousekeepingTask.update({
            where: { id: taskId },
            data: {
                status: newStatus,
                inspectedAt: new Date(),
                inspectionNote: notes ?? null,
                inspectionPassed: passed,
            },
        });
        await this._roomAfterInspection(task, passed, businessProfileId);
        return updated;
    }

    // task is the row as it was before the inspection was written.
    async _roomAfterInspection(task, passed, businessProfileId) {
        if (passed) {
            // A passed inspection finishes the clean however the task got
            // here (an inspector may pass a task nobody marked complete): the
            // room moves on as with /complete. It used to stay CLEANING.
            await this._freeAfterTask(task, businessProfileId);
        } else {
            // If failed, reopen the task. The room comes off sale (back to
            // CLEANING) only when this task's clean is what put it on sale:
            // its completion freed the room (the room's updatedAt is the
            // task's completedAt, written together by _freeCleanedRoom) and
            // nothing has written to the room since. It used to take any free
            // AVAILABLE room off sale: a room that was already on sale before
            // the task (a refresh of an available room), or one a later clean
            // or stay has moved on since this stale task.
            if (task.completedAt) {
                await this.prisma.hotelRoom.updateMany({
                    where: {
                        id: task.roomId,
                        businessProfileId,
                        status: 'AVAILABLE',
                        currentReservationId: null,
                        updatedAt: task.completedAt,
                    },
                    data: { status: 'CLEANING' },
                });
            }
        }
    }

    async getHousekeepingBoard(businessProfileId) {
        const [pending, inProgress, completed, inspected, failed] = await Promise.all([
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'PENDING' },
                include: { room: true },
                orderBy: { createdAt: 'asc' },
            }),
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'IN_PROGRESS' },
                include: { room: true, employee: { select: EMPLOYEE_PEER_SELECT } },
                orderBy: { startedAt: 'asc' },
            }),
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'COMPLETED' },
                include: { room: true, employee: { select: EMPLOYEE_PEER_SELECT } },
                // Completing a clean puts it in the inspector's active queue.
                // Only an inspection moves it into the limited history below.
                orderBy: [{ completedAt: 'desc' }, { id: 'asc' }],
            }),
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'INSPECTED' },
                include: { room: true },
                orderBy: [{ inspectedAt: 'desc' }, { id: 'asc' }],
                take: 20,
            }),
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'FAILED' },
                include: { room: true },
                orderBy: { inspectedAt: 'desc' },
            }),
        ]);

        // An older board includes updatedAt but cannot commit a review.
        // Advertise the exact version the shared finish handler will accept.
        const { checklistVersion } = require('../hotelStaffService');
        const active = inProgress.map(task => {
            const version = checklistVersion(task);
            return version ? { ...task, checklistVersion: version } : task;
        });
        return { pending, inProgress: active, completed, inspected, failed };
    }

    // ═══ FRONT DESK ═════════════════════════════════════════════════════════

    async getFrontDeskOverview(businessProfileId, date) {
        const targetDate = startOfUtcDay(date || new Date());
        if (!targetDate) throw refusal(400, 'DATES_INVALID', 'Send the day as a date.');
        const nextDay = addUtcDays(targetDate, 1);
        const include = { customer: { select: { username: true, displayName: true, phoneNumber: true } } };

        const [arrivals, late, departures, inHouse, available] = await Promise.all([
            // Arrivals: reservations starting today (status CONFIRMED or PENDING)
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: { in: ['CONFIRMED', 'PENDING'] },
                    startDatetime: { gte: targetDate, lt: nextDay },
                },
                include,
                orderBy: { startDatetime: 'asc' },
            }),
            // Expected on an earlier day and not here yet, with nights left:
            // the booking is theirs until its last day.
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: 'CONFIRMED',
                    startDatetime: { lt: targetDate },
                    endDatetime: { gt: targetDate },
                },
                include,
                orderBy: { startDatetime: 'asc' },
            }),
            // Departures: reservations ending today (status CHECKED_IN)
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: 'CHECKED_IN',
                    endDatetime: { gte: targetDate, lt: nextDay },
                },
                include,
                orderBy: { endDatetime: 'asc' },
            }),
            // In-house: currently checked-in guests
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: 'CHECKED_IN',
                },
                include,
                orderBy: { startDatetime: 'asc' },
            }),
            // Available rooms
            this.prisma.hotelRoom.count({
                where: { businessProfileId, status: 'AVAILABLE' },
            }),
        ]);

        // Enrich from the authoritative HotelRoom inventory, not legacy BusinessProduct rows.
        const allReservations = [...arrivals, ...late, ...departures, ...inHouse];
        const roomIds = [...new Set(allReservations.map(r => r.serviceItemId).filter(Boolean))];
        const rooms = roomIds.length > 0
            ? await this.prisma.hotelRoom.findMany({
                where: { id: { in: roomIds }, businessProfileId },
                select: { id: true, roomNumber: true, roomType: true, floor: true, status: true },
            })
            : [];
        const roomMap = Object.fromEntries(rooms.map(r => [r.id, r]));
        const business = inHouse.length
            ? await this.prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessMeta: true } })
            : null;
        const now = new Date();
        const enrich = (list) => list.map(r => ({
            ...withGuest(r),
            ...stayKind(r),
            nights: nightsBetween(r.startDatetime, r.endDatetime),
            // Still here after they should have left: a day guest the same day.
            lateDeparture: r.status === 'CHECKED_IN' && now > lastMoment(r, business),
            otherDates: otherDatesOf(r),
            room: r.serviceItemId ? (roomMap[r.serviceItemId] || null) : null,
        }));

        return {
            date: targetDate,
            arrivals: arrivals.length,
            expectedEarlier: late.length,
            departures: departures.length,
            inHouse: inHouse.length,
            availableRooms: available,
            arrivalList: enrich(arrivals),
            expectedEarlierList: enrich(late),
            departureList: enrich(departures),
            inHouseList: enrich(inHouse),
        };
    }
}

module.exports = { HotelOpsService, ROOM_CLEAN_TASKS, isRoomClean, isTurnover };


// ═══ PRICES BY NIGHT (services/hotelRates.js) ═══════════════════════════════

HotelOpsService.prototype.getRateCalendar = function(businessProfileId, options = 14) {
    return hotelRates.rateCalendar(this.prisma, businessProfileId, typeof options === 'object' ? options : { days: options });
};

HotelOpsService.prototype.upsertRateOverride = async function(businessProfileId, { roomType, date, priceUsdc, priceGhs, note }) {
    const { parseGhsRate } = require('../hotelPricingService');
    const ghs = parseGhsRate(priceGhs, 'priceGhs');
    const usdcRaw = Number.parseFloat(priceUsdc);
    const usdc = Number.isFinite(usdcRaw) && usdcRaw > 0 ? usdcRaw : null;
    if (!ghs && usdc == null) {
        throw Object.assign(new Error('Set the price for that night in cedis.'), { code: 'PRICE_REQUIRED', statusCode: 400 });
    }
    const dateObj = new Date(date);
    const data = { priceUsdc: usdc, priceGhs: ghs || null, note };
    const existing = await this.prisma.hotelRateOverride.findFirst({
        where: { businessProfileId, roomType: roomType || null, roomId: null, date: dateObj },
    });
    if (existing) {
        return this.prisma.hotelRateOverride.update({
            where: { id: existing.id },
            data,
        });
    }
    return this.prisma.hotelRateOverride.create({
        data: { businessProfileId, roomType: roomType || null, date: dateObj, ...data },
    });
};

HotelOpsService.prototype.deleteRateOverride = async function(overrideId, businessProfileId) {
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const existing = await this.prisma.hotelRateOverride.findFirst({ where: { id: overrideId, businessProfileId }, select: { id: true } });
    if (!existing) throw new Error('Rate override not found.');
    return this.prisma.hotelRateOverride.delete({ where: { id: overrideId } });
};

/** A guest at the desk without a booking: services/hotelWalkIn.js. */
HotelOpsService.prototype.createWalkIn = function(businessProfileId, body, options) {
    return require('../hotelWalkIn').createWalkIn(this.prisma, businessProfileId, body, options);
};

const MOVE_ROOM_RETRY_LIMIT = 3;
const isPgConflict = (error) => error?.code === 'P2034' || error?.code === 'P2028';

/**
 * When the room must be free: the stay's end, or, with late checkout taken
 * (services/stayRequestService), that day at the late checkout time (UTC,
 * Ghana time). A room move keeps it.
 */
function checkoutDueOf(reservation) {
    const late = reservation?.metadata && typeof reservation.metadata === 'object' ? reservation.metadata.lateCheckout : null;
    const m = late && typeof late.until === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(late.until) : null;
    if (!m || !reservation.endDatetime) return reservation.endDatetime;
    const due = new Date(reservation.endDatetime);
    due.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
    return due;
}

/**
 * From when a guest still in the house is late to leave: past the end of a day
 * stay, or past check-out time (or the late checkout they took) on the last
 * day. A hotel that gave no check-out time has until that day is over.
 */
function lastMoment(reservation, business) {
    if (reservation.dayStay) return new Date(reservation.endDatetime);
    const due = new Date(checkoutDueOf(reservation));
    if (due > startOfUtcDay(due)) return due;
    const { checkOutTime } = guestTimes(reservation, business);
    return checkOutTime ? new Date(`${due.toISOString().slice(0, 10)}T${checkOutTime}:00.000Z`) : addUtcDays(due, 1);
}

/**
 * Another room for a guest who has not arrived: only the booking changes. What
 * the rooms are doing today says nothing about the nights booked, so the new
 * room is checked for those nights and neither room is touched. The price the
 * guest agreed to stays.
 */
async function changeBookedRoom(tx, { reservation, targetRoom, businessProfileId, reason }) {
    const why = await roomAvailability.whyNotFree(tx, {
        room: targetRoom, businessProfileId, start: reservation.startDatetime, end: reservation.endDatetime,
        dayStay: reservation.dayStay, guests: reservation.partySize, except: reservation.id,
    });
    if (why) throw refusal(409, why, roomAvailability.reasonText(why, reservation));
    const moved = await tx.reservation.updateMany({
        where: { id: reservation.id, businessProfileId, serviceItemId: reservation.serviceItemId, status: reservation.status, updatedAt: reservation.updatedAt },
        data: {
            serviceItemId: targetRoom.id,
            // A booking tied to a branch follows its room there.
            ...(reservation.locationId ? { locationId: targetRoom.locationId } : {}),
            metadata: { ...(reservation.metadata || {}), movedFrom: reservation.serviceItemId, moveReason: reason },
        },
    });
    if (moved.count === 0) throw refusal(409, 'BOOKING_CHANGED', 'The booking changed just now. Look again, then retry the move.');
}

/**
 * What the guest agreed to and what the new room costs for the same nights, so
 * the desk can say so. Nothing changes the price by itself. Cedi stays only.
 */
async function moveFigures(prisma, reservation) {
    if (reservation?.currency !== 'GHS' || reservation.amountGhs == null) return null;
    const room = await prisma.hotelRoom.findFirst({ where: { id: reservation.serviceItemId, businessProfileId: reservation.businessProfileId } });
    const total = reservation.dayStay ? dayPriceOf(room)
        : nightlyGhsTotal(room && await findNightlyRates(prisma, room, startOfUtcDay(reservation.startDatetime), startOfUtcDay(reservation.endDatetime)));
    return { agreedGhs: ghs2(reservation.amountGhs), newRoomGhs: total ? total.toFixed(2) : null };
}

/**
 * POST /hotel/front-desk/:reservationId/move-room { newRoomId, reason }.
 * Newer clients also send expectedRoomId and expectedStatus from the desk.
 * A guest in the hotel moves now: the new room must be ready, and the old one
 * goes to its clean in the same step. A guest who has not arrived gets another
 * room for their dates (changeBookedRoom). { ok, reservation, price }.
 */
HotelOpsService.prototype.moveRoom = async function(reservationId, { newRoomId, reason, expectedRoomId, expectedStatus } = {}, businessProfileId) {
    // r33/Wave1.2 — room-move concurrency authority.
    //
    // The previous implementation read the reservation, its current room, and
    // the target-room availability OUTSIDE the transaction, then wrote inside
    // it. Two concurrent moves of the same reservation (A→B and A→C) could
    // both capture the same stale oldRoomId and both "succeed": the
    // reservation ended pointing at C while B stayed OCCUPIED with
    // currentReservationId pointing at a reservation that no longer owned it.
    //
    // The database is now the authority, inside one transaction at the
    // default (READ COMMITTED) isolation — deliberately NOT Serializable:
    // the r31 capacity trigger evaluates availability against COMMITTED data
    // behind a transaction-scoped business advisory lock, and a Serializable
    // snapshot would make that evaluation read stale pre-race state (SSI does
    // not reliably abort such trigger/ advisory-lock patterns). Under READ
    // COMMITTED every statement below re-reads committed truth:
    //   1. The reservation is read inside the transaction (authoritative
    //      current room + business scope).
    //   2. The reservation move is a CAS FIRST: updateMany on
    //      the same room, status and revision. If another worker already
    //      changed or checked out the stay, this returns 0 and the
    //      whole move rolls back. The r31 capacity trigger evaluates the move
    //      at this instant: the target room must still be AVAILABLE and the
    //      interval unclaimed, or the trigger refuses the move itself.
    //   3. The target room is then CLAIMED with a conditional updateMany on
    //      { id, businessProfileId, status: 'AVAILABLE' } — only one racer can
    //      turn the claim; the loser gets count 0 and rolls back completely
    //      (including its reservation CAS).
    //   4. The old-room cleanup is conditional on the room actually being
    //      held by THIS reservation ({ currentReservationId: reservationId }),
    //      so it can never release a room some other reservation has claimed.
    // Every losing or failing path rolls back to the exact prior state.
    if (!businessProfileId) throw new Error('Business profile context is required.');
    if ((expectedRoomId !== undefined && (typeof expectedRoomId !== 'string' || !expectedRoomId ||
        expectedRoomId.length > 128 || /[\s\x00-\x1f]/.test(expectedRoomId))) ||
        (expectedStatus !== undefined && !['PENDING', 'CONFIRMED', 'CHECKED_IN'].includes(expectedStatus))) {
        throw refusal(400, 'INVALID_INPUT', 'Check the original room and booking status.');
    }
    if (!newRoomId || typeof newRoomId !== 'string') throw new Error('A target room id is required.');

    // Fail-fast scope guard before opening the transaction: a reservation in
    // another business is indistinguishable from a nonexistent one and is
    // rejected here without holding a connection. The authoritative read
    // below (inside the transaction) re-verifies this against committed truth,
    // so this pre-read can never widen authority — it only short-circuits.
    const reservationExists = await this.prisma.reservation.findFirst({
        where: { id: reservationId, businessProfileId },
        select: { id: true },
    });
    if (!reservationExists) throw refusal(404, 'RESERVATION_NOT_FOUND', 'Reservation not found');

    // The origin room observed on the FIRST attempt is pinned across
    // serialization retries. A retry may only proceed while the reservation
    // still holds that same room; if a concurrent mover already relocated it,
    // the retry's CAS matches nothing and the move fails with an explicit
    // conflict instead of silently re-targeting the guest (A→C must never
    // degrade into B→C after losing a race to A→B).
    let pinnedOriginRoomId;

    for (let attempt = 0; attempt < MOVE_ROOM_RETRY_LIMIT; attempt += 1) {
        try {
            const done = await this.prisma.$transaction(async (tx) => {
                // 1. Authoritative reservation read — inside the transaction.
                const reservation = await tx.reservation.findFirst({
                    where: { id: reservationId, businessProfileId },
                });
                if (!reservation) throw new Error('Reservation not found');
                if ((expectedRoomId !== undefined && expectedRoomId !== reservation.serviceItemId) ||
                    (expectedStatus !== undefined && expectedStatus !== reservation.status)) {
                    throw refusal(409, 'BOOKING_CHANGED', 'The stay changed. Review its room and status before moving it.');
                }
                const originRoomId = pinnedOriginRoomId ?? reservation.serviceItemId;
                if (originRoomId === newRoomId) {
                    throw refusal(409, 'SAME_ROOM', 'Reservation is already assigned to this room.');
                }
                if (pinnedOriginRoomId !== undefined && reservation.serviceItemId !== pinnedOriginRoomId) {
                    // A concurrent mover relocated the reservation between
                    // attempts; this request's origin assumption is stale.
                    throw refusal(409, 'BOOKING_CHANGED', 'Reservation was moved concurrently; retry the move.');
                }
                pinnedOriginRoomId = originRoomId;

                // Friendly pre-validation of the target room inside the
                // transaction. The r31 capacity trigger on the CAS below
                // remains the authoritative availability check — this read
                // only produces an accurate error message.
                const targetRoom = await tx.hotelRoom.findFirst({
                    where: { id: newRoomId, businessProfileId },
                });
                if (!targetRoom) throw refusal(404, 'ROOM_NOT_FOUND', 'New room not found');
                if (['PENDING', 'CONFIRMED'].includes(reservation.status)) {
                    await changeBookedRoom(tx, { reservation, targetRoom, businessProfileId, reason });
                    return tx.reservation.findUnique({ where: { id: reservationId } });
                }
                if (reservation.status && reservation.status !== 'CHECKED_IN') {
                    throw refusal(409, 'STAY_OVER', 'This stay is over, so its room cannot change.');
                }
                if (targetRoom.status !== 'AVAILABLE') throw refusal(409, 'ROOM_NOT_READY', 'New room is not available: it is not ready for a guest now.');
                const forTheDay = reservation.dayStay ? null
                    : await roomAvailability.dayStayToCome(tx, { businessProfileId, roomId: newRoomId, except: reservationId, now: new Date() });
                if (forTheDay) throw refusal(409, 'BOOKED', `That room is let for the day until ${timeWords(forTheDay.endDatetime)}.`);

                // 2. CAS the reservation move FIRST: it must still own
                //    originRoomId. This statement is what the r31 capacity
                //    trigger evaluates — the target room must still be
                //    AVAILABLE and interval-unclaimed at this instant, which
                //    is exactly the availability contract the trigger owns.
                const moved = await tx.reservation.updateMany({
                    where: {
                        id: reservationId, businessProfileId, serviceItemId: originRoomId,
                        status: 'CHECKED_IN', updatedAt: reservation.updatedAt,
                    },
                    data: {
                        serviceItemId: newRoomId,
                        metadata: { ...(reservation.metadata || {}), movedFrom: originRoomId, moveReason: reason },
                    },
                });
                if (moved.count === 0) {
                    throw refusal(409, 'BOOKING_CHANGED', 'The stay changed. Check the front desk again.');
                }

                // 3. Race-safe target-room claim: this business's room, and
                //    still AVAILABLE, or the claim fails and rolls back (the
                //    reservation CAS above rolls back with it).
                const claim = await tx.hotelRoom.updateMany({
                    where: { id: newRoomId, businessProfileId, status: 'AVAILABLE' },
                    data: {
                        status: 'OCCUPIED',
                        currentReservationId: reservationId,
                        checkedInAt: reservation.checkedInAt || new Date(),
                        checkoutDueAt: checkoutDueOf(reservation),
                    },
                });
                if (claim.count === 0) throw refusal(409, 'ROOM_NOT_READY', 'New room is not available');

                // 4. The old room, only if this reservation actually holds it
                //    (authoritative currentReservationId): released, and to its
                //    clean, as at checkout. Out of service, it stays so. What
                //    the guest asked for and still waits for follows them; a
                //    repair stays with the room.
                await tx.hotelHousekeepingTask.updateMany({
                    where: { businessProfileId, reservationId, taskType: { in: ['GUEST_TOWELS', 'GUEST_AMENITY'] }, status: { in: ['PENDING', 'IN_PROGRESS'] } },
                    data: { roomId: newRoomId },
                });
                const left = originRoomId ? await tx.hotelRoom.updateMany({
                    where: { id: originRoomId, businessProfileId, currentReservationId: reservationId },
                    data: { currentReservationId: null, checkedInAt: null, checkoutDueAt: null },
                }) : { count: 0 };
                if (left.count === 1) await new HotelOpsService(tx).sendToClean({ businessProfileId, roomId: originRoomId });

                // 5. The room bill follows the guest: it is labelled with the
                //    new room, so room service goes to the right door.
                if (tx.dineInTab && typeof tx.dineInTab.updateMany === 'function') {
                    await tx.dineInTab.updateMany({
                        where: { reservationId, businessProfileId },
                        data: { guestLabel: require('../stayFolioService').roomLabel(targetRoom) },
                    });
                }

                return tx.reservation.findUnique({ where: { id: reservationId } });
            });
            return { ok: true, reservation: done, price: await moveFigures(this.prisma, done) };
        } catch (error) {
            if (require('../reservationOffers').isCapacityRefusal(error)) {
                throw refusal(409, 'BOOKED', 'That room is booked or closed on some of those nights.');
            }
            if (!isPgConflict(error) || attempt === MOVE_ROOM_RETRY_LIMIT - 1) {
                throw error;
            }
            // Serialization conflict — the database asked us to look again.
        }
    }
    throw new Error('Room move failed after retries.');
};
