// =============================================================================
// Behaviour that was plainly wrong.
//
// D1. Checking a hotel guest out left the room OCCUPIED with
//     currentReservationId set. Now, in the check-out transaction, the room
//     is released (needs cleaning, no reservation holds it, occupancy times
//     cleared) and the checkout clean is created by the hotel ops service's
//     generateHousekeepingTask, which moves the free room on to CLEANING, the
//     state completing the task returns to AVAILABLE from. A reservation that
//     is not a stay in one of the business's rooms checks out as before.
//     Then:
//     a. an out-of-service room (MAINTENANCE) stays MAINTENANCE, held by the
//        departing stay or not: it was made DIRTY or CLEANING, and finishing
//        the clean put it back on sale;
//     b. with a clean already open for the room, the room stayed DIRTY for
//        good (finishing a task frees only a CLEANING room); now it moves to
//        CLEANING for the open clean, which is reused;
//     c. a room another stay holds (check-in does not take the room, so a
//        walk-in can be in it) got a CHECKOUT_CLEAN task; now it gets none.
// D2. Assigning a chef set the ticket to PREPARING whatever its status. Now
//     only a NEW ticket moves to PREPARING; READY, SERVED and CANCELLED stay.
// reservation-checkout-room.pg.test.js runs D1 on PostgreSQL.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { checkOutReservation } = require('../services/reservationLifecycleService');
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');
const { HotelOpsService } = require('../services/businessOS/hotelOpsService');

// A where clause on one room, as Prisma would match it.
function matches(row, where) {
    for (const [key, cond] of Object.entries(where)) {
        if (key === 'OR') { if (!cond.some((c) => matches(row, c))) return false; continue; }
        if (cond && typeof cond === 'object' && 'not' in cond) { if (row[key] === cond.not) return false; continue; }
        if (cond && typeof cond === 'object' && 'in' in cond) { if (!cond.in.includes(row[key])) return false; continue; }
        if (row[key] !== cond) return false;
    }
    return true;
}

function hotel({ serviceItemId = 'room-1', roomOfBusiness = true, room: roomOver = {}, openTask = null } = {}) {
    const room = { id: 'room-1', businessProfileId: 'bp-1', status: 'OCCUPIED', currentReservationId: 'res-1', checkedInAt: new Date(), checkoutDueAt: new Date(), ...roomOver };
    const reservation = { id: 'res-1', businessProfileId: 'bp-1', serviceItemId, status: 'CHECKED_IN', escrow: null, businessProfile: { id: 'bp-1', userId: 9 } };
    const tasks = openTask ? [{ businessProfileId: 'bp-1', roomId: 'room-1', ...openTask }] : [];
    const prisma = schemaCheckedPrisma({
        reservation: {
            findUnique: async () => ({ ...reservation }),
            findFirst: async () => ({ ...reservation }),
            updateMany: async ({ where }) => { if (where.status.in.includes(reservation.status)) { reservation.status = 'CHECKED_OUT'; return { count: 1 }; } return { count: 0 }; },
        },
        hotelRoom: {
            findFirst: async ({ where }) => (roomOfBusiness && matches(room, where) ? { ...room } : null),
            updateMany: async ({ where, data }) => {
                if (!roomOfBusiness || !matches(room, where)) return { count: 0 };
                Object.assign(room, data);
                return { count: 1 };
            },
        },
        hotelHousekeepingTask: {
            findFirst: async ({ where }) => tasks.find((t) => matches(t, where)) || null,
            findMany: async ({ where }) => tasks.filter((t) => matches(t, where)),
            create: async ({ data }) => { const t = { id: `t${tasks.length + 1}`, status: 'PENDING', ...data }; tasks.push(t); return t; },
            update: async ({ where, data }) => { const t = tasks.find((x) => x.id === where.id); Object.assign(t, data); return { ...t }; },
            updateMany: async ({ where, data }) => { const hit = tasks.filter((t) => matches(t, where)); hit.forEach((t) => Object.assign(t, data)); return { count: hit.length }; },
        },
    });
    const finishClean = (taskId) => new HotelOpsService(prisma).completeHousekeeping(taskId, {}, 'bp-1');
    return { prisma, room, tasks, finishClean };
}

describe('D1. hotel check-out', () => {
    test('frees the room and creates the checkout clean in the same transaction', async () => {
        const { prisma, room, tasks, finishClean } = hotel();
        const out = await checkOutReservation(prisma, { reservationId: 'res-1', businessProfileId: 'bp-1' });
        expect(out.status).toBe('CHECKED_OUT');
        expect(room.currentReservationId).toBeNull();
        expect(room.checkedInAt).toBeNull();
        expect(room.status).toBe('CLEANING');
        expect(tasks).toEqual([expect.objectContaining({ roomId: 'room-1', reservationId: 'res-1', taskType: 'CHECKOUT_CLEAN', businessProfileId: 'bp-1' })]);
        // The release wrote "needs cleaning" first.
        const release = prisma.calls.find((c) => c.model === 'hotelRoom' && c.method === 'updateMany' && c.args.data.status === 'DIRTY');
        expect(release.args.data).toEqual({ status: 'DIRTY', currentReservationId: null, checkedInAt: null, checkoutDueAt: null });
        await finishClean(tasks[0].id);
        expect(room.status).toBe('AVAILABLE');
    });

    test('a reservation that is not a stay in one of the business\'s rooms checks out as before', async () => {
        for (const opts of [{ serviceItemId: null }, { roomOfBusiness: false }]) {
            const { prisma, room, tasks } = hotel(opts);
            const out = await checkOutReservation(prisma, { reservationId: 'res-1', businessProfileId: 'bp-1' });
            expect(out.status).toBe('CHECKED_OUT');
            expect(room.status).toBe('OCCUPIED');
            expect(tasks).toEqual([]);
            expect(prisma.calls.some((c) => c.model === 'hotelRoom' && c.method === 'updateMany')).toBe(false);
        }
    });

    test.each([
        ['held by the departing stay', 'res-1'],
        ['held by nobody', null],
    ])('a. an out-of-service room %s stays MAINTENANCE, also after its clean', async (_w, holder) => {
        const { prisma, room, tasks, finishClean } = hotel({ room: { status: 'MAINTENANCE', currentReservationId: holder, ...(holder ? {} : { checkedInAt: null, checkoutDueAt: null }) } });
        await checkOutReservation(prisma, { reservationId: 'res-1', businessProfileId: 'bp-1' });
        expect(room.status).toBe('MAINTENANCE');
        expect(room.currentReservationId).toBeNull();
        expect(room.checkedInAt).toBeNull();
        expect(tasks).toHaveLength(1);
        await finishClean(tasks[0].id);
        expect(room.status).toBe('MAINTENANCE');
    });

    test.each(['PENDING', 'IN_PROGRESS'])('b. with a %s clean already open, the room is CLEANING for it and finishing it frees the room', async (status) => {
        const { prisma, room, tasks, finishClean } = hotel({ openTask: { id: 'open-1', status, taskType: 'STAYOVER_CLEAN' } });
        await checkOutReservation(prisma, { reservationId: 'res-1', businessProfileId: 'bp-1' });
        expect(tasks.map((t) => t.id)).toEqual(['open-1']);
        expect(room.status).toBe('CLEANING');
        await finishClean('open-1');
        expect(room.status).toBe('AVAILABLE');
    });

    test('c. a room another stay holds is left alone and gets no checkout clean', async () => {
        const { prisma, room, tasks } = hotel({ room: { status: 'OCCUPIED', currentReservationId: 'walk-in-2' } });
        const out = await checkOutReservation(prisma, { reservationId: 'res-1', businessProfileId: 'bp-1' });
        expect(out.status).toBe('CHECKED_OUT');
        expect(room).toEqual(expect.objectContaining({ status: 'OCCUPIED', currentReservationId: 'walk-in-2' }));
        expect(tasks).toEqual([]);
    });
});

describe('D2. assigning a chef', () => {
    const svcFor = (status) => {
        const prisma = schemaCheckedPrisma({
            businessEmployee: { findFirst: async () => ({ id: 'chef-1', role: 'CHEF' }) },
            kitchenOrder: {
                findFirst: async () => ({ id: 'k1', status, startedAt: status === 'NEW' ? null : new Date('2026-11-30T09:00:00Z') }),
                update: async ({ data }) => ({ id: 'k1', status, ...data }),
            },
        });
        return { prisma, svc: new RestaurantOpsService(prisma) };
    };

    test('a NEW ticket starts cooking', async () => {
        const { svc } = svcFor('NEW');
        const out = await svc.assignChef('k1', 'chef-1', 'bp-1');
        expect(out).toEqual(expect.objectContaining({ status: 'PREPARING', employeeId: 'chef-1' }));
        expect(out.startedAt).toBeInstanceOf(Date);
    });

    test.each(['PREPARING', 'READY', 'SERVED', 'CANCELLED'])('a %s ticket keeps its status and start time', async (status) => {
        const { prisma, svc } = svcFor(status);
        const out = await svc.assignChef('k1', 'chef-1', 'bp-1');
        expect(out.status).toBe(status);
        expect(prisma.calls.find((c) => c.method === 'update').args.data).toEqual({ employeeId: 'chef-1' });
    });
});
