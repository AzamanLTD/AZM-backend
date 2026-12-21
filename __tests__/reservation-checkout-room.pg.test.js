'use strict';

// =============================================================================
// Hotel check-out frees the room and creates the checkout clean, on real
// PostgreSQL (CI installs the overlays, the reservation-capacity trigger
// included). See checkout-room-and-assign-chef.test.js for the contract.
// =============================================================================

const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('reservation check-out releases the hotel room (PostgreSQL)', () => {
    let prisma;
    beforeAll(() => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
    });
    afterAll(async () => { await prisma?.$disconnect(); });
    afterEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "User", "SystemProfitFees", "AdminProfitLog" RESTART IDENTITY CASCADE');
    }, 20000);

    let seq = 0;
    const ref = () => `RES-CO-${Date.now()}-${++seq}`;

    test('the room needs cleaning, is held by nobody, and has its checkout clean', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const guest = await seedUser(prisma);
        const room = await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '301', roomType: 'STANDARD', basePriceUsdc: 60 } });
        const start = new Date(Date.now() - 2 * 864e5);
        const reservation = await prisma.reservation.create({ data: {
            reservationRef: ref(), businessProfileId: biz.id, customerId: guest.id, serviceItemId: room.id,
            status: 'CHECKED_IN', startDatetime: start, endDatetime: new Date(), amountUsdc: 120, checkedInAt: start,
        } });
        await prisma.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: reservation.id, checkedInAt: start } });

        const { checkOutReservation } = require('../services/reservationLifecycleService');
        const out = await checkOutReservation(prisma, { reservationId: reservation.id, businessUserId: owner.id });
        expect(out.status).toBe('CHECKED_OUT');

        const after = await prisma.hotelRoom.findUnique({ where: { id: room.id } });
        expect(after.currentReservationId).toBeNull();
        expect(after.status).toBe('CLEANING');
        const tasks = await prisma.hotelHousekeepingTask.findMany({ where: { roomId: room.id } });
        expect(tasks).toEqual([expect.objectContaining({ reservationId: reservation.id, taskType: 'CHECKOUT_CLEAN', status: 'PENDING' })]);
    });

    async function stayInRoom(roomData = {}) {
        const { owner, biz } = await seedBusiness(prisma);
        const guest = await seedUser(prisma);
        const room = await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '302', roomType: 'STANDARD', basePriceUsdc: 60 } });
        const start = new Date(Date.now() - 2 * 864e5);
        const reservation = await prisma.reservation.create({ data: {
            reservationRef: ref(), businessProfileId: biz.id, customerId: guest.id, serviceItemId: room.id,
            status: 'CHECKED_IN', startDatetime: start, endDatetime: new Date(), amountUsdc: 120, checkedInAt: start,
        } });
        return { owner, biz, guest, room, reservation, start };
    }
    const checkOut = (reservation, owner) => require('../services/reservationLifecycleService')
        .checkOutReservation(prisma, { reservationId: reservation.id, businessUserId: owner.id });

    test('an out-of-service room the stay held stays MAINTENANCE, with the hold released', async () => {
        const { owner, room, reservation, start } = await stayInRoom();
        await prisma.hotelRoom.update({ where: { id: room.id }, data: { status: 'MAINTENANCE', currentReservationId: reservation.id, checkedInAt: start } });
        await checkOut(reservation, owner);
        const after = await prisma.hotelRoom.findUnique({ where: { id: room.id } });
        expect(after.status).toBe('MAINTENANCE');
        expect(after.currentReservationId).toBeNull();
        expect(after.checkedInAt).toBeNull();
    });

    test('with a clean already open, the room is CLEANING for it and no second task is made', async () => {
        const { owner, biz, room, reservation, start } = await stayInRoom();
        await prisma.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: reservation.id, checkedInAt: start } });
        const open = await prisma.hotelHousekeepingTask.create({ data: { businessProfileId: biz.id, roomId: room.id, taskType: 'DAILY_REFRESH' } });
        await checkOut(reservation, owner);
        expect((await prisma.hotelRoom.findUnique({ where: { id: room.id } })).status).toBe('CLEANING');
        const tasks = await prisma.hotelHousekeepingTask.findMany({ where: { roomId: room.id } });
        expect(tasks.map((t) => t.id)).toEqual([open.id]);
    });

    test('a room another stay holds is left alone and gets no checkout clean', async () => {
        const { owner, biz, guest, room, reservation } = await stayInRoom();
        const walkIn = await prisma.reservation.create({ data: {
            reservationRef: ref(), businessProfileId: biz.id, customerId: guest.id,
            status: 'CHECKED_IN', startDatetime: new Date(Date.now() + 60e3), endDatetime: new Date(Date.now() + 864e5), amountUsdc: 60,
        } });
        await prisma.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: walkIn.id, checkedInAt: new Date() } });
        const out = await checkOut(reservation, owner);
        expect(out.status).toBe('CHECKED_OUT');
        const after = await prisma.hotelRoom.findUnique({ where: { id: room.id } });
        expect(after.status).toBe('OCCUPIED');
        expect(after.currentReservationId).toBe(walkIn.id);
        expect(await prisma.hotelHousekeepingTask.count({ where: { roomId: room.id } })).toBe(0);
    });

    test('a reservation that is not a room stay checks out with no room or task change', async () => {
        const { owner, biz } = await seedBusiness(prisma);
        const guest = await seedUser(prisma);
        const reservation = await prisma.reservation.create({ data: {
            reservationRef: ref(), businessProfileId: biz.id, customerId: guest.id,
            status: 'CHECKED_IN', startDatetime: new Date(Date.now() - 36e5), endDatetime: new Date(), amountUsdc: 20,
        } });
        const { checkOutReservation } = require('../services/reservationLifecycleService');
        const out = await checkOutReservation(prisma, { reservationId: reservation.id, businessUserId: owner.id });
        expect(out.status).toBe('CHECKED_OUT');
        expect(await prisma.hotelHousekeepingTask.count({ where: { businessProfileId: biz.id } })).toBe(0);
    });
});
