'use strict';

// =============================================================================
// A failed inspection takes a room off sale only when this task's clean is
// what put it on sale, on real PostgreSQL. The completion writes its time as
// the room's updatedAt; this checks that the database keeps that value and
// that any later write to the room replaces it. See
// housekeeping-completion-frees-room.test.js for the contract.
// =============================================================================

const { seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('a failed inspection and the room it cleaned (PostgreSQL)', () => {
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

    async function roomWithTask(status) {
        const { biz } = await seedBusiness(prisma);
        const room = await prisma.hotelRoom.create({ data: { businessProfileId: biz.id, roomNumber: '401', roomType: 'STANDARD', basePriceUsdc: 60, status } });
        const task = await prisma.hotelHousekeepingTask.create({ data: { businessProfileId: biz.id, roomId: room.id, taskType: 'CHECKOUT_CLEAN', status: 'IN_PROGRESS' } });
        const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
        return { biz, room, task, svc: new HotelOpsService(prisma) };
    }
    const roomNow = (id) => prisma.hotelRoom.findUnique({ where: { id } });
    const fail = (svc, task, biz) => svc.inspectHousekeeping(task.id, { passed: false, inspectorId: null, notes: 'dust' }, biz.id);

    test('the clean put the room on sale: a failed inspection takes it off again', async () => {
        const { biz, room, task, svc } = await roomWithTask('CLEANING');
        const done = await svc.completeHousekeeping(task.id, {}, biz.id);
        const freed = await roomNow(room.id);
        expect(freed.status).toBe('AVAILABLE');
        expect(freed.updatedAt.getTime()).toBe(done.completedAt.getTime());
        await fail(svc, task, biz);
        expect((await roomNow(room.id)).status).toBe('CLEANING');
    });

    test('the room was on sale before the task: it stays on sale', async () => {
        const { biz, room, task, svc } = await roomWithTask('AVAILABLE');
        await svc.completeHousekeeping(task.id, {}, biz.id);
        await fail(svc, task, biz);
        expect((await roomNow(room.id)).status).toBe('AVAILABLE');
    });

    test('the room was written since the clean: it stays on sale', async () => {
        const { biz, room, task, svc } = await roomWithTask('CLEANING');
        await svc.completeHousekeeping(task.id, {}, biz.id);
        await new Promise((resolve) => setTimeout(resolve, 5));
        await prisma.hotelRoom.update({ where: { id: room.id }, data: { notes: 'new mattress' } });
        await fail(svc, task, biz);
        expect((await roomNow(room.id)).status).toBe('AVAILABLE');
    });
});
