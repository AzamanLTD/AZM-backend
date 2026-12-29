'use strict';

const { PrismaClient } = require('@prisma/client');
const { seedBusiness, seedUser } = require('./helpers/factories');
const duties = require('../services/businessOS/dutyHandovers');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('Room task handovers between separate database sessions', () => {
    let first, second, sender, recipient, task, scope, id;
    beforeAll(() => {
        const connect = () => new PrismaClient({ datasources: { db: { url } } });
        first = connect();
        second = connect();
    });
    afterAll(() => Promise.all([first.$disconnect(), second.$disconnect()]));

    async function housekeeper(businessProfileId) {
        const { id: userId } = await seedUser(first);
        const { id: employeeId } = await first.businessEmployee.create({ data: {
            businessProfileId, userId, title: 'Housekeeper', role: 'HOUSEKEEPER',
            status: 'ACTIVE', permissions: ['hotel.housekeeping.manage'],
        } });
        const now = new Date();
        await first.shift.create({ data: {
            businessProfileId, userId, employeeId, shiftDate: now, startTime: now,
            endTime: new Date(+now + 3600000), clockInTime: now, status: 'CLOCKED_IN',
        } });
        return { userId, employeeId };
    }

    beforeEach(async () => {
        const { biz } = await seedBusiness(first);
        scope = { businessProfileId: biz.id, kind: 'ROOM' };
        await first.businessProfile.update({ where: { id: biz.id }, data: { category: 'HOSPITALITY' } });
        sender = await housekeeper(biz.id);
        recipient = await housekeeper(biz.id);
        const room = await first.hotelRoom.create({ data: {
            businessProfileId: biz.id, roomNumber: '401', roomType: 'STANDARD', basePriceUsdc: 60, status: 'CLEANING',
        } });
        task = await first.hotelHousekeepingTask.create({ data: {
            businessProfileId: biz.id, roomId: room.id, ...sender, taskType: 'CHECKOUT_CLEAN',
            status: 'IN_PROGRESS', startedAt: new Date(),
            checklistItems: [{ task: 'Strip beds', done: true }, { task: 'Replace towels', done: false }],
        } });
        ({ id } = await duties.offer(first, { ...scope, jobId: task.id, userId: sender.userId, toUserId: recipient.userId }));
    }, 30000);

    const accept = db => duties.decide(db, { ...scope, id, decision: 'ACCEPT', userId: recipient.userId });
    const read = () => first.hotelHousekeepingTask.findUnique({ where: { id: task.id }, include: { room: true } });

    test.each(['ACCEPT', 'CANCEL'])('acceptance racing %s changes responsibility once without resetting the clean', async decision => {
        const results = await Promise.allSettled([
            accept(first),
            decision === 'ACCEPT' ? accept(second) : duties.decide(second, { ...scope, id, decision, userId: sender.userId }),
        ]);
        const winners = results.filter(r => r.status === 'fulfilled');
        expect(winners).toHaveLength(1);
        expect(results.find(r => r.status === 'rejected').reason).toMatchObject({ statusCode: 409 });
        const { status } = winners[0].value;
        expect(decision === 'ACCEPT' ? ['ACCEPTED'] : ['ACCEPTED', 'CANCELLED']).toContain(status);
        expect(await second.dutyHandover.findUnique({ where: { id } })).toMatchObject({ status, decidedAt: expect.any(Date) });
        expect(await read()).toMatchObject({
            ...(status === 'ACCEPTED' ? recipient : sender), checklistItems: task.checklistItems,
            startedAt: task.startedAt, status: 'IN_PROGRESS', completedAt: null, room: { status: 'CLEANING' },
        });
    });

    test('a newer checklist makes the original offer stale', async () => {
        const checklistItems = task.checklistItems.map(item => ({ ...item, done: true }));
        await second.hotelHousekeepingTask.update({
            where: { id: task.id }, data: { checklistItems, updatedAt: new Date(+task.updatedAt + 1000) },
        });
        await expect(accept(first)).rejects.toMatchObject({ statusCode: 409 });
        expect(await read()).toMatchObject({ ...sender, checklistItems, status: 'IN_PROGRESS' });
        expect(await second.dutyHandover.findUnique({ where: { id } })).toMatchObject({ status: 'PENDING', decidedAt: null });
    });
});
