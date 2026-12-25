// 📁 services/businessOS/hotelOpsService.js
// services/businessOS/hotelOpsService.js
// =============================================================================
// Hotel Operations Service — room management, housekeeping Kanban,
// and front desk (arrivals, departures, in-house guests).
// =============================================================================

const { Prisma } = require('@prisma/client');
const { EMPLOYEE_PEER_SELECT } = require('./employeeFields');
const { newBillNumber } = require('../billNumber');
const roomAvailability = require('../hotelRoomAvailability');

// The housekeeping tasks that clean a room (and the inspection of a clean):
// only these put a CLEANING room back on sale (_freeAfterTask).
// The task type is free text: any "..._CLEAN" a hotel uses (STAYOVER_CLEAN)
// is a clean too. A repair (MAINTENANCE) or something brought to the room
// (GUEST_TOWELS, GUEST_AMENITY) is not.
const ROOM_CLEAN_TASKS = Object.freeze(['CHECKOUT_CLEAN', 'DAILY_REFRESH', 'DEEP_CLEAN', 'GUEST_HOUSEKEEPING', 'INSPECTION']);
const isRoomClean = (taskType) => typeof taskType === 'string' && (ROOM_CLEAN_TASKS.includes(taskType) || /_CLEAN$/.test(taskType));

const MAX_INSPECTION_NOTE = 500; // HotelHousekeepingTask.inspectionNote
const refusal = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

class HotelOpsService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    // ═══ ROOM MANAGEMENT ═══════════════════════════════════════════════════

    // Cedis first (2026-12-08): basePriceGhs / weekendPriceGhs are the
    // hotel's nightly rates. The older USDC rate (basePrice) is optional; a
    // room with neither is stored with basePriceUsdc 0, which every reader
    // treats as "no USDC price" (unknown), never as free.
    async createRoom({ businessProfileId, locationId, roomNumber, floor, roomType, basePrice, basePriceGhs, weekendPriceGhs, capacity, amenities = [], description }) {
        const { parseGhsRate } = require('../hotelPricingService');
        const ghs = parseGhsRate(basePriceGhs, 'basePriceGhs');
        const weekendGhs = parseGhsRate(weekendPriceGhs, 'weekendPriceGhs');
        const usdc = Number.parseFloat(basePrice);
        return this.prisma.hotelRoom.create({
            data: {
                businessProfileId,
                locationId,
                roomNumber,
                floor,
                roomType,
                basePriceUsdc: Number.isFinite(usdc) && usdc > 0 ? usdc : 0,
                ...(ghs ? { basePriceGhs: ghs } : {}),
                ...(weekendGhs ? { weekendPriceGhs: weekendGhs } : {}),
                capacity,
                amenities,
                description,
                status: 'AVAILABLE',
            },
        });
    }

    async getRooms(businessProfileId, { status, roomType, floor, locationId } = {}) {
        const where = { businessProfileId };
        if (status) where.status = status;
        if (roomType) where.roomType = roomType;
        if (floor !== undefined) where.floor = floor;
        if (locationId) where.locationId = locationId;

        return this.prisma.hotelRoom.findMany({
            where,
            orderBy: [{ floor: 'asc' }, { roomNumber: 'asc' }],
        });
    }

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
                select: { id: true, status: true, currentReservationId: true },
            });
            if (!room) throw new Error('Room not found.');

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

    async getRoomRack(businessProfileId, date) {
        // Room rack = all rooms with their reservation status for a given date
        const rooms = await this.prisma.hotelRoom.findMany({
            where: { businessProfileId },
            orderBy: [{ floor: 'asc' }, { roomNumber: 'asc' }],
        });

        const targetDate = new Date(date);
        const nextDay = new Date(targetDate);
        nextDay.setDate(nextDay.getDate() + 1);

        // Stays that cover this date: they start before the next day begins
        // and end after this one begins. The window used `lte: nextDay`, so a
        // stay arriving at midnight tomorrow (stays are whole days) was
        // counted as occupying the room today.
        const reservations = await this.prisma.reservation.findMany({
            where: {
                businessProfileId,
                status: { in: ['CONFIRMED', 'CHECKED_IN', 'PENDING'] },
                startDatetime: { lt: nextDay },
                endDatetime: { gt: targetDate },
            },
            include: { customer: { select: { username: true } } },
        });

        // A room is occupied on the date when a checked-in or confirmed stay
        // covers it; a pending request is shown but does not occupy it. When
        // several stays touch the date (one leaving, one arriving), the
        // checked-in one is shown first, then a confirmed one.
        const RANK = { CHECKED_IN: 0, CONFIRMED: 1, PENDING: 2 };
        const OCCUPYING = new Set(['CHECKED_IN', 'CONFIRMED']);
        return rooms.map(room => {
            const reservation = reservations
                .filter(r => r.serviceItemId === room.id)
                .sort((a, b) => RANK[a.status] - RANK[b.status])[0];
            return {
                ...room,
                reservation: reservation || null,
                isOccupied: !!reservation && OCCUPYING.has(reservation.status),
                // Reservation has no customerName; the guest is the customer.
                guestName: reservation?.customer?.username || null,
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

        // The room's state while a clean is open: CLEANING, the state
        // completing the task returns to AVAILABLE from. Only when the room
        // is genuinely free (r34/F: no holding reservation; a blind update
        // could clobber a room a guest was checked or moved into meanwhile)
        // and not out of service: a MAINTENANCE room stays MAINTENANCE, so
        // finishing the clean does not put it back on sale.
        const markCleaning = () => this.prisma.hotelRoom.updateMany({
            where: { id: room.id, businessProfileId, currentReservationId: null, status: { not: 'MAINTENANCE' } },
            data: { status: 'CLEANING' },
        });

        // A clean already open for this room is this checkout's clean. The
        // room is moved to CLEANING for it too: it used to stay as check-out
        // left it (DIRTY), and finishing a task frees only a CLEANING room,
        // so the room stayed DIRTY for good.
        const existing = await this.prisma.hotelHousekeepingTask.findFirst({
            where: {
                roomId: reservation.serviceItemId,
                businessProfileId,
                status: { in: ['PENDING', 'IN_PROGRESS'] },
            },
        });
        if (existing) {
            await markCleaning();
            return existing;
        }

        // Generate task items based on room type
        const defaultItems = [
            { task: 'Strip & remake beds', done: false },
            { task: 'Clean bathroom & restock amenities', done: false },
            { task: 'Vacuum/sweep floor', done: false },
            { task: 'Dust surfaces & furniture', done: false },
            { task: 'Empty trash & replace liners', done: false },
            { task: 'Check mini-bar & restock', done: false },
            { task: 'Replace towels', done: false },
        ];

        const task = await this.prisma.hotelHousekeepingTask.create({
            data: {
                businessProfileId,
                roomId: reservation.serviceItemId,
                reservationId,
                taskType: 'CHECKOUT_CLEAN',
                priority: 5,
                checklistItems: defaultItems,
            },
        });

        // The task is created either way; only the room projection stays
        // truthful (see markCleaning).
        await markCleaning();

        return task;
    }

    async assignHousekeepingTask(taskId, employeeId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const employee = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
        });
        if (!employee) throw new Error('Employee not found.');
        if (employee.role !== 'HOUSEKEEPER' && employee.role !== 'MANAGER' && employee.role !== 'SUPERVISOR') {
            throw new Error('Only housekeepers, supervisors, or managers can be assigned.');
        }

        const task = await this.prisma.hotelHousekeepingTask.findFirst({
            where: { id: taskId, businessProfileId },
            select: { id: true },
        });
        if (!task) throw new Error('Task not found.');

        return this.prisma.hotelHousekeepingTask.update({
            where: { id: taskId },
            data: {
                employeeId: employeeId,
                userId: employee.userId,
                status: 'IN_PROGRESS',
                startedAt: new Date(),
            },
        });
    }

    async updateChecklist(taskId, itemIndex, done, businessProfileId, actorId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const task = await this.prisma.hotelHousekeepingTask.findFirst({
            where: { id: taskId, businessProfileId },
        });
        if (!task) throw new Error('Task not found.');

        const guarded = arguments.length >= 5;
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

        const allDone = checklist.every(item => item.done);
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
        if (completesNow) await this._freeAfterTask(task, businessProfileId, at);
        return updated;
    }

    // The one step every way of finishing a clean shares (/complete, the last
    // checklist item, a passed inspection): the room goes from CLEANING back
    // to AVAILABLE. r34/F — a CONDITIONAL transition: if the room was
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
    async _freeAfterTask(task, businessProfileId, completedAt = null) {
        if (!task || !isRoomClean(task.taskType)) return { count: 0 };
        const open = await this.prisma.hotelHousekeepingTask.findMany({
            where: { businessProfileId, roomId: task.roomId, id: { not: task.id }, status: { in: ['PENDING', 'IN_PROGRESS'] } },
            select: { id: true, taskType: true },
        });
        if (open.some((t) => isRoomClean(t.taskType))) return { count: 0 };
        return this._freeCleanedRoom(task.roomId, businessProfileId, completedAt);
    }

    async _freeCleanedRoom(roomId, businessProfileId, completedAt = null) {
        return this.prisma.hotelRoom.updateMany({
            where: { id: roomId, businessProfileId, status: 'CLEANING', currentReservationId: null },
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

        await this._freeAfterTask(task, businessProfileId, at);

        return updated;
    }

    /**
     * POST /api/business-os/hotel/housekeeping/:id/inspect { passed, notes } —
     * an inspector's answer on finished work. Only a COMPLETED task can be
     * inspected, once per clean, and failing it needs a reason for whoever
     * must do it again.
     */
    async inspectCompletedTask(taskId, { passed, notes } = {}, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (typeof passed !== 'boolean') throw refusal(400, 'INSPECTION_RESULT_REQUIRED', 'Say whether the task passed or failed.');
        if (notes != null && typeof notes !== 'string') throw refusal(400, 'INVALID_NOTE', 'The inspection note must be text.');
        const reason = (notes || '').trim();
        if (!passed && !reason) throw refusal(400, 'REASON_REQUIRED', 'Say why it failed, so it can be put right.');
        if (reason.length > MAX_INSPECTION_NOTE) throw refusal(400, 'NOTE_TOO_LONG', `Keep it under ${MAX_INSPECTION_NOTE} characters.`);

        const where = { id: String(taskId), businessProfileId };
        const task = await this.prisma.hotelHousekeepingTask.findFirst({ where });
        if (!task) throw refusal(404, 'TASK_NOT_FOUND', 'Task not found.');
        const notReady = () => refusal(409, 'NOT_READY_TO_INSPECT', 'Only a finished task that has not been inspected yet can be inspected.');
        if (task.status !== 'COMPLETED') throw notReady();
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
                orderBy: { completedAt: 'desc' },
                take: 20,
            }),
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'INSPECTED' },
                include: { room: true },
                orderBy: { inspectedAt: 'desc' },
                take: 20,
            }),
            this.prisma.hotelHousekeepingTask.findMany({
                where: { businessProfileId, status: 'FAILED' },
                include: { room: true },
                orderBy: { inspectedAt: 'desc' },
            }),
        ]);

        return { pending, inProgress, completed, inspected, failed };
    }

    // ═══ FRONT DESK ═════════════════════════════════════════════════════════

    async getFrontDeskOverview(businessProfileId, date) {
        const targetDate = new Date(date);
        const nextDay = new Date(targetDate);
        nextDay.setDate(nextDay.getDate() + 1);

        const [arrivals, departures, inHouse, available] = await Promise.all([
            // Arrivals: reservations starting today (status CONFIRMED or PENDING)
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: { in: ['CONFIRMED', 'PENDING'] },
                    startDatetime: { gte: targetDate, lt: nextDay },
                },
                include: {
                    customer: { select: { username: true, email: true } },
                },
                orderBy: { startDatetime: 'asc' },
            }),
            // Departures: reservations ending today (status CHECKED_IN)
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: 'CHECKED_IN',
                    endDatetime: { gte: targetDate, lt: nextDay },
                },
                include: {
                    customer: { select: { username: true, email: true } },
                },
                orderBy: { endDatetime: 'asc' },
            }),
            // In-house: currently checked-in guests
            this.prisma.reservation.findMany({
                where: {
                    businessProfileId,
                    status: 'CHECKED_IN',
                },
                include: {
                    customer: { select: { username: true, email: true } },
                },
                orderBy: { startDatetime: 'asc' },
            }),
            // Available rooms
            this.prisma.hotelRoom.count({
                where: { businessProfileId, status: 'AVAILABLE' },
            }),
        ]);

        // Enrich from the authoritative HotelRoom inventory, not legacy BusinessProduct rows.
        const allReservations = [...arrivals, ...departures, ...inHouse];
        const roomIds = [...new Set(allReservations.map(r => r.serviceItemId).filter(Boolean))];
        const rooms = roomIds.length > 0
            ? await this.prisma.hotelRoom.findMany({
                where: { id: { in: roomIds }, businessProfileId },
                select: { id: true, roomNumber: true, roomType: true, floor: true, status: true },
            })
            : [];
        const roomMap = Object.fromEntries(rooms.map(r => [r.id, r]));
        const enrich = (list) => list.map(r => ({
            ...r,
            room: r.serviceItemId ? (roomMap[r.serviceItemId] || null) : null,
        }));

        return {
            date: targetDate,
            arrivals: arrivals.length,
            departures: departures.length,
            inHouse: inHouse.length,
            availableRooms: available,
            arrivalList: enrich(arrivals),
            departureList: enrich(departures),
            inHouseList: enrich(inHouse),
        };
    }
}

module.exports = { HotelOpsService, ROOM_CLEAN_TASKS, isRoomClean };


// ═══ RATE OVERRIDES (injected at module level) ═════════════════════════════

// Temporarily patching the class — will be clean in next refactor

HotelOpsService.prototype.getRateCalendar = async function(businessProfileId, days = 14) {
    const today = new Date(); today.setHours(0,0,0,0);
    const end = new Date(today); end.setDate(end.getDate() + days);

    const [rooms, overrides] = await Promise.all([
        this.prisma.hotelRoom.findMany({
            where: { businessProfileId },
            select: { roomType: true, basePriceUsdc: true, weekendPriceUsdc: true, basePriceGhs: true, weekendPriceGhs: true },
            distinct: ['roomType'],
        }),
        this.prisma.hotelRateOverride.findMany({
            where: { businessProfileId, date: { gte: today, lt: end } },
        }),
    ]);

    const dates = [];
    for (let d = new Date(today); d < end; d.setDate(d.getDate() + 1)) {
        dates.push(new Date(d).toISOString().split('T')[0]);
    }

    const roomTypes = [...new Set(rooms.map(r => r.roomType).filter(Boolean))];
    const baseMap = Object.fromEntries(rooms.map(r => [r.roomType, { base: r.basePriceUsdc, weekend: r.weekendPriceUsdc, baseGhs: r.basePriceGhs, weekendGhs: r.weekendPriceGhs }]));
    const ghsText = (v) => (v == null ? null : new Prisma.Decimal(String(v)).toFixed(2));

    const calendar = dates.map(date => {
        const dow = new Date(date).getDay();
        const isWeekend = dow === 0 || dow === 6;
        const cells = {};
        roomTypes.forEach(rt => {
            const override = overrides.find(o => o.date.toISOString().split('T')[0] === date && (o.roomType === rt || o.roomType === null));
            const base = baseMap[rt];
            // The night's cedi price by the booking rule (hotelPricingService):
            // an override's own cedi price, else the weekend or base cedi
            // rate; null when there is none (never a converted USDC price).
            const priceGhs = override
                ? ghsText(override.priceGhs)
                : ghsText(isWeekend && base?.weekendGhs != null ? base.weekendGhs : base?.baseGhs);
            cells[rt] = {
                priceGhs,
                price: override ? override.priceUsdc : (isWeekend && base?.weekend ? base.weekend : base?.base),
                hasOverride: !!override,
                overrideNote: override?.note || null,
                overrideId: override?.id || null,
            };
        });
        return { date, isWeekend, cells };
    });

    return { roomTypes, calendar };
};

// A night's price: priceGhs (cedis, the hotel's own) and/or the older
// priceUsdc. At least one is needed; a cedi-only override leaves priceUsdc
// NULL (2026-12-08).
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

HotelOpsService.prototype.blockRoom = async function(roomId, { startDate, endDate, reason }, businessProfileId) {
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const room = await this.prisma.hotelRoom.findFirst({ where: { id: roomId, businessProfileId }, select: { id: true } });
    if (!room) throw new Error('Room not found.');
    return this.prisma.hotelRoomBlock.create({
        data: { roomId, startDate: new Date(startDate), endDate: new Date(endDate), reason },
    });
};

HotelOpsService.prototype.deleteRoomBlock = async function(blockId, businessProfileId) {
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const block = await this.prisma.hotelRoomBlock.findFirst({ where: { id: blockId, room: { businessProfileId } }, select: { id: true } });
    if (!block) throw new Error('Room block not found.');
    return this.prisma.hotelRoomBlock.delete({ where: { id: blockId } });
};

HotelOpsService.prototype.createWalkIn = async function(businessProfileId, { customerId, phone, roomId, nights, depositUsdc, depositGhs, notes }) {
    // A deposit the desk took in cedis (positive, at most 2 decimals); validated before anything is read.
    const depositCedis = require('../hotelPricingService').parseGhsRate(depositGhs, 'depositGhs') || null;
    if (!businessProfileId) throw new Error('Business profile context is required.');
    if (!customerId) throw new Error('A registered Azaman customer is required for a walk-in booking.');
    const [room, customer] = await Promise.all([
        this.prisma.hotelRoom.findFirst({ where: { id: roomId, businessProfileId } }),
        this.prisma.user.findUnique({ where: { id: customerId }, select: { id: true } }),
    ]);
    if (!room) throw new Error('Room not found');
    if (!customer) throw new Error('Customer not found.');
    // The guest moves in now, so the room must be ready now: not occupied,
    // not being cleaned, not out of service.
    if (room.status !== 'AVAILABLE') throw new Error('Room is not available: it is not ready for a guest now.');
    // r34/F — the availability check above is only a friendly pre-read. The
    // authoritative claim is the CONDITIONAL updateMany inside the
    // transaction below ({ status: 'AVAILABLE' }): a concurrent walk-in or
    // room move cannot double-book the room, because the loser's claim
    // matches zero rows and rolls the whole booking back.

    const startDatetime = new Date();
    const endDatetime = new Date(startDatetime);
    endDatetime.setDate(endDatetime.getDate() + (parseInt(nights) || 1));

    // The nights asked for must be free, like any booking
    // (hotelRoomAvailability): a closure or another guest's booking inside
    // them is refused with a clear reason. The capacity trigger stays the
    // authority under a race; this is the friendly answer.
    const block = await roomAvailability.findBlock(this.prisma, roomId, startDatetime, endDatetime);
    if (block) throw new Error(`Room is closed for part of those nights${block.reason ? ` (${block.reason})` : ''}.`);
    const booked = await roomAvailability.findOverlappingStay(this.prisma, { businessProfileId, roomId, start: startDatetime, end: endDatetime });
    if (booked) throw new Error('Room is booked by another guest for part of those nights.');

    // Cedis first: nights with the hotel's cedi rates make a cedi stay.
    const { findNightlyRates, nightlyGhsTotal, startOfUtcDay } = require('../hotelPricingService');
    const nightCount = Math.max(1, parseInt(nights, 10) || 1);
    const firstNight = startOfUtcDay(startDatetime);
    const lastNight = new Date(firstNight); lastNight.setUTCDate(lastNight.getUTCDate() + nightCount);
    const cediTotal = nightlyGhsTotal(await findNightlyRates(this.prisma, room, firstNight, lastNight));

    return this.prisma.$transaction(async (tx) => {
        const reservation = await tx.reservation.create({
            data: {
                reservationRef: await newBillNumber((ref) => tx.reservation.findUnique({ where: { reservationRef: ref }, select: { id: true } })),
                ...(cediTotal ? { currency: 'GHS', amountGhs: cediTotal } : {}),
                businessProfileId,
                serviceItemId: roomId,
                customerId,
                customerNotes: `Phone: ${phone || 'N/A'}. ${notes || ''}`.trim(),
                status: 'CHECKED_IN',
                // The guest is at the desk: they arrive now. A walk-in used to
                // be checked in with no arrival time recorded, so anything
                // reading when a guest arrived had to guess it from when the
                // booking was made.
                checkedInAt: startDatetime,
                startDatetime,
                endDatetime,
                depositUsdc: depositUsdc ? new Prisma.Decimal(depositUsdc) : new Prisma.Decimal(0),
                ...(depositCedis ? { depositGhs: depositCedis } : {}),
                amountUsdc: cediTotal ? new Prisma.Decimal(0) : new Prisma.Decimal(room.basePriceUsdc).mul(nightCount),
                metadata: { channel: 'FRONT_DESK', phone },
            },
        });

        // r34/F — the claim (not the pre-read) is the availability
        // authority: exactly one racer can turn AVAILABLE→OCCUPIED; the
        // loser rolls back its reservation with the claim.
        const claim = await tx.hotelRoom.updateMany({
            where: { id: roomId, businessProfileId, status: 'AVAILABLE' },
            data: {
                status: 'OCCUPIED',
                currentReservationId: reservation.id,
                checkedInAt: new Date(),
                checkoutDueAt: endDatetime,
            },
        });
        if (claim.count === 0) throw new Error('Room is not available');

        return reservation;
    });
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

HotelOpsService.prototype.moveRoom = async function(reservationId, { newRoomId, reason }, businessProfileId) {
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
    //      { id, businessProfileId, serviceItemId: oldRoomId } — if a
    //      concurrent mover already changed the room, this returns 0 and the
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
    if (!reservationExists) throw new Error('Reservation not found');

    // The origin room observed on the FIRST attempt is pinned across
    // serialization retries. A retry may only proceed while the reservation
    // still holds that same room; if a concurrent mover already relocated it,
    // the retry's CAS matches nothing and the move fails with an explicit
    // conflict instead of silently re-targeting the guest (A→C must never
    // degrade into B→C after losing a race to A→B).
    let pinnedOriginRoomId;

    for (let attempt = 0; attempt < MOVE_ROOM_RETRY_LIMIT; attempt += 1) {
        try {
            return await this.prisma.$transaction(async (tx) => {
                // 1. Authoritative reservation read — inside the transaction.
                const reservation = await tx.reservation.findFirst({
                    where: { id: reservationId, businessProfileId },
                });
                if (!reservation) throw new Error('Reservation not found');
                const originRoomId = pinnedOriginRoomId ?? reservation.serviceItemId;
                if (originRoomId === newRoomId) {
                    throw new Error('Reservation is already assigned to this room.');
                }
                if (pinnedOriginRoomId !== undefined && reservation.serviceItemId !== pinnedOriginRoomId) {
                    // A concurrent mover relocated the reservation between
                    // attempts; this request's origin assumption is stale.
                    throw new Error('Reservation was moved concurrently; retry the move.');
                }
                pinnedOriginRoomId = originRoomId;

                // Friendly pre-validation of the target room inside the
                // transaction. The r31 capacity trigger on the CAS below
                // remains the authoritative availability check — this read
                // only produces an accurate error message.
                const targetRoom = await tx.hotelRoom.findFirst({
                    where: { id: newRoomId, businessProfileId },
                    select: { status: true, roomNumber: true },
                });
                if (!targetRoom) throw new Error('New room not found');
                if (targetRoom.status !== 'AVAILABLE') throw new Error('New room is not available');

                // 2. CAS the reservation move FIRST: it must still own
                //    originRoomId. This statement is what the r31 capacity
                //    trigger evaluates — the target room must still be
                //    AVAILABLE and interval-unclaimed at this instant, which
                //    is exactly the availability contract the trigger owns.
                const moved = await tx.reservation.updateMany({
                    where: { id: reservationId, businessProfileId, serviceItemId: originRoomId },
                    data: {
                        serviceItemId: newRoomId,
                        metadata: { ...(reservation.metadata || {}), movedFrom: originRoomId, moveReason: reason },
                    },
                });
                if (moved.count === 0) {
                    throw new Error('Reservation was moved concurrently; retry the move.');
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
                if (claim.count === 0) throw new Error('New room is not available');

                // 4. Old-room cleanup — only if this reservation actually
                //    holds it (authoritative currentReservationId).
                if (originRoomId) {
                    await tx.hotelRoom.updateMany({
                        where: { id: originRoomId, businessProfileId, currentReservationId: reservationId },
                        data: { status: 'DIRTY', currentReservationId: null },
                    });
                }

                // 5. The room bill follows the guest: it is labelled with the
                //    new room, so room service goes to the right door.
                if (tx.dineInTab && typeof tx.dineInTab.updateMany === 'function') {
                    await tx.dineInTab.updateMany({
                        where: { reservationId, businessProfileId },
                        data: { guestLabel: require('../stayFolioService').roomLabel(targetRoom) },
                    });
                }

                const updatedReservation = await tx.reservation.findUnique({
                    where: { id: reservationId },
                });
                return { ok: true, reservation: updatedReservation };
            });
        } catch (error) {
            if (!isPgConflict(error) || attempt === MOVE_ROOM_RETRY_LIMIT - 1) {
                throw error;
            }
            // Serialization conflict — the database asked us to look again.
        }
    }
    throw new Error('Room move failed after retries.');
};

HotelOpsService.prototype.bulkCreateRooms = async function(businessProfileId, { startNumber, endNumber, roomType, floor, basePrice, weekendPrice, basePriceGhs, weekendPriceGhs, capacity, locationId }) {
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const { parseGhsRate } = require('../hotelPricingService');
    const ghs = parseGhsRate(basePriceGhs, 'basePriceGhs');
    const weekendGhs = parseGhsRate(weekendPriceGhs, 'weekendPriceGhs');
    const start = Number.parseInt(startNumber, 10);
    const end = Number.parseInt(endNumber, 10);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        throw new Error('A valid room number range is required.');
    }
    if (end - start + 1 > 500) {
        throw new Error('Bulk room creation is limited to 500 rooms at a time.');
    }
    if (locationId) {
        const location = await this.prisma.businessLocation.findFirst({
            where: { id: locationId, businessProfileId },
            select: { id: true },
        });
        if (!location) throw new Error('Location not found for this business.');
    }
    const rooms = [];
    for (let n = start; n <= end; n++) {
        rooms.push({
            businessProfileId,
            locationId: locationId || null,
            roomNumber: String(n),
            roomType: roomType || 'STANDARD',
            floor: floor ? parseInt(floor) : null,
            basePriceUsdc: parseFloat(basePrice) || 0,
            weekendPriceUsdc: weekendPrice ? parseFloat(weekendPrice) : null,
            basePriceGhs: ghs || null,
            weekendPriceGhs: weekendGhs || null,
            capacity: parseInt(capacity) || 2,
            status: 'AVAILABLE',
        });
    }
    return this.prisma.hotelRoom.createMany({ data: rooms, skipDuplicates: true });
};

HotelOpsService.prototype.updateRoom = async function(roomId, data, businessProfileId) {
    // r32 audit item B + r33/Wave1.1 — tenant-scoped room metadata authority.
    // Lifecycle state (status) is deliberately NOT patchable here: room state
    // transitions belong exclusively to the dedicated updateRoomStatus
    // authority.
    //
    // r33/Wave1.1: the AUTHORITY is the mutation itself. The update is
    // tenant-constrained via updateMany on { id, businessProfileId } — a
    // concurrent business-context swap between the pre-check read and the
    // write, or any caller-supplied business id, cannot make this statement
    // touch another business's room. The pre-check read remains only to
    // produce an accurate "not found" error.
    if (!businessProfileId) throw new Error('Business profile context is required.');
    if (data.status !== undefined) {
        throw new Error('Room status cannot be set through generic room updates; use the room status authority.');
    }
    const room = await this.prisma.hotelRoom.findFirst({
        where: { id: roomId, businessProfileId },
        select: { id: true },
    });
    if (!room) throw new Error('Room not found.');

    const allowed = ['roomNumber', 'roomType', 'floor', 'capacity', 'bedConfig', 'basePriceUsdc', 'weekendPriceUsdc', 'amenities', 'notes'];
    const update = {};
    allowed.forEach(k => { if (data[k] !== undefined) update[k] = data[k]; });
    if (data.basePrice) update.basePriceUsdc = parseFloat(data.basePrice);
    if (data.weekendPrice) update.weekendPriceUsdc = parseFloat(data.weekendPrice);
    // Cedi rates: undefined leaves them, null or '' clears them.
    const { parseGhsRate } = require('../hotelPricingService');
    const ghs = parseGhsRate(data.basePriceGhs, 'basePriceGhs');
    const weekendGhs = parseGhsRate(data.weekendPriceGhs, 'weekendPriceGhs');
    if (ghs !== undefined) update.basePriceGhs = ghs;
    if (weekendGhs !== undefined) update.weekendPriceGhs = weekendGhs;

    // Tenant-constrained mutation: exactly this business's room or nothing.
    const result = await this.prisma.hotelRoom.updateMany({
        where: { id: roomId, businessProfileId },
        data: update,
    });
    if (result.count === 0) throw new Error('Room not found.');

    return this.prisma.hotelRoom.findFirst({
        where: { id: roomId, businessProfileId },
    });
};

