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
