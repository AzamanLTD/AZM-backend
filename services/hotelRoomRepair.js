// services/hotelRoomRepair.js
// =============================================================================
// Rooms that got stuck, put right by the server itself (every five minutes;
// src/workers/index.js). Nobody has to run anything.
//
//   waits for a clean nobody was asked for   DIRTY or CLEANING, no guest, and
//       no clean open: checkout used to take an open request for towels as the
//       clean, and a room move made none. It gets its clean now, and finishing
//       that puts it back on sale.
//   held by a stay that is over, gone, or in another room   released, to its
//       clean. A room out of service is only released.
//   held by a guest who has not arrived   an old move marked the room taken,
//       so their own check-in was refused: it is ready again.
//
// Each repair is written only if the room is still as it was read, and a room
// changed in the last few minutes is left to whoever is working on it.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { HotelOpsService, isTurnover } = require('./businessOS/hotelOpsService');

const LEAVE_ALONE_MS = 3 * 60 * 1000;
const RELEASED = Object.freeze({ currentReservationId: null, checkedInAt: null, checkoutDueAt: null });
const SELECT = Object.freeze({ id: true, businessProfileId: true, status: true, currentReservationId: true });

async function sweepStuckRooms(prisma, { now = new Date() } = {}) {
    const result = { repaired: 0, errors: 0 };
    const quiet = { updatedAt: { lt: new Date(now.getTime() - LEAVE_ALONE_MS) } };
    // Checked in the write too: the room is still as it was read.
    const asRead = (room) => ({ ...room, ...quiet });
    const repair = async (room, fn) => {
        try {
            if (await prisma.$transaction(fn)) result.repaired += 1;
        } catch (err) {
            result.errors += 1;
            logger.warn({ err, roomId: room.id }, '[hotelRoomRepair] room not repaired');
        }
    };
    const clean = (tx, room) => new HotelOpsService(tx).sendToClean({ businessProfileId: room.businessProfileId, roomId: room.id });

    const held = await prisma.hotelRoom.findMany({ where: { ...quiet, currentReservationId: { not: null } }, select: SELECT });
    const stays = held.length ? await prisma.reservation.findMany({
        where: { id: { in: held.map((room) => room.currentReservationId) } }, select: { id: true, status: true, serviceItemId: true },
    }) : [];
    const stayOf = new Map(stays.map((s) => [s.id, s]));
    for (const room of held) {
        const stay = stayOf.get(room.currentReservationId);
        const theirs = stay?.serviceItemId === room.id;
        if (theirs && stay.status === 'CHECKED_IN') continue;
        const waits = theirs && ['PENDING', 'CONFIRMED'].includes(stay.status);
        const inService = room.status !== 'MAINTENANCE';
        await repair(room, async (tx) => {
            const freed = await tx.hotelRoom.updateMany({ where: asRead(room), data: { ...RELEASED, ...(waits && inService ? { status: 'AVAILABLE' } : {}) } });
            if (freed.count === 0) return false;
            if (!waits && inService) await clean(tx, room);
            return true;
        });
    }

    const waiting = await prisma.hotelRoom.findMany({
        where: { ...quiet, status: { in: ['DIRTY', 'CLEANING'] }, currentReservationId: null },
        select: { ...SELECT, housekeepingTasks: { where: { status: { in: ['PENDING', 'IN_PROGRESS'] } }, select: { taskType: true } } },
    });
    for (const { housekeepingTasks: open, ...room } of waiting) {
        if (open.some((t) => isTurnover(t.taskType))) continue;
        await repair(room, async (tx) => {
            const still = await tx.hotelRoom.updateMany({ where: asRead(room), data: { status: 'CLEANING' } });
            if (still.count === 0) return false;
            await clean(tx, room);
            return true;
        });
    }
    return result;
}

module.exports = { sweepStuckRooms };
