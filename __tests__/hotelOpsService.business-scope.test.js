const { HotelOpsService } = require('../services/businessOS/hotelOpsService');

describe('HotelOpsService business scoping', () => {
    const bpA = 'business-a';

    test('rejects room status updates outside the business', async () => {
        const prisma = {
            hotelRoom: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
        };
        const svc = new HotelOpsService(prisma);
        await expect(svc.updateRoomStatus('room-b', 'MAINTENANCE', null, bpA)).rejects.toThrow('Room not found.');
        expect(prisma.hotelRoom.update).not.toHaveBeenCalled();
    });

    test('rejects housekeeping assignment when employee belongs to another business', async () => {
        const prisma = { businessEmployee: { findFirst: jest.fn().mockResolvedValue(null) }, hotelHousekeepingTask: { findFirst: jest.fn(), update: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.assignHousekeepingTask('task-b', 'employee-b', bpA)).rejects.toThrow('Employee not found.');
        expect(prisma.hotelHousekeepingTask.findFirst).not.toHaveBeenCalled();
    });

    test('rejects housekeeping assignment when task belongs to another business', async () => {
        const prisma = {
            businessEmployee: { findFirst: jest.fn().mockResolvedValue({ id: 'employee-a', businessProfileId: bpA, role: 'HOUSEKEEPER', userId: 1 }) },
            hotelHousekeepingTask: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
        };
        const svc = new HotelOpsService(prisma);
        await expect(svc.assignHousekeepingTask('task-b', 'employee-a', bpA)).rejects.toThrow('Task not found.');
        expect(prisma.hotelHousekeepingTask.update).not.toHaveBeenCalled();
    });

    test('rejects checklist changes outside the business', async () => {
        const prisma = { hotelHousekeepingTask: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.updateChecklist('task-b', 0, true, bpA)).rejects.toThrow('Task not found.');
        expect(prisma.hotelHousekeepingTask.update).not.toHaveBeenCalled();
    });

    test('rejects room blocks for foreign rooms', async () => {
        const prisma = { hotelRoom: { findFirst: jest.fn().mockResolvedValue(null) }, hotelRoomBlock: { create: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.blockRoom('room-b', { startDate: '2026-09-04', endDate: '2026-09-05', reason: 'maintenance' }, bpA)).rejects.toThrow('Room not found.');
        expect(prisma.hotelRoomBlock.create).not.toHaveBeenCalled();
    });

    test('rejects deletion of a foreign room block', async () => {
        const prisma = { hotelRoomBlock: { findFirst: jest.fn().mockResolvedValue(null), delete: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.deleteRoomBlock('block-b', bpA)).rejects.toThrow('Room block not found.');
        expect(prisma.hotelRoomBlock.delete).not.toHaveBeenCalled();
    });

    test('a walk-in names its guest: an Azaman account, or a name', async () => {
        const prisma = { hotelRoom: { findFirst: jest.fn() }, user: { findUnique: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.createWalkIn(bpA, { roomId: 'room-a', nights: 1 })).rejects.toThrow('Say who the guest is: their Azaman account, or their name.');
        expect(prisma.hotelRoom.findFirst).not.toHaveBeenCalled();
    });

    test('resolves a walk-in customer by public Azaman ID', async () => {
        const prisma = {
            hotelRoom: { findFirst: jest.fn().mockResolvedValue({ id: 'room-a', status: 'AVAILABLE', basePriceUsdc: 100 }), update: jest.fn() },
            user: { findUnique: jest.fn().mockResolvedValue({ id: 42, azamanId: 'AZM-123456789' }) },
            // The nights asked for are free: no closure, no other booking.
            hotelRoomBlock: { findFirst: jest.fn().mockResolvedValue(null) },
            hotelRateOverride: { findMany: jest.fn().mockResolvedValue([]) },
            reservation: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn(async (callback) => callback({
                $executeRaw: jest.fn(),
                reservation: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 'reservation-a' }), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
                // r34: the occupancy claim is a conditional updateMany
                // (AVAILABLE -> OCCUPIED); the loser's claim matches 0 rows.
                hotelRoom: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            })),
        };
        const svc = new HotelOpsService(prisma);
        await expect(svc.createWalkIn('business-a', { customerId: 42, roomId: 'room-a', nights: 1 })).resolves.toEqual({ id: 'reservation-a' });
        expect(prisma.user.findUnique).toHaveBeenCalled();
    });

    test('rejects bulk room ranges larger than 500 rooms', async () => {
        const prisma = { businessLocation: { findFirst: jest.fn() }, hotelRoom: { createMany: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.bulkCreateRooms(bpA, { startNumber: 1, endNumber: 501 })).rejects.toThrow('limited to 500');
        expect(prisma.hotelRoom.createMany).not.toHaveBeenCalled();
    });

    test('rejects bulk room creation with a foreign location', async () => {
        const prisma = { businessLocation: { findFirst: jest.fn().mockResolvedValue(null) }, hotelRoom: { createMany: jest.fn() } };
        const svc = new HotelOpsService(prisma);
        await expect(svc.bulkCreateRooms(bpA, { startNumber: 1, endNumber: 2, locationId: 'location-b' })).rejects.toThrow('Location not found for this business.');
        expect(prisma.hotelRoom.createMany).not.toHaveBeenCalled();
    });

    test('rolls back a walk-in reservation when room occupancy update fails', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            reservation: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 'reservation-a' }), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            // r34: the conditional claim fails -> the whole booking rolls back.
            hotelRoom: { updateMany: jest.fn().mockRejectedValue(new Error('room update failed')) },
        };
        const prisma = {
            hotelRoom: { findFirst: jest.fn().mockResolvedValue({ id: 'room-a', status: 'AVAILABLE', basePriceUsdc: 100 }) },
            user: { findUnique: jest.fn().mockResolvedValue({ id: 42 }) },
            // The nights asked for are free: no closure, no other booking.
            hotelRoomBlock: { findFirst: jest.fn().mockResolvedValue(null) },
            hotelRateOverride: { findMany: jest.fn().mockResolvedValue([]) },
            reservation: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn(async callback => callback(tx)),
        };
        const svc = new HotelOpsService(prisma);
        await expect(svc.createWalkIn(bpA, { customerId: 42, roomId: 'room-a', nights: 1 })).rejects.toThrow('room update failed');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.reservation.create).toHaveBeenCalledTimes(1);
    });

    test('a walk-in records the date and time the guest arrived', async () => {
        // Without it a walk-in is checked in with no arrival time, and is
        // missing from every figure that counts check-ins by arrival.
        const tx = {
            $executeRaw: jest.fn(),
            reservation: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 'reservation-a' }), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            hotelRoom: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        };
        const prisma = {
            hotelRoom: { findFirst: jest.fn().mockResolvedValue({ id: 'room-a', status: 'AVAILABLE', basePriceUsdc: 100 }) },
            user: { findUnique: jest.fn().mockResolvedValue({ id: 42 }) },
            // The nights asked for are free: no closure, no other booking.
            hotelRoomBlock: { findFirst: jest.fn().mockResolvedValue(null) },
            hotelRateOverride: { findMany: jest.fn().mockResolvedValue([]) },
            reservation: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn(async callback => callback(tx)),
        };
        const before = Date.now();
        await new HotelOpsService(prisma).createWalkIn(bpA, { customerId: 42, roomId: 'room-a', nights: 2 });
        const { data } = tx.reservation.create.mock.calls[0][0];
        expect(data.status).toBe('CHECKED_IN');
        // The nights are whole days, as a booking's are; the arrival is the moment.
        expect(data.startDatetime.toISOString()).toBe(`${data.checkedInAt.toISOString().slice(0, 10)}T00:00:00.000Z`);
        expect(data.endDatetime - data.startDatetime).toBe(2 * 86400000);
        expect(data.checkedInAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(data.checkedInAt.getTime()).toBeLessThanOrEqual(Date.now());
        // No cedi rate: the older USDC price, no currency.
        expect(data.currency).toBeUndefined();
    });

    test('a walk-in into a room with cedi rates is a cedi stay', async () => {
        const tx = {
            $executeRaw: jest.fn(),
            reservation: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 'reservation-a' }), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
            hotelRoom: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        };
        const prisma = {
            hotelRoom: { findFirst: jest.fn().mockResolvedValue({ id: 'room-a', businessProfileId: bpA, roomType: 'DELUXE', status: 'AVAILABLE', basePriceUsdc: 0, basePriceGhs: '450.00', weekendPriceGhs: '450.00' }) },
            user: { findUnique: jest.fn().mockResolvedValue({ id: 42 }) },
            hotelRoomBlock: { findFirst: jest.fn().mockResolvedValue(null) },
            hotelRateOverride: { findMany: jest.fn().mockResolvedValue([]) },
            reservation: { findMany: jest.fn().mockResolvedValue([]) },
            $transaction: jest.fn(async callback => callback(tx)),
        };
        await new HotelOpsService(prisma).createWalkIn(bpA, { customerId: 42, roomId: 'room-a', nights: 2 });
        const { data } = tx.reservation.create.mock.calls[0][0];
        expect(data.currency).toBe('GHS');
        expect(data.amountGhs.toFixed(2)).toBe('900.00');
        expect(Number(data.amountUsdc)).toBe(0);
    });

    test('rejects room moves across business boundaries', async () => {
        const prisma = { reservation: { findFirst: jest.fn().mockResolvedValue(null) }, hotelRoom: { findFirst: jest.fn(), update: jest.fn() }, $transaction: jest.fn() };
        const svc = new HotelOpsService(prisma);
        await expect(svc.moveRoom('reservation-b', { newRoomId: 'room-b' }, bpA)).rejects.toThrow('Reservation not found');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('moves a same-business reservation atomically', async () => {
        const reservation = {
            id: 'reservation-a', businessProfileId: bpA, serviceItemId: 'room-old',
            checkedInAt: new Date('2026-09-02T10:00:00Z'), endDatetime: new Date('2026-09-03T10:00:00Z'),
            metadata: { channel: 'FRONT_DESK' },
        };
        const txRoomFindFirst = jest.fn().mockResolvedValue({ id: 'room-new', status: 'AVAILABLE' });
        const moved = { ...reservation, serviceItemId: 'room-new' };
        const txReservationCas = jest.fn().mockResolvedValue({ count: 1 });
        const txReservationFindUnique = jest.fn().mockResolvedValue(moved);
        const txClaimRoom = jest.fn().mockResolvedValue({ count: 1 });    // target claim
        const txCreateTask = jest.fn().mockResolvedValue({ id: 'clean-old' });
        const txReleaseOldRoom = jest.fn().mockResolvedValue({ count: 1 }); // old-room cleanup
        const prisma = {
            reservation: { findFirst: jest.fn().mockResolvedValue(reservation) },
            hotelRoom: { findFirst: jest.fn().mockResolvedValue({ id: 'room-new', status: 'AVAILABLE', businessProfileId: bpA }) },
            $transaction: jest.fn(async (callback) => callback({
                reservation: {
                    // Nobody has the new room for the day.
                    findFirst: jest.fn(async ({ where }) => (where.dayStay ? null : reservation)),
                    updateMany: txReservationCas,
                    findUnique: txReservationFindUnique,
                },
                hotelRoom: {
                    findFirst: txRoomFindFirst,
                    updateMany: jest.fn().mockImplementation(({ where }) =>
                        where && where.currentReservationId ? txReleaseOldRoom({ where }) : txClaimRoom({ where })),
                },
                // The room left behind gets its clean in the same transaction.
                hotelHousekeepingTask: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), findMany: jest.fn().mockResolvedValue([]), create: txCreateTask },
            })),
        };
        const svc = new HotelOpsService(prisma);

        await expect(svc.moveRoom('reservation-a', { newRoomId: 'room-new', reason: 'guest request' }, bpA))
            .resolves.toEqual(expect.objectContaining({ ok: true, reservation: expect.objectContaining({ serviceItemId: 'room-new' }) }));
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(txRoomFindFirst).toHaveBeenCalled();
        // The reservation move was a CAS conditioned on the origin room, and
        // the target-room claim was conditional on AVAILABILITY at claim time.
        expect(txReservationCas).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: 'reservation-a', serviceItemId: 'room-old' }) }),
        );
        expect(txClaimRoom).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: 'room-new', status: 'AVAILABLE' }) }),
        );
        expect(txCreateTask).toHaveBeenCalledWith({ data: expect.objectContaining({ roomId: 'room-old', taskType: 'CHECKOUT_CLEAN', businessProfileId: bpA }) });
    });
});
