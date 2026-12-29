'use strict';

const { PrismaClient } = require('@prisma/client');
const { seedBusiness, seedUser } = require('./helpers/factories');
const duties = require('../services/businessOS/dutyHandovers');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('Stock count handovers between separate database sessions', () => {
    let first, second, scope, sender, recipient, job;
    beforeAll(() => {
        first = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
        second = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
    });
    afterAll(() => Promise.all([first.$disconnect(), second.$disconnect()]));

    async function worker() {
        const { id: userId } = await seedUser(first);
        const { businessProfileId } = scope;
        const employee = await first.businessEmployee.create({ data: {
            businessProfileId, userId, title: 'Stock clerk', role: 'STAFF', status: 'ACTIVE',
            permissions: ['retail.manage'],
        } });
        const now = new Date();
        await first.shift.create({ data: {
            businessProfileId, userId, employeeId: employee.id, shiftDate: now,
            startTime: now, endTime: new Date(now.getTime() + 3600000),
            clockInTime: now, status: 'CLOCKED_IN',
        } });
        return userId;
    }

    beforeEach(async () => {
        const { biz, product } = await seedBusiness(first);
        scope = { businessProfileId: biz.id, kind: 'STOCK' };
        await first.businessProfile.update({ where: { id: biz.id }, data: { category: 'RETAIL' } });
        sender = await worker();
        recipient = await worker();
        job = await first.stockCount.create({ data: {
            businessProfileId: biz.id, createdById: sender, countNumber: 'SC-1',
            items: { create: [{ productId: product.id, countedQty: 0, systemQty: 4 }] },
        } });
    }, 30000);

    function offer(db, toUserId) {
        return duties.offer(db, { ...scope, jobId: job.id, userId: sender, toUserId });
    }

    function winner(results) {
        const wins = results.filter(r => r.status === 'fulfilled');
        expect(wins).toHaveLength(1);
        expect(results.find(r => r.status === 'rejected').reason).toMatchObject({ statusCode: 409 });
        return wins[0].value;
    }

    test('different recipients cannot both get a live offer', async () => {
        const other = await worker();
        const won = winner(await Promise.allSettled([offer(first, recipient), offer(second, other)]));
        const pending = await first.dutyHandover.findMany({ where: { ...scope, status: 'PENDING' } });
        expect(pending.map(h => h.id)).toEqual([won.id]);
        expect((await offer(second, pending[0].toUserId)).id).toBe(won.id);
    });

    test('a cancellation crossing acceptance resolves once and preserves the original figures', async () => {
        const { id } = await offer(first, recipient);
        const won = winner(await Promise.allSettled([
            duties.decide(first, { ...scope, id, decision: 'CANCEL', userId: sender }),
            duties.decide(second, { ...scope, id, decision: 'ACCEPT', userId: recipient }),
        ]));
        expect((await second.dutyHandover.findUnique({ where: { id } })).status).toBe(won.status);
        const responsible = won.status === 'ACCEPTED' ? recipient : sender;
        const desk = await duties.list(first, { ...scope, userId: responsible });
        expect(desk.eligible.map(row => row.jobId)).toEqual([job.id]);
        expect(await first.stockCount.findUnique({ where: { id: job.id }, include: { items: true } }))
            .toMatchObject({ createdById: sender, items: [{ countedQty: 0, systemQty: 4 }] });
    });
});
