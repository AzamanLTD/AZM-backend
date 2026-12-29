'use strict';

const { PrismaClient } = require('@prisma/client');
const { seedBusiness, seedUser } = require('./helpers/factories');
const handover = require('../services/floorHandover');
const { assign } = require('../services/dineInFloorService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('Eat table handovers between separate database sessions', () => {
    let first, second, businessProfileId, actorId, sender, recipient, tabId, id;
    const changed = { statusCode: 409, code: 'HANDOVER_CHANGED' };

    beforeAll(() => {
        first = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
        second = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
    });
    afterAll(() => Promise.all([first.$disconnect(), second.$disconnect()]));

    async function waiter() {
        const { id: userId } = await seedUser(first);
        const employee = await first.businessEmployee.create({ data: {
            businessProfileId, userId, title: 'Waiter', role: 'STAFF', status: 'ACTIVE',
            permissions: ['restaurant.floor.serve'],
        } });
        const now = new Date();
        await first.shift.create({ data: {
            businessProfileId, userId, employeeId: employee.id, shiftDate: now,
            startTime: now, endTime: new Date(+now + 3600000), clockInTime: now, status: 'CLOCKED_IN',
        } });
        return userId;
    }

    beforeEach(async () => {
        const { biz } = await seedBusiness(first);
        businessProfileId = biz.id;
        actorId = biz.userId;
        await first.businessProfile.update({ where: { id: biz.id }, data: { category: 'FOOD_BEVERAGE' } });
        sender = await waiter();
        recipient = await waiter();
        const tab = await first.dineInTab.create({ data: {
            businessProfileId, guestLabel: 'Table 3', currency: 'GHS',
            subtotalGhs: 0, taxTotalGhs: 0, tipGhs: 0, grandTotalGhs: 0,
            waiterUserId: sender, waiterAssignedAt: new Date(Date.now() - 60000),
        } });
        tabId = tab.id;
        ({ id } = await handover.offer(first, businessProfileId, sender, { tabId, toUserId: recipient }));
    }, 30000);

    test('acceptance racing cancellation leaves one decision and the corresponding waiter', async () => {
        const results = await Promise.allSettled([
            handover.decide(first, businessProfileId, sender, { id, decision: 'CANCEL' }),
            handover.decide(second, businessProfileId, recipient, { id, decision: 'ACCEPT' }),
        ]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.find(r => r.status === 'rejected').reason).toMatchObject(changed);
        const accepted = results[1].status === 'fulfilled';
        const status = accepted ? 'ACCEPTED' : 'CANCELLED';
        expect(results[accepted ? 1 : 0].value).toEqual({ id, status });
        expect(await first.floorHandover.findUnique({ where: { id } })).toMatchObject({ status });
        expect(await second.dineInTab.findUnique({ where: { id: tabId } }))
            .toMatchObject({ waiterUserId: accepted ? recipient : sender });
    });

    test('returning the table to the same waiter does not revive a stale offer', async () => {
        const scope = { businessProfileId, actorId, tabId };
        await assign(second, { ...scope, expectedWaiterUserId: sender, waiterUserId: null });
        await assign(second, { ...scope, expectedWaiterUserId: null, waiterUserId: sender });
        await expect(handover.decide(first, businessProfileId, recipient, { id, decision: 'ACCEPT' }))
            .rejects.toMatchObject(changed);
        expect((await handover.list(first, businessProfileId, recipient)).offers).toEqual([]);
        expect(await second.dineInTab.findUnique({ where: { id: tabId } }))
            .toMatchObject({ waiterUserId: sender });
        const fresh = await handover.offer(second, businessProfileId, sender, { tabId, toUserId: recipient });
        expect(fresh.id).not.toBe(id);
        expect(await first.floorHandover.findUnique({ where: { id } })).toMatchObject({ status: 'SUPERSEDED' });
    });
});
