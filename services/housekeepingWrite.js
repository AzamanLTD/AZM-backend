'use strict';

const { lockWorkAuthority } = require('./access/lockWorkAuthority');

// A room is the unit of availability. Finishing two different cleans must
// serialize on that same row before either worker checks the other tasks.
// Match allocation and checkout by locking the room before the task.
async function withTaskRoom(prisma, taskId, businessProfileId, write) {
    async function inside(tx) {
        let room;
        if (typeof tx.$queryRaw === 'function') {
            [room] = await tx.$queryRaw`
                SELECT r.id, r."locationId", t."updatedAt" FROM "HotelRoom" r
                JOIN "HotelHousekeepingTask" t ON t."roomId" = r.id AND t."businessProfileId" = r."businessProfileId"
                WHERE r."businessProfileId" = ${businessProfileId} AND t.id = ${String(taskId)}
                FOR UPDATE OF r`;
            if (!room) throw Object.assign(new Error('Task not found.'), { statusCode: 404, code: 'TASK_NOT_FOUND' });
            // Re-read after a wait. A late completion cannot finish a newly
            // reopened clean or release a room on a reassigned task.
            const [task] = await tx.$queryRaw`
                SELECT "updatedAt" FROM "HotelHousekeepingTask"
                WHERE "businessProfileId" = ${businessProfileId} AND id = ${String(taskId)} AND "roomId" = ${room.id}
                FOR UPDATE`;
            if (!task || +task.updatedAt !== +room.updatedAt) {
                throw Object.assign(new Error('The task changed. Refresh your rooms.'), {
                    statusCode: 409, code: 'HOUSEKEEPING_CHANGED',
                });
            }
        }
        return write(tx, room);
    }
    // A caller may already be using an interactive transaction.
    return typeof prisma.$transaction === 'function' ? prisma.$transaction(inside) : inside(prisma);
}

// The lock can wait behind checkout, a transfer, or a shift change. Check
// the current room and staff grant before writing any part of a clean.
async function lockRoomAuthority(tx, room, { businessProfileId, userId, authority }, {
    right = 'hotel.housekeeping.manage', method = 'POST',
} = {}) {
    const locationId = room?.locationId ?? null;
    const changed = () => Object.assign(new Error('The room changed. Refresh your rooms.'), {
        statusCode: 409, code: 'HOUSEKEEPING_CHANGED',
    });
    if (!room || (authority?.locationId !== undefined && authority.locationId !== locationId)) throw changed();
    if (locationId) {
        const [outlet] = await tx.$queryRaw`
            SELECT id FROM "BusinessLocation" WHERE id = ${locationId}
            AND "businessProfileId" = ${businessProfileId} AND "isActive" = true FOR SHARE`;
        if (!outlet) throw changed();
    }
    await lockWorkAuthority(tx, {
        actor: { ...authority?.actor, id: userId }, context: authority?.context,
        businessProfileId, locationId, right, method,
    });
}

module.exports = { withTaskRoom, lockRoomAuthority };
