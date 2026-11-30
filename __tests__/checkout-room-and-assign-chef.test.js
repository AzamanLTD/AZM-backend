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
// D2. Assigning a chef set the ticket to PREPARING whatever its status. Now
//     only a NEW ticket moves to PREPARING; READY, SERVED and CANCELLED stay.
// reservation-checkout-room.pg.test.js runs D1 on PostgreSQL.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { checkOutReservation } = require('../services/reservationLifecycleService');
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');

function hotel({ serviceItemId = 'room-1', roomOfBusiness = true } = {}) {
    const room = { id: 'room-1', businessProfileId: 'bp-1', status: 'OCCUPIED', currentReservationId: 'res-1', checkedInAt: new Date(), checkoutDueAt: new Date() };
    const reservation = { id: 'res-1', businessProfileId: 'bp-1', serviceItemId, status: 'CHECKED_IN', escrow: null, businessProfile: { id: 'bp-1', userId: 9 } };
    const tasks = [];
    const prisma = schemaCheckedPrisma({
        reservation: {
            findUnique: async () => ({ ...reservation }),
            findFirst: async () => ({ ...reservation }),
            updateMany: async ({ where }) => { if (where.status.in.includes(reservation.status)) { reservation.status = 'CHECKED_OUT'; return { count: 1 }; } return { count: 0 }; },
        },
        hotelRoom: {
            findFirst: async ({ where }) => (roomOfBusiness && where.id === room.id && where.businessProfileId === 'bp-1' ? { id: room.id } : null),
            updateMany: async ({ where, data }) => {
                if (where.id !== room.id) return { count: 0 };
                const held = where.currentReservationId !== undefined
                    ? room.currentReservationId === where.currentReservationId
                    : (where.OR || []).some((c) => (c.currentReservationId === room.currentReservationId) && (!c.status || room.status !== c.status.not));
                if (!held) return { count: 0 };
                Object.assign(room, data);
                return { count: 1 };
            },
        },
        hotelHousekeepingTask: {
            findFirst: async () => null,
            create: async ({ data }) => { const t = { id: `t${tasks.length + 1}`, status: 'PENDING', ...data }; tasks.push(t); return t; },
        },
    });
    return { prisma, room, tasks };
}

describe('D1. hotel check-out', () => {
    test('frees the room and creates the checkout clean in the same transaction', async () => {
        const { prisma, room, tasks } = hotel();
        const out = await checkOutReservation(prisma, { reservationId: 'res-1', businessUserId: 9 });
        expect(out.status).toBe('CHECKED_OUT');
        expect(room.currentReservationId).toBeNull();
        expect(room.checkedInAt).toBeNull();
        expect(room.status).toBe('CLEANING');
        expect(tasks).toEqual([expect.objectContaining({ roomId: 'room-1', reservationId: 'res-1', taskType: 'CHECKOUT_CLEAN', businessProfileId: 'bp-1' })]);
        // The release wrote "needs cleaning" first.
        const release = prisma.calls.find((c) => c.model === 'hotelRoom' && c.method === 'updateMany');
        expect(release.args.data).toEqual({ status: 'DIRTY', currentReservationId: null, checkedInAt: null, checkoutDueAt: null });
    });

    test('a reservation that is not a stay in one of the business\'s rooms checks out as before', async () => {
        for (const opts of [{ serviceItemId: null }, { roomOfBusiness: false }]) {
            const { prisma, room, tasks } = hotel(opts);
            const out = await checkOutReservation(prisma, { reservationId: 'res-1', businessUserId: 9 });
            expect(out.status).toBe('CHECKED_OUT');
            expect(room.status).toBe('OCCUPIED');
            expect(tasks).toEqual([]);
            expect(prisma.calls.some((c) => c.model === 'hotelRoom' && c.method === 'updateMany')).toBe(false);
        }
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
