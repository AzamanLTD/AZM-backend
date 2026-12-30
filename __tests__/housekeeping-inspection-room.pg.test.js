'use strict';

// =============================================================================
// A failed inspection takes a room off sale only when this task's clean is
// what put it on sale, on real PostgreSQL. The completion writes its time as
// the room's updatedAt; this checks that the database keeps that value and
// that any later write to the room replaces it. See
// housekeeping-completion-frees-room.test.js for the contract.
// =============================================================================

const { seedBusiness, seedUser } = require('./helpers/factories');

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
    const asOwner = biz => ({ actor: { id: biz.userId } });
    const fail = (svc, task, biz) => svc.inspectHousekeeping(task.id, { passed: false, inspectorId: null, notes: 'dust' }, biz.id);

    async function assignedClean() {
        const ctx = await roomWithTask('CLEANING');
        const { task, biz } = ctx;
        const input = { taskId: task.id, businessProfileId: biz.id, userId: biz.userId };
        await prisma.hotelHousekeepingTask.update({
            where: { id: task.id }, data: { userId: biz.userId, checklistItems: [{ task: 'Towels', done: false }] },
        });
        return { ...ctx, input, staff: require('../services/hotelStaffService') };
    }

    test('assignment requires active housekeeping access for the room, not inspection or a different outlet', async () => {
        const { room, biz, svc, task } = await assignedClean();
        const location = label => prisma.businessLocation.create({
            data: { businessProfileId: biz.id, label, address: 'Accra', latitude: 5.56, longitude: -0.18 },
        });
        const local = await location('Local');
        const other = await location('Other');
        await prisma.hotelRoom.update({ where: { id: room.id }, data: { locationId: local.id } });
        const user = await seedUser(prisma);
        const worker = await prisma.businessEmployee.create({
            data: { businessProfileId: biz.id, userId: user.id, role: 'HOUSEKEEPER', permissions: ['hotel.housekeeping.inspect'] },
        });
        const asOwner = { actorId: biz.userId, locationId: local.id };
        const assign = (access = asOwner) => svc.assignHousekeepingTask(task.id, worker.id, biz.id, access);
        await expect(assign()).rejects.toMatchObject({ code: 'HOUSEKEEPER_NOT_AT_OUTLET' });
        const role = await prisma.businessRole.create({
            data: { businessProfileId: biz.id, key: 'ROOM_CLEANER', label: 'Rooms', permissions: ['hotel.housekeeping.manage'] },
        });
        const grant = await prisma.employeeRoleAssignment.create({
            data: { businessProfileId: biz.id, roleId: role.id, employeeId: worker.id, locationId: other.id },
        });
        await expect(assign()).rejects.toMatchObject({ code: 'HOUSEKEEPER_NOT_AT_OUTLET' });
        await expect(assign({ actorId: user.id, locationId: local.id })).rejects.toMatchObject({ code: 'OUTLET_FORBIDDEN' });
        await prisma.employeeRoleAssignment.update({ where: { id: grant.id }, data: { locationId: local.id } });
        await expect(assign({ ...asOwner, locationId: other.id })).rejects.toMatchObject({ code: 'HOUSEKEEPING_CHANGED' });
        await prisma.businessEmployee.update({ where: { id: worker.id }, data: { status: 'SUSPENDED' } });
        await expect(assign()).rejects.toMatchObject({ code: 'EMPLOYEE_NOT_FOUND' });
        expect((await prisma.hotelHousekeepingTask.findUnique({ where: { id: task.id } })).userId).toBe(biz.userId);
        await prisma.businessEmployee.update({ where: { id: worker.id }, data: { status: 'ACTIVE' } });
        expect(await assign()).toMatchObject({ employeeId: worker.id, userId: user.id, status: 'IN_PROGRESS' });
    });

    // Look through a second connection at the precise instant after changing
    // the task and before applying availability. No sleep or scheduling race.
    async function expectUncommitted(room, task, priorStatus) {
        expect((await prisma.hotelHousekeepingTask.findUnique({ where: { id: task.id } })).status).toBe(priorStatus);
        expect(await prisma.$queryRaw`SELECT id FROM "HotelRoom" WHERE id = ${room.id} FOR UPDATE SKIP LOCKED`).toEqual([]);
        expect(await prisma.$queryRaw`SELECT id FROM "HotelHousekeepingTask" WHERE id = ${task.id} FOR UPDATE SKIP LOCKED`).toEqual([]);
    }

    test.each(['done', 'complete', 'checklist'])('%s and inspection publish the task and room together', async action => {
        const { room, task, biz, svc, input, staff } = await assignedClean();
        const prototype = Object.getPrototypeOf(svc);
        const free = prototype._freeAfterTask;
        const after = prototype._roomAfterInspection;
        const release = jest.spyOn(prototype, '_freeAfterTask').mockImplementationOnce(async function (...args) {
            await expectUncommitted(room, task, 'IN_PROGRESS');
            return free.apply(this, args);
        });
        const review = jest.spyOn(prototype, '_roomAfterInspection').mockImplementationOnce(async function (...args) {
            await expectUncommitted(room, task, 'COMPLETED');
            return after.apply(this, args);
        });
        try {
            if (action === 'done') await staff.finishTask(prisma, input);
            else if (action === 'complete') await staff.completeTask(prisma, input);
            else await svc.updateChecklist(task.id, 0, true, biz.id, biz.userId);
            expect(release).toHaveBeenCalledTimes(1);
            const freed = await roomNow(room.id);
            expect(freed.status).toBe('AVAILABLE');
            const result = await svc.inspectCompletedTask(task.id, {
                passed: false, notes: 'Replace the towels', expectedCompletedAt: freed.updatedAt.toISOString(),
            }, biz.id, asOwner(biz));
            expect(review).toHaveBeenCalledTimes(1);
            expect(result).toMatchObject({ status: 'IN_PROGRESS', inspectionPassed: false, userId: biz.userId });
            expect((await roomNow(room.id)).status).toBe('CLEANING');
        } finally {
            release.mockRestore();
            review.mockRestore();
        }
    });

    test('a failed room update rolls back the clean and a failed withdrawal rolls back the inspection', async () => {
        const { room, task, biz, svc, input, staff } = await assignedClean();
        const prototype = Object.getPrototypeOf(svc);
        const release = jest.spyOn(prototype, '_freeCleanedRoom').mockRejectedValueOnce(new Error('room unavailable'));
        try {
            await expect(staff.completeTask(prisma, input)).rejects.toThrow('room unavailable');
        } finally {
            release.mockRestore();
        }
        expect(await prisma.hotelHousekeepingTask.findUnique({ where: { id: task.id } }))
            .toMatchObject({ status: 'IN_PROGRESS', completedAt: null });
        expect((await roomNow(room.id)).status).toBe('CLEANING');
        const done = await staff.completeTask(prisma, input);
        const review = jest.spyOn(prototype, '_roomAfterInspection').mockRejectedValueOnce(new Error('withdrawal failed'));
        try {
            await expect(svc.inspectCompletedTask(task.id, {
                passed: false, notes: 'Dust', expectedCompletedAt: done.completedAt.toISOString(),
            }, biz.id, asOwner(biz))).rejects.toThrow('withdrawal failed');
        } finally {
            review.mockRestore();
        }
        expect(await prisma.hotelHousekeepingTask.findUnique({ where: { id: task.id } }))
            .toMatchObject({ status: 'COMPLETED', inspectionPassed: null, inspectionNote: null });
        expect((await roomNow(room.id)).status).toBe('AVAILABLE');
    });

    test('two inspectors cannot both decide the same clean or leave a contradictory room status', async () => {
        const { room, task, biz, svc, input, staff } = await assignedClean();
        const done = await staff.completeTask(prisma, input);
        const inspect = passed => svc.inspectCompletedTask(task.id, {
            passed, notes: passed ? 'Ready' : 'Dust', expectedCompletedAt: done.completedAt.toISOString(),
        }, biz.id, asOwner(biz));
        const outcomes = await Promise.allSettled([inspect(true), inspect(false)]);
        expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(outcomes.find(r => r.status === 'rejected').reason.statusCode).toBe(409);
        const { inspectionPassed } = outcomes.find(r => r.status === 'fulfilled').value;
        expect((await roomNow(room.id)).status).toBe(inspectionPassed ? 'AVAILABLE' : 'CLEANING');
        expect(await prisma.hotelHousekeepingTask.findUnique({ where: { id: task.id } }))
            .toMatchObject({ status: inspectionPassed ? 'INSPECTED' : 'IN_PROGRESS', inspectionPassed });
    });

    test('parallel cleaners leave a third open clean in charge of releasing the room', async () => {
        const { room, biz, svc, input, staff } = await assignedClean();
        const extra = () => prisma.hotelHousekeepingTask.create({
            data: { businessProfileId: biz.id, roomId: room.id, taskType: 'DEEP_CLEAN', status: 'IN_PROGRESS', userId: biz.userId },
        });
        const second = await extra();
        const last = await extra();
        await Promise.all([
            svc.updateChecklist(input.taskId, 0, true, biz.id, biz.userId),
            staff.finishTask(prisma, { ...input, taskId: second.id }),
        ]);
        expect((await roomNow(room.id)).status).toBe('CLEANING');
        await staff.completeTask(prisma, input);
        expect((await roomNow(room.id)).status).toBe('CLEANING');
        const done = await staff.completeTask(prisma, { ...input, taskId: last.id });
        expect(await roomNow(room.id)).toMatchObject({ status: 'AVAILABLE', updatedAt: done.completedAt });
    });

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

run('a supervisor loses inspection authority while waiting for the room (PostgreSQL)', () => {
    const w = require('./helpers/ride').rideWorld();
    const inspect = 'hotel.housekeeping.inspect';
    const manage = 'hotel.housekeeping.manage';
    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        await w.start();
    }, 120000);
    afterAll(w.stop, 30000);

    test.each([
        ['suspension', true],
        ['permission removal', false],
        ['assignment revocation', false],
    ])('%s leaves the completed clean and room untouched', async (change, passed) => {
        const { biz } = await w.company('Hill Lodge');
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { category: 'HOSPITALITY' } });
        const supervisor = () => w.staff(biz, [manage, inspect], { role: 'SUPERVISOR' });
        const first = await supervisor();
        const second = await supervisor();
        const completedAt = new Date();
        const room = await w.db.hotelRoom.create({
            data: {
                businessProfileId: biz.id, roomNumber: '410', roomType: 'STANDARD',
                basePriceUsdc: 60, status: 'AVAILABLE', updatedAt: completedAt,
            },
        });
        const task = await w.db.hotelHousekeepingTask.create({
            data: { businessProfileId: biz.id, roomId: room.id, taskType: 'CHECKOUT_CLEAN',
                status: 'COMPLETED', completedAt, userId: biz.userId },
        });
        let assignment;
        if (change === 'assignment revocation') {
            const role = await w.db.businessRole.create({
                data: { businessProfileId: biz.id, key: 'ROOM_INSPECTOR', label: 'Inspector', permissions: [manage, inspect] },
            });
            assignment = await w.db.employeeRoleAssignment.create({
                data: { employeeId: first.employee.id, businessProfileId: biz.id, roleId: role.id },
            });
        }
        const decide = user => w.post(user, `/hotel/housekeeping/${task.id}/inspect`, {
            passed, notes: passed ? 'Ready' : 'Dust', expectedCompletedAt: completedAt.toISOString(),
        });
        let pending;
        await w.db.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "HotelRoom" WHERE id = ${room.id} FOR UPDATE`;
            pending = Promise.resolve(decide(first));
            // Use live lock state. The first request can open a connection
            // after this transaction's first snapshot of pg_stat_activity.
            const deadline = Date.now() + 6000;
            for (;;) {
                const [state] = await tx.$queryRaw`
                    SELECT EXISTS (
                        SELECT 1 FROM pg_locks
                        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                    ) AS blocked`;
                if (state.blocked) break;
                if (Date.now() > deadline) throw new Error('Inspection did not contend for the room');
                await new Promise(resolve => setTimeout(resolve, 15));
            }
            if (assignment) {
                await tx.employeeRoleAssignment.update({ where: { id: assignment.id }, data: { revokes: [inspect] } });
            } else {
                await tx.businessEmployee.update({
                    where: { id: first.employee.id },
                    data: change === 'suspension' ? { status: 'SUSPENDED' } : { permissions: [manage] },
                });
            }
        }, { timeout: 10000 });
        expect(await pending).toMatchObject({ status: 403, body: { success: false, code: 'WORK_ACCESS_CHANGED' } });
        expect(await w.db.hotelHousekeepingTask.findUnique({ where: { id: task.id } })).toEqual(task);
        expect(await w.db.hotelRoom.findUnique({ where: { id: room.id } })).toEqual(room);

        expect(await decide(second)).toMatchObject({ status: 200, body: { success: true,
            task: { status: passed ? 'INSPECTED' : 'IN_PROGRESS', inspectionPassed: passed },
        } });
        expect(await w.db.hotelRoom.findUnique({ where: { id: room.id } }))
            .toMatchObject({ status: passed ? 'AVAILABLE' : 'CLEANING' });
    }, 20000);
});
