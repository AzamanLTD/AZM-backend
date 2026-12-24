/**
 * Pay and repeat entries typed in cedis, on real PostgreSQL through the real
 * router.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[cedi-entry-routes] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('cedi entry for merchants (real PostgreSQL)', () => {
    const TAG = 'cedientry-user';
    let db;
    let app;
    let seq = 0;
    let before = null;

    const cleanup = async () => {
        const users = await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } });
        const ids = users.map((u) => u.id);
        await db.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await db.businessProfile.deleteMany({ where: { userId: { in: ids } } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
    };
    const setRate = (data) => db.globalSettings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
    beforeAll(async () => {
        db = new PrismaClient();
        before = await db.globalSettings.findUnique({ where: { id: 1 }, select: { liveRetailRate: true, lastRateSync: true } });
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
    });
    beforeEach(async () => { await cleanup(); await setRate({ liveRetailRate: '15.5', lastRateSync: new Date() }); });
    afterAll(async () => {
        await cleanup();
        if (before) await setRate(before);
        else await db.globalSettings.deleteMany({ where: { id: 1 } });
        await db.$disconnect();
    });

    async function user() {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x' } });
    }
    async function business() {
        const owner = await user();
        const biz = await db.businessProfile.create({
            data: { userId: owner.id, bizId: `BIZ-${TAG}-${seq}`, businessName: `Shop ${seq}`, category: 'RETAIL' },
        });
        return { owner, biz };
    }
    const call = (person, method, path, body) => request(app)[method](`/api/business-os${path}`)
        .set('Authorization', `Bearer ${jwt.sign({ id: person.id, username: person.username, tokenVersion: 0 }, process.env.JWT_SECRET)}`)
        .send(body);

    it('hires and changes pay in cedis, and says which cedis it took', async () => {
        const { owner } = await business();
        const person = await user();
        const hired = await call(owner, 'post', '/employees', { azmId: person.username, payrollType: 'SALARY', salaryGhs: '3100' });
        expect(hired.status).toBe(201);
        expect(hired.body.entered).toEqual({ salaryGhs: '3100.00' });
        expect(Number(hired.body.employee.salaryAmount)).toBe(200);

        const changed = await call(owner, 'patch', `/employees/${hired.body.employee.id}`, { payrollType: 'HOURLY', hourlyRateGhs: '31' });
        expect(changed.body.entered).toEqual({ hourlyRateGhs: '31.00' });
        expect(Number((await db.businessEmployee.findUnique({ where: { id: hired.body.employee.id } })).hourlyRate)).toBe(2);
    });

    it('pay in cedis needs the payroll right like any pay', async () => {
        const { biz } = await business();
        const manager = await user();
        await db.businessEmployee.create({
            data: { businessProfileId: biz.id, userId: manager.id, role: 'MANAGER', permissions: ['employees.view', 'employees.create', 'employees.update'] },
        });
        const person = await user();
        const refused = await call(manager, 'post', '/employees', { azmId: person.username, permissions: [], salaryGhs: '3100' });
        expect([refused.status, refused.body.code]).toEqual([403, 'PAY_AUTHORITY_REQUIRED']);
        const staff = await db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: person.id, permissions: [] } });
        expect((await call(manager, 'patch', `/employees/${staff.id}`, { salaryGhs: '3100' })).status).toBe(403);
        expect((await db.businessEmployee.findUnique({ where: { id: staff.id } })).salaryAmount).toBeNull();
    });

    it('repeat entries take cedis; without a usable rate nothing is saved', async () => {
        const { owner, biz } = await business();
        const made = await call(owner, 'post', '/finance/recurring', { name: 'Rent', category: 'Rent', amountGhs: '1550', frequency: 'MONTHLY', dayOfMonth: 1 });
        expect(made.body.entered).toEqual({ amountGhs: '1550.00' });
        expect(Number(made.body.data.amount)).toBe(100);

        await setRate({ lastRateSync: new Date(Date.now() - 25 * 3600 * 1000) });
        const changed = await call(owner, 'patch', `/finance/recurring/${made.body.data.id}`, { name: 'New rent', amountGhs: '3100' });
        expect([changed.status, changed.body.code]).toEqual([503, 'RATE_UNAVAILABLE']);
        const again = await call(owner, 'post', '/finance/recurring', { name: 'Light', category: 'Power', amountGhs: '10', frequency: 'MONTHLY', dayOfMonth: 1 });
        expect(again.status).toBe(503);
        const rows = await db.recurringExpenseTemplate.findMany({ where: { businessProfileId: biz.id } });
        expect(rows.map((r) => [r.name, Number(r.amount)])).toEqual([['Rent', 100]]);
    });
});
