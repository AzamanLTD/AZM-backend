/**
 * Clock-in without a planned shift, on real PostgreSQL through the real router
 * (owner's decision, 16 Dec 2026). The requests are the ones the app sends in
 * lib/work/work_session.dart: body { workplace }, the x-azaman-business and
 * Idempotency-Key headers; it reads `shift` and `serverTime` from the answer.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[clock-in-without-shift] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('clock-in without a planned shift (real PostgreSQL)', () => {
    const TAG = 'clockin-user';
    const HOUR = 3600 * 1000;
    let db;
    let app;
    let seq = 0;

    const cleanup = async () => {
        const users = await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } });
        const ids = users.map((u) => u.id);
        await db.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await db.businessProfile.deleteMany({ where: { userId: { in: ids } } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
    };
    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
    });
    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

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
    const hire = (biz, person, over = {}) => db.businessEmployee.create({
        data: { businessProfileId: biz.id, userId: person.id, payrollType: 'HOURLY', hourlyRate: '2', permissions: [], ...over },
    });
    const post = (person, path, workplace, { key = null, body = { workplace }, header = workplace } = {}) => {
        const r = request(app).post(`/api/business-os/employees${path}`)
            .set('Authorization', `Bearer ${jwt.sign({ id: person.id, username: person.username, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        if (header) r.set('x-azaman-business', header);
        if (key) r.set('Idempotency-Key', key);
        return r.send(body);
    };
    const shiftsOf = (employee) => db.shift.findMany({ where: { employeeId: employee.id }, orderBy: { createdAt: 'asc' } });

    it('opens one shift on the server\'s clock, for that person at that business, with an audit row', async () => {
        const { biz } = await business();
        const person = await user();
        const employee = await hire(biz, person);
        const before = Date.now();
        const res = await post(person, '/clock-in', biz.id, { key: 'k1' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            success: true, alreadyOpen: false,
            shift: { employeeId: employee.id, userId: person.id, businessProfileId: biz.id, status: 'CLOCKED_IN', clockOutTime: null },
        });
        expect(res.body.serverTime).toBe(res.body.shift.clockInTime);
        expect(new Date(res.body.serverTime).getTime()).toBeGreaterThanOrEqual(before);
        const rows = await db.auditLog.findMany({ where: { actorId: person.id, action: 'UNPLANNED_CLOCK_IN' } });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ targetId: res.body.shift.id, metadata: { businessProfileId: biz.id, _bizAudit: true } });
    });

    it('a resend, a second tap and two requests at once all give the one open shift', async () => {
        const { biz } = await business();
        const person = await user();
        const employee = await hire(biz, person);
        const both = await Promise.all([
            post(person, '/clock-in', biz.id, { key: 'k1' }), post(person, '/clock-in', biz.id, { key: 'k2' }),
        ]);
        const again = await post(person, '/clock-in', biz.id, { key: 'k1' });
        const ids = [...both, again].map((r) => r.body.shift.id);
        expect(new Set(ids).size).toBe(1);
        expect(again.body.alreadyOpen).toBe(true);
        expect(await shiftsOf(employee)).toHaveLength(1);
        expect(await db.auditLog.count({ where: { actorId: person.id, action: 'UNPLANNED_CLOCK_IN' } })).toBe(1);
    });

    it('a late resend after the shift ended does not start another; a new request does', async () => {
        const { biz } = await business();
        const person = await user();
        const employee = await hire(biz, person);
        const first = await post(person, '/clock-in', biz.id, { key: 'k1' });
        await post(person, `/shifts/${first.body.shift.id}/clock-out`, biz.id);
        const late = await post(person, '/clock-in', biz.id, { key: 'k1' });
        expect([late.status, late.body.code]).toEqual([409, 'SHIFT_ALREADY_ENDED']);
        expect(await shiftsOf(employee)).toHaveLength(1);
        expect((await post(person, '/clock-in', biz.id, { key: 'k2' })).status).toBe(200);
        expect(await shiftsOf(employee)).toHaveLength(2);
    });

    it('only active staff of that business, never the owner, a stranger or someone who left', async () => {
        const { owner, biz } = await business();
        const other = await business();
        const person = await user();
        await hire(other.biz, person);
        const left = await user();
        await hire(biz, left, { status: 'TERMINATED' });
        for (const who of [owner, person, left]) {
            const res = await post(who, '/clock-in', biz.id, { key: 'k' });
            expect([res.status, res.body.code]).toEqual([403, 'NOT_STAFF_HERE']);
        }
        expect(await db.shift.count({ where: { businessProfileId: { in: [biz.id, other.biz.id] } } })).toBe(0);
    });

    it('never guesses the workplace', async () => {
        const a = await business();
        const b = await business();
        const person = await user();
        await hire(a.biz, person);
        await hire(b.biz, person);
        const none = await post(person, '/clock-in', null, { body: {} });
        const disagree = await post(person, '/clock-in', a.biz.id, { header: b.biz.id });
        expect([none.body.code, disagree.body.code]).toEqual(['WORKPLACE_REQUIRED', 'WORKPLACE_REQUIRED']);
        const res = await post(person, '/clock-in', b.biz.id, { key: 'k' });
        expect(res.body.shift.businessProfileId).toBe(b.biz.id);
    });

    it('keeps scheduled attendance and pay with the named employment, including a worker who owns another shop', async () => {
        const { owner: person } = await business();
        const { biz } = await business();
        const other = (await business()).biz;
        const employee = await hire(biz, person);
        const second = await hire(other, person);
        const stranger = await user();
        await hire(biz, stranger);
        const planned = await db.shift.create({ data: {
            businessProfileId: biz.id, employeeId: employee.id, userId: person.id, shiftDate: new Date(),
            startTime: new Date(), endTime: new Date(Date.now() + HOUR),
        } });
        const path = '/shifts/' + planned.id + '/clock-';
        for (const action of ['in', 'out']) {
            const route = path + action;
            expect((await post(person, route, biz.id, { header: other.id })).status).toBe(400);
            expect((await post(person, route, biz.id, { body: { workplace: [] } })).status).toBe(400);
            expect((await post(person, route, other.id)).status).toBe(404);
            expect((await post(stranger, route, biz.id)).status).toBe(404);
            await db.businessEmployee.update({ where: { id: employee.id }, data: { status: 'SUSPENDED' } });
            expect((await post(person, route, biz.id)).status).toBe(403);
            await db.businessEmployee.update({ where: { id: employee.id }, data: { status: 'ACTIVE' } });
            expect((await post(person, route, biz.id)).status).toBe(200);
        }
        expect((await post(person, path + 'out', biz.id)).status).toBe(400);
        expect((await db.businessEmployee.findUnique({ where: { id: employee.id } })).totalShifts).toBe(1);
        expect(await shiftsOf(second)).toEqual([]);
    });

    it('starts the shift planned for now instead of a second one', async () => {
        const { biz } = await business();
        const person = await user();
        const employee = await hire(biz, person);
        const planned = await db.shift.create({
            data: {
                businessProfileId: biz.id, employeeId: employee.id, userId: person.id, shiftDate: new Date(),
                startTime: new Date(Date.now() - HOUR), endTime: new Date(Date.now() + HOUR),
            },
        });
        const res = await post(person, '/clock-in', biz.id, { key: 'k' });
        expect(res.body).toMatchObject({ planned: true, shift: { id: planned.id, status: 'LATE' } });
        expect(await shiftsOf(employee)).toHaveLength(1);
        expect((await db.businessEmployee.findUnique({ where: { id: employee.id } })).lateCount).toBe(1);
    });

    it('a planned shift cannot be opened on top of the open one', async () => {
        const { biz } = await business();
        const person = await user();
        const employee = await hire(biz, person);
        await post(person, '/clock-in', biz.id, { key: 'k' });
        const planned = await db.shift.create({
            data: {
                businessProfileId: biz.id, employeeId: employee.id, userId: person.id, shiftDate: new Date(),
                startTime: new Date(Date.now() - HOUR), endTime: new Date(Date.now() + HOUR),
            },
        });
        const res = await post(person, `/shifts/${planned.id}/clock-in`, biz.id);
        expect([res.status, res.body.code]).toEqual([409, 'ALREADY_ON_SHIFT']);
        expect((await db.shift.findUnique({ where: { id: planned.id } })).status).toBe('SCHEDULED');
    });

    it('clock-out without an id ends the open shift there and pays every minute worked', async () => {
        const { biz } = await business();
        const person = await user();
        const employee = await hire(biz, person);
        const started = await post(person, '/clock-in', biz.id, { key: 'k' });
        await db.shift.update({ where: { id: started.body.shift.id }, data: { clockInTime: new Date(Date.now() - HOUR) } });
        const res = await post(person, '/clock-out', biz.id);
        expect(res.status).toBe(200);
        expect(res.body.shift.shift).toMatchObject({ id: started.body.shift.id, status: 'CLOCKED_OUT' });
        expect(res.body.serverTime).toBe(res.body.shift.shift.clockOutTime);
        // One hour at 2 an hour, with no break taken off that nobody planned.
        expect(Number((await db.businessEmployee.findUnique({ where: { id: employee.id } })).accruedWages)).toBe(2);
        const again = await post(person, '/clock-out', biz.id);
        expect([again.status, again.body.code]).toEqual([404, 'NO_OPEN_SHIFT']);
    });
});
