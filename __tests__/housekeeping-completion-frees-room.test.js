// =============================================================================
// However a clean is finished, the room moves on as /complete moves it.
//
// POST /hotel/housekeeping/:id/complete puts a CLEANING room back on sale
// (AVAILABLE, unless someone was checked or moved into it meanwhile). Ticking
// the last checklist item also marks the task COMPLETED, and a passed
// inspection finishes it too, but neither moved the room: it stayed CLEANING,
// off sale, until someone found it. All three now share one completion step.
// A failed inspection reopens the clean and takes a room it had put back on
// sale (and nobody has taken since) back to CLEANING.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { HotelOpsService } = require('../services/businessOS/hotelOpsService');

const BIZ = 'biz-hotel';

function hotel({ room = {}, task = {} } = {}) {
    const rooms = [{ id: 'room-101', businessProfileId: BIZ, status: 'CLEANING', currentReservationId: null, ...room }];
    const items = [{ task: 'Beds', done: true }, { task: 'Bathroom', done: true }, { task: 'Floor', done: false }];
    const tasks = [{ id: 'task-1', businessProfileId: BIZ, roomId: 'room-101', status: 'IN_PROGRESS', checklistItems: items, ...task }];
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
        return row[k] === v;
    });
    const prisma = {
        hotelRoom: {
            findFirst: jest.fn(async ({ where } = {}) => rooms.find((r) => matches(r, where)) || null),
            updateMany: jest.fn(async ({ where, data }) => {
                const hit = rooms.filter((r) => matches(r, where));
                hit.forEach((r) => Object.assign(r, data));
                return { count: hit.length };
            }),
        },
        hotelHousekeepingTask: {
            findFirst: jest.fn(async ({ where } = {}) => { const t = tasks.find((x) => matches(x, where)); return t ? { ...t, checklistItems: [...t.checklistItems] } : null; }),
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

    test('a failed inspection reopens the clean and takes the room off sale again', async () => {
        const { svc, rooms, tasks } = hotel({ task: { status: 'COMPLETED' }, room: { status: 'AVAILABLE' } });
        await svc.inspectHousekeeping('task-1', { passed: false, inspectorId: 5, notes: 'hair in the sink' }, BIZ);
        expect(tasks[0].status).toBe('IN_PROGRESS');
        expect(rooms[0].status).toBe('CLEANING');
    });

    test('a failed inspection never takes an occupied room', async () => {
        const { svc, rooms } = hotel({ task: { status: 'COMPLETED' }, room: { status: 'OCCUPIED', currentReservationId: 'res-9' } });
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
