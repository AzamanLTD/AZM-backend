// services/hotelStaffService.js
// =============================================================================
// A hotel's staff on their phones (the app's work space for staff).
//
//   My rooms — a housekeeper's own tasks today: the ones given to them, the
//     ones they took, and the ones nobody has yet that they can take. Taking
//     one starts it, as the board's "assign" does. Finishing one adds the
//     housekeeper's note to the task (a guest's request keeps its words) and
//     an "after" photo, and frees a cleaned room as the board does.
//     A clean that failed its inspection comes back to whoever has it, first
//     in their list, with the inspector's reason; nobody else is shown it here.
//   A problem with a room — anyone holding hotel.housekeeping.manage or
//     hotel.front_desk.manage reports it with their words and, if they took
//     one, a photo. It becomes a repair task for the room (MAINTENANCE,
//     priority 2), with the photo as its "before" picture, on the same board
//     as everything else, and tied to the stay of a guest who is in the room.
//
// Front desk work on the phone (arrivals, departures, check-in by scan or by
// hand, checkout, room moves) uses the routes the portal already uses; their
// rights and refusals are the same in both places.
// =============================================================================
'use strict';

const { withTaskRoom, lockRoomAuthority } = require('./housekeepingWrite');

const fail = (httpStatus, code, message) => Object.assign(new Error(message), { httpStatus, statusCode: httpStatus, code });

const OPEN = Object.freeze(['PENDING', 'IN_PROGRESS']);
const MAX_NOTE = 300;
const ROOM_SELECT = Object.freeze({ id: true, roomNumber: true, floor: true, status: true, roomType: true, currentReservationId: true });

/**
 * Who is working: a member of this hotel's team ({ id: their employee id }),
 * or the hotel's owner, who has no employee row ({ id: null }; the owner's
 * tasks are the ones they took, held by their user id). `asOwner`: an
 * administrator working in one of Azaman's testing hotels. Anyone else: a 403.
 */
async function myEmployee(prisma, { userId, businessProfileId, asOwner = false }) {
    const employee = await prisma.businessEmployee.findFirst({
        where: { userId, businessProfileId, status: 'ACTIVE' },
        select: { id: true, role: true, userId: true },
    });
    if (employee) return employee;
    const owned = asOwner || await prisma.businessProfile.findFirst({ where: { id: businessProfileId, userId }, select: { id: true } });
    if (owned) return { id: null, role: 'OWNER', userId };
    throw fail(403, 'NOT_ON_THE_TEAM', 'Only a member of this hotel\'s team has rooms to look after.');
}

/** The tasks that are mine: given to my employee row, or (the owner) taken by me. */
const mineWhere = (me) => (me.id ? { employeeId: me.id } : { employeeId: null, userId: me.userId });
const isMine = (t, me) => (me.id ? t.employeeId === me.id : t.employeeId == null && t.userId === me.userId);

const startOfToday = (now) => {
    const d = new Date(now);
    d.setUTCHours(0, 0, 0, 0);
    return d;
};

/**
 * What a failed inspection says to the person whose task it is. The result
 * and note stay on the row after the task is done again (and a later pass may
 * leave the old note), so they only speak while the task is open again or
 * FAILED. Inspection notes are about someone's work: only they are shown them.
 */
function inspectionView(t, me) {
    const failed = Boolean(me) && isMine(t, me) && t.inspectionPassed === false;
    const needsRework = failed && OPEN.includes(t.status);
    const note = needsRework || (failed && t.status === 'FAILED') ? String(t.inspectionNote || '').trim() : '';
    return { needsRework, inspectionReason: note || null };
}

/** Sent back first, then most urgent, then oldest. */
const byRework = (a, b) => Number(b.needsRework) - Number(a.needsRework)
    || a.priority - b.priority
    || new Date(a.createdAt) - new Date(b.createdAt);

const checklistItem = item => typeof item?.task === 'string' && item.task.trim().length > 0 &&
    typeof item.done === 'boolean';

function checklistVersion(task) {
    if (task.status !== 'IN_PROGRESS' || !task.roomId || !(task.updatedAt instanceof Date) ||
        !Number.isFinite(+task.updatedAt) || !Array.isArray(task.checklistItems) ||
        !task.checklistItems.length || !task.checklistItems.every(checklistItem)) return null;
    return task.updatedAt.toISOString();
}

const staleChecklist = () => fail(409, 'HOUSEKEEPING_CHANGED', 'The task changed. Refresh your rooms and review it again.');

// The phone reviews one snapshot. Only the server supplies labels and metadata
// for storage. Checking an item locally must never release the room.
function confirmChecklist(task, review) {
    if (!review || typeof review.version !== 'string' || !review.version ||
        typeof review.roomId !== 'string' || !review.roomId || !Array.isArray(review.items) ||
        !review.items.length || !review.items.every(item => checklistItem(item) && item.done)) {
        throw fail(400, 'INVALID_CHECKLIST_REVIEW', 'Check every item before finishing.');
    }
    if (review.version !== checklistVersion(task) || review.roomId !== task.roomId ||
        review.items.length !== task.checklistItems.length ||
        task.checklistItems.some((item, i) => item.task.trim() !== review.items[i]?.task?.trim())) {
        throw staleChecklist();
    }
    return task.checklistItems.map(item => ({ ...item, done: true }));
}

function taskView(t, me) {
    const mine = Boolean(me) && isMine(t, me);
    const version = mine && t.room?.id === t.roomId && checklistVersion(t);
    return {
        id: t.id,
        taskType: t.taskType,
        status: t.status,
        priority: t.priority,
        description: t.description || null,
        checklistItems: Array.isArray(t.checklistItems) ? t.checklistItems : [],
        ...(version ? { checklistVersion: version } : {}),
        beforePhotoUrl: t.beforePhotoUrl || null,
        afterPhotoUrl: t.afterPhotoUrl || null,
        createdAt: t.createdAt,
        startedAt: t.startedAt || null,
        completedAt: t.completedAt || null,
        mine,
        ...inspectionView(t, me),
        forGuest: Boolean(t.reservationId),
        room: t.room ? { id: t.room.id, roomNumber: t.room.roomNumber, floor: t.room.floor, status: t.room.status, roomType: t.room.roomType } : null,
    };
}

const claimable = [{ status: 'PENDING' }, { status: 'IN_PROGRESS', inspectionPassed: false }];

/**
 * GET /api/business-os/hotel/housekeeping/mine — { mine, open, doneToday }:
 * mine (given to me, not finished), open (nobody's yet, to take), and what I
 * finished today. Most urgent first; in mine, cleans sent back by an
 * inspector come before the rest (needsRework, inspectionReason).
 */
async function myRooms(prisma, { userId, businessProfileId, asOwner, locationIds = null, now = new Date() }) {
    const me = await myEmployee(prisma, { userId, businessProfileId, asOwner });
    const include = { room: { select: ROOM_SELECT } };
    // Apply the room scope before sorting and limiting each section. A
    // worker can still own a task that has since moved out of their remit.
    const active = { location: { businessProfileId, isActive: true } };
    const branch = locationIds === null ? { OR: [{ locationId: null }, active] }
        : { locationId: { in: locationIds }, ...active };
    const scope = { businessProfileId, room: { businessProfileId, ...branch } };
    const order = [{ priority: 'asc' }, { createdAt: 'asc' }];
    const [mine, open, done] = await Promise.all([
        // false sorts before null in PostgreSQL: sent back cleans are never cut by the limit.
        prisma.hotelHousekeepingTask.findMany({ where: { ...scope, ...mineWhere(me), status: { in: OPEN } }, include, orderBy: [{ inspectionPassed: 'asc' }, ...order], take: 50 }),
        prisma.hotelHousekeepingTask.findMany({ where: { ...scope, employeeId: null, userId: null, OR: claimable }, include, orderBy: [{ inspectionPassed: 'asc' }, ...order], take: 50 }),
        prisma.hotelHousekeepingTask.findMany({
            where: { ...scope, ...mineWhere(me), status: { in: ['COMPLETED', 'INSPECTED', 'FAILED'] }, completedAt: { gte: startOfToday(now) } },
            include, orderBy: { completedAt: 'desc' }, take: 50,
        }),
    ]);
    return {
        mine: mine.map((t) => taskView(t, me)).sort(byRework),
        open: open.map((t) => taskView(t, me)),
        doneToday: done.map((t) => taskView(t, me)),
    };
}

/**
 * POST /api/business-os/hotel/housekeeping/:id/take — a housekeeper takes a
 * task nobody has, and starts it. Two taking it at once: one wins, the other
 * is told it is taken.
 */
async function takeTask(prisma, { taskId, userId, businessProfileId, asOwner, authority, now = new Date() }) {
    return withTaskRoom(prisma, taskId, businessProfileId, async (tx, room) => {
        const where = { id: String(taskId), businessProfileId };
        await lockRoomAuthority(tx, room, { businessProfileId, userId, authority });
        const me = await myEmployee(tx, { userId, businessProfileId, asOwner });
        const taken = await tx.hotelHousekeepingTask.updateMany({
            where: { ...where, OR: [{ employeeId: null, userId: null, OR: claimable }, { status: 'PENDING', ...mineWhere(me) }] },
            data: { employeeId: me.id, userId: me.userId, status: 'IN_PROGRESS', assignedAt: now, startedAt: now },
        });
        if (taken.count !== 1) throw fail(409, 'TASK_TAKEN', 'Someone else has this one, or it is done already.');
        const saved = await tx.hotelHousekeepingTask.findFirst({ where, include: { room: { select: ROOM_SELECT } } });
        return taskView(saved, me);
    });
}

/**
 * POST /api/business-os/hotel/housekeeping/:id/done { note, photoUrl, checklistReview } — I
 * finished my task. Only a task of mine that is under way; the note is added
 * to what the task already says, never in its place.
 */
async function finishTask(prisma, input) {
    return writeCompletion(prisma, input, false);
}

/**
 * POST /api/business-os/hotel/housekeeping/:id/complete { notes, photoProofUrl }
 * — the portal's "Mark done": the same checks as /done, answering with the
 * task's row as it always has.
 *
 * The portal also calls it, with nothing to add, on a task that is COMPLETED
 * already: after the last checklist item, and to make ready a room still shown
 * as being cleaned. That writes nothing to the task; it only repeats the room
 * step, so anyone on the team with the housekeeping right may do it.
 */
async function completeTask(prisma, input) {
    return writeCompletion(prisma, { ...input, note: input.notes, photoUrl: input.photoProofUrl }, true);
}

async function writeCompletion(prisma, input, portal) {
    const { taskId, businessProfileId, note, photoUrl, app } = input;
    const { result, finished } = await withTaskRoom(prisma, taskId, businessProfileId, async (tx, room) => {
        await lockRoomAuthority(tx, room, input);
        const me = await myEmployee(tx, input);
        const where = { id: String(taskId), businessProfileId };
        if (portal) {
            const task = await tx.hotelHousekeepingTask.findFirst({ where });
            if (task?.status === 'COMPLETED' && input.checklistReview === undefined &&
                !String(note ?? '').trim() && (photoUrl == null || photoUrl === '')) {
                const { HotelOpsService } = require('./businessOS/hotelOpsService');
                await new HotelOpsService(tx)._freeAfterTask(task, businessProfileId, task.completedAt);
                return { result: task };
            }
        }
        const task = await finishMine(tx, me, input);
        const fresh = await tx.hotelHousekeepingTask.findFirst({
            where, ...(portal ? {} : { include: { room: { select: ROOM_SELECT } } }),
        });
        return { result: portal ? fresh : taskView(fresh, me), finished: task };
    });
    // Notify only after commit and never for a repeat or a reinspection.
    if (app && finished && finished.inspectionPassed == null) {
        const asked = require('./stayRequestService').guestAskedFor(finished);
        if (asked) await require('./reservationNotices').guestRequestDone(app, finished.reservationId, { label: asked });
    }
    return result;
}

/** The task as it stood before completion, for a possible guest notice. */
async function finishMine(prisma, me, { taskId, businessProfileId, note, photoUrl, checklistReview, now = new Date() }) {
    const words = note == null ? '' : String(note).replace(/\s+/g, ' ').trim();
    if (words.length > MAX_NOTE) throw fail(400, 'NOTE_TOO_LONG', `Keep it under ${MAX_NOTE} characters.`);
    const photo = readPhoto(photoUrl);
    const task = await prisma.hotelHousekeepingTask.findFirst({ where: { id: String(taskId), businessProfileId } });
    if (!task) throw fail(404, 'TASK_NOT_FOUND', 'Task not found.');
    if (!isMine(task, me) || task.status !== 'IN_PROGRESS') {
        throw fail(409, 'NOT_YOUR_TASK', 'Only a task you have started can be finished here.');
    }
    const reviewed = checklistReview === undefined ? null : confirmChecklist(task, checklistReview);
    const description = words ? [task.description, words].filter(Boolean).join(' · ').slice(0, 500) : task.description;
    const done = await prisma.hotelHousekeepingTask.updateMany({
        where: { id: task.id, businessProfileId, ...mineWhere(me), status: 'IN_PROGRESS',
            ...(reviewed && { roomId: task.roomId, updatedAt: task.updatedAt, checklistItems: { equals: task.checklistItems } }) },
        data: { status: 'COMPLETED', completedAt: now, description, ...(photo ? { afterPhotoUrl: photo } : {}),
            ...(reviewed && { checklistItems: reviewed }) },
    });
    if (reviewed && done.count !== 1) throw staleChecklist();
    if (done.count === 0) throw fail(409, 'NOT_YOUR_TASK', 'Only a task you have started can be finished here.');
    const { HotelOpsService } = require('./businessOS/hotelOpsService');
    // Only a clean, and only the room's last open one, puts it back on sale.
    await new HotelOpsService(prisma)._freeAfterTask(task, businessProfileId, now, { justDone: true });
    return task;
}

/**
 * Our own uploads only: Azaman's Cloudinary account over https
 * (res.cloudinary.com/<our cloud>/...), or this server's own /uploads/ (the
 * base URL services/cloudinaryService writes when Cloudinary is not set up).
 */
function isOwnUpload(u) {
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    if (cloud && u.protocol === 'https:' && u.hostname === 'res.cloudinary.com' && u.pathname.startsWith(`/${cloud}/`)) return true;
    const base = process.env.SERVER_BASE_URL || process.env.RENDER_EXTERNAL_URL || null;
    if (!base) return false;
    let own;
    try {
        own = new URL(base);
    } catch (_) {
        return false;
    }
    return u.origin === own.origin && u.pathname.startsWith('/uploads/');
}

/** A photo from the app's upload (our own upload host only), or nothing. */
function readPhoto(photoUrl) {
    if (photoUrl == null || photoUrl === '') return null;
    if (typeof photoUrl !== 'string' || photoUrl.length > 1000) throw fail(400, 'INVALID_PHOTO', 'The photo address is not valid.');
    let u;
    try {
        u = new URL(photoUrl);
    } catch (_) {
        throw fail(400, 'INVALID_PHOTO', 'The photo address is not valid.');
    }
    if (!isOwnUpload(u)) throw fail(400, 'INVALID_PHOTO', 'The photo must be uploaded in the app first.');
    return u.toString();
}

/**
 * POST /api/business-os/hotel/rooms/:id/problem { note, photoUrl } — a repair
 * task for the room, with the photo as its "before" picture.
 */
async function reportProblem(prisma, { roomId, userId, username = null, businessProfileId, note, photoUrl, authority, viaFrontDesk, io = null }) {
    const words = note == null ? '' : String(note).replace(/\s+/g, ' ').trim();
    if (!words) throw fail(400, 'NOTE_REQUIRED', 'Say what is wrong.');
    if (words.length > MAX_NOTE) throw fail(400, 'NOTE_TOO_LONG', `Keep it under ${MAX_NOTE} characters.`);
    const photo = readPhoto(photoUrl);
    const by = username ? ` · reported by ${username}` : '';
    const task = await prisma.$transaction(async tx => {
        const [room] = await tx.$queryRaw`
            SELECT id, "locationId", "currentReservationId" FROM "HotelRoom"
            WHERE "businessProfileId" = ${businessProfileId} AND id = ${String(roomId)} FOR UPDATE`;
        if (!room) throw fail(404, 'ROOM_NOT_FOUND', 'Room not found.');
        await lockRoomAuthority(tx, room, { businessProfileId, userId, authority }, {
            right: viaFrontDesk ? 'hotel.front_desk.manage' : 'hotel.housekeeping.manage',
        });
        return tx.hotelHousekeepingTask.create({
            data: {
                businessProfileId,
                roomId: room.id,
                taskType: 'MAINTENANCE',
                priority: 2,
                description: `${words}${by}`.slice(0, 500),
                beforePhotoUrl: photo,
                reservationId: room.currentReservationId || null,
            },
            include: { room: { select: ROOM_SELECT } },
        });
    });
    try {
        // The business channel may include staff from other branches.
        if (io) io.to(`business:${businessProfileId}`).emit('hotel:room_problem', { refresh: true });
    } catch (_) { /* the board's refresh catches up */ }
    return taskView(task, null);
}

module.exports = { checklistVersion, myRooms, takeTask, finishTask, completeTask, reportProblem, readPhoto };
