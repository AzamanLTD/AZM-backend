'use strict';

// A room is the unit of availability. Finishing two different cleans must
// serialize on that same row before either worker checks the other tasks.
// Match allocation and checkout by locking the room before the task.
async function withTaskRoom(prisma, taskId, businessProfileId, write) {
    async function inside(tx) {
        if (typeof tx.$queryRaw === 'function') {
            const [room] = await tx.$queryRaw`
                SELECT r.id, t."updatedAt" FROM "HotelRoom" r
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
        return write(tx);
    }
    // A caller may already be using an interactive transaction.
    return typeof prisma.$transaction === 'function' ? prisma.$transaction(inside) : inside(prisma);
}

module.exports = { withTaskRoom };
