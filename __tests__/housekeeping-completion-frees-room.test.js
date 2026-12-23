// =============================================================================
// However a clean is finished, the room moves on as /complete moves it.
//
// POST /hotel/housekeeping/:id/complete puts a CLEANING room back on sale
// (AVAILABLE, unless someone was checked or moved into it meanwhile). Ticking
// the last checklist item also marks the task COMPLETED, and a passed
// inspection finishes it too, but neither moved the room: it stayed CLEANING,
// off sale, until someone found it. All three now share one completion step.
// A failed inspection reopens the clean, and takes the room back to CLEANING
// only when this task's clean is what put it on sale: not a room that was
// already on sale before the task, and not on a stale task whose room a later
// clean or stay has moved on since. (It took any free AVAILABLE room off
// sale.) The completion writes its time as the room's updatedAt; the stand-in
// below sets updatedAt on every other room write, as Prisma does.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { HotelOpsService } = require('../services/businessOS/hotelOpsService');

const BIZ = 'biz-hotel';

function hotel({ room = {}, task = {}, more = [] } = {}) {
    const rooms = [{ id: 'room-101', businessProfileId: BIZ, status: 'CLEANING', currentReservationId: null, updatedAt: new Date('2026-01-01'), ...room }];
    const items = [{ task: 'Beds', done: true }, { task: 'Bathroom', done: true }, { task: 'Floor', done: false }];
    const tasks = [{ id: 'task-1', businessProfileId: BIZ, roomId: 'room-101', taskType: 'CHECKOUT_CLEAN', status: 'IN_PROGRESS', checklistItems: items, completedAt: null, ...task }]
        .concat(more.map((t) => ({ businessProfileId: BIZ, roomId: 'room-101', taskType: 'CHECKOUT_CLEAN', status: 'IN_PROGRESS', checklistItems: items, completedAt: null, ...t })));
    const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && !(v instanceof Date) && 'not' in v) return row[k] !== v.not;
        if (v && typeof v === 'object' && !(v instanceof Date) && 'in' in v) return v.in.includes(row[k]);
        return same(row[k], v);
    });
    const prisma = {
        hotelRoom: {
            findFirst: jest.fn(async ({ where } = {}) => rooms.find((r) => matches(r, where)) || null),
            // As Prisma: updatedAt is the time of the write unless given.
            updateMany: jest.fn(async ({ where, data }) => {
                const hit = rooms.filter((r) => matches(r, where));
                hit.forEach((r) => Object.assign(r, { updatedAt: new Date() }, data));
                return { count: hit.length };
            }),
        },
        hotelHousekeepingTask: {
            findFirst: jest.fn(async ({ where } = {}) => { const t = tasks.find((x) => matches(x, where)); return t ? { ...t, checklistItems: [...t.checklistItems] } : null; }),
            findMany: jest.fn(async ({ where } = {}) => tasks.filter((x) => matches(x, where)).map((t) => ({ ...t }))),
            update: jest.fn(async ({ where, data }) => { const t = tasks.find((x) => x.id === where.id); Object.assign(t, data); return { ...t }; }),
        },
    };
    return { svc: new HotelOpsService(prisma), rooms, tasks };
}

describe('ticking the last checklist item', () => {
    test('completes the task and puts the room back on sale', async () => {
        const { svc, rooms, tasks } = hotel();
        await svc.updateChecklist('task-1', 2, true, BIZ);
        expect(tasks[0].status).toBe('COMPLETED');
        expect(rooms[0].status).toBe('AVAILABLE');
    });

    test('leaves a room someone was checked into meanwhile as it is', async () => {
        const { svc, rooms } = hotel({ room: { status: 'OCCUPIED', currentReservationId: 'res-9' } });
        await svc.updateChecklist('task-1', 2, true, BIZ);
        expect(rooms[0]).toEqual(expect.objectContaining({ status: 'OCCUPIED', currentReservationId: 'res-9' }));
    });

    test('a room under maintenance stays under maintenance', async () => {
        const { svc, rooms } = hotel({ room: { status: 'MAINTENANCE' } });
        await svc.updateChecklist('task-1', 2, true, BIZ);
        expect(rooms[0].status).toBe('MAINTENANCE');
    });

    test('ticking an item that does not finish the list changes nothing for the room', async () => {
        const { svc, rooms, tasks } = hotel();
        await svc.updateChecklist('task-1', 0, false, BIZ);
        expect(tasks[0].status).toBe('IN_PROGRESS');
        expect(rooms[0].status).toBe('CLEANING');
    });
});

describe('inspection', () => {
    test('a passed inspection finishes the clean and frees the room', async () => {
        const { svc, rooms, tasks } = hotel();
        await svc.inspectHousekeeping('task-1', { passed: true, inspectorId: 5, notes: 'ok' }, BIZ);
        expect(tasks[0].status).toBe('INSPECTED');
        expect(rooms[0].status).toBe('AVAILABLE');
    });

    test("a failed inspection reopens the clean and takes off sale the room this task's clean put on sale", async () => {
        const { svc, rooms, tasks } = hotel();
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(rooms[0].status).toBe('AVAILABLE');
        await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5, notes: 'hair in the sink' }, BIZ);
        expect(tasks[0].status).toBe('IN_PROGRESS');
        expect(rooms[0].status).toBe('CLEANING');
    });

    test('so does one finished by ticking the last checklist item', async () => {
        const { svc, rooms } = hotel();
        await svc.updateChecklist('task-1', 2, true, BIZ);
        await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5 }, BIZ);
        expect(rooms[0].status).toBe('CLEANING');
    });

    test('a room that was already on sale before the task stays on sale', async () => {
        // A refresh of a room nobody had taken off sale: finishing it does not
        // move the room, so failing it must not take the room off sale.
        const { svc, rooms, tasks } = hotel({ room: { status: 'AVAILABLE' } });
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5 }, BIZ);
        expect(tasks[0].status).toBe('IN_PROGRESS');
        expect(rooms[0].status).toBe('AVAILABLE');
    });

    test('a task marked COMPLETED without its clean putting the room on sale leaves the room', async () => {
        const { svc, rooms } = hotel({ task: { status: 'COMPLETED', completedAt: new Date('2026-06-01') }, room: { status: 'AVAILABLE' } });
        await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5 }, BIZ);
        expect(rooms[0].status).toBe('AVAILABLE');
    });

    test('a stale task: the room a later clean put on sale stays on sale', async () => {
        jest.useFakeTimers({ now: new Date('2026-11-30T08:00:00Z') });
        try {
            // task-2 is the later clean: it does not exist yet (CANCELLED stands
            // in for "not there") when task-1 finishes.
            const { svc, rooms, tasks } = hotel({ more: [{ id: 'task-2', status: 'CANCELLED' }] });
            await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
            // The room is taken again and cleaned again (task-2) later on.
            jest.setSystemTime(new Date('2026-11-30T12:00:00Z'));
            await svc.prisma.hotelRoom.updateMany({ where: { id: 'room-101' }, data: { status: 'CLEANING' } });
            tasks[1].status = 'IN_PROGRESS';
            jest.setSystemTime(new Date('2026-11-30T13:00:00Z'));
            await svc.completeHousekeeping('task-2', { photoProofUrl: null, notes: null }, BIZ);
            expect(rooms[0].status).toBe('AVAILABLE');

            await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5 }, BIZ);
            expect(rooms[0].status).toBe('AVAILABLE');
            await svc.inspectHousekeeping('task-2', { passed: false, inspectorId: 5 }, BIZ);
            expect(rooms[0].status).toBe('CLEANING');
        } finally {
            jest.useRealTimers();
        }
    });

    test('a room written since the clean (anything else changed it) is left on sale', async () => {
        jest.useFakeTimers({ now: new Date('2026-11-30T08:00:00Z') });
        try {
            const { svc, rooms } = hotel();
            await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
            jest.setSystemTime(new Date('2026-11-30T09:00:00Z'));
            await svc.prisma.hotelRoom.updateMany({ where: { id: 'room-101' }, data: { notes: 'new mattress' } });
            await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5 }, BIZ);
            expect(rooms[0].status).toBe('AVAILABLE');
        } finally {
            jest.useRealTimers();
        }
    });

    test('a failed inspection never takes an occupied room', async () => {
        const { svc, rooms } = hotel();
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        rooms[0].status = 'OCCUPIED';
        rooms[0].currentReservationId = 'res-9';
        await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5 }, BIZ);
        expect(rooms[0].status).toBe('OCCUPIED');
    });
});

describe('/complete', () => {
    test('still frees the room the same way', async () => {
        const { svc, rooms, tasks } = hotel();
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(tasks[0].status).toBe('COMPLETED');
        expect(rooms[0].status).toBe('AVAILABLE');
    });
});

// Only a clean puts the room back on sale, and only the room's last open one.
describe('which finished task frees the room', () => {
    test('a repair finished leaves the room CLEANING', async () => {
        const { svc, rooms, tasks } = hotel({ task: { taskType: 'MAINTENANCE' } });
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(tasks[0].status).toBe('COMPLETED');
        expect(rooms[0].status).toBe('CLEANING');
    });

    test.each(['GUEST_TOWELS', 'GUEST_AMENITY', null])('so does %s', async (taskType) => {
        const { svc, rooms } = hotel({ task: { taskType } });
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(rooms[0].status).toBe('CLEANING');
    });

    test("a hotel's own ..._CLEAN type is a clean", async () => {
        const { svc, rooms } = hotel({ task: { taskType: 'STAYOVER_CLEAN' } });
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(rooms[0].status).toBe('AVAILABLE');
    });

    test.each(['PENDING', 'IN_PROGRESS'])('with another clean %s for the room, it stays CLEANING', async (status) => {
        const { svc, rooms } = hotel({ more: [{ id: 'task-2', taskType: 'DEEP_CLEAN', status }] });
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(rooms[0].status).toBe('CLEANING');
    });

    test('an open repair does not hold the room back', async () => {
        const { svc, rooms } = hotel({ more: [{ id: 'task-2', taskType: 'MAINTENANCE', status: 'PENDING' }] });
        await svc.completeHousekeeping('task-1', { photoProofUrl: null, notes: null }, BIZ);
        expect(rooms[0].status).toBe('AVAILABLE');
    });
});
