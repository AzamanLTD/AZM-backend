/**
 * Pay agreed in cedis, on real PostgreSQL through the real router: kept exactly
 * as typed, worked out in cedis, read on payslips in cedis, and never paid or
 * drawn early through the older USDC ways.
 */
const { peopleWorld } = require('./helpers/peopleWorld');
const { EwaService } = require('../services/businessOS/ewaService');
const { PayrollService } = require('../services/businessOS/payrollService');
const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[cedi-pay] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('pay in cedis (real PostgreSQL)', () => {
    const w = peopleWorld('cedipay');
    let before = null;
    const setRate = (data) => w.db.globalSettings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
    const noRate = () => setRate({ lastRateSync: new Date(Date.now() - 25 * 36e5) });
    beforeAll(async () => { w.start(); before = await w.db.globalSettings.findUnique({ where: { id: 1 }, select: { liveRetailRate: true, lastRateSync: true } }); });
    beforeEach(async () => { await w.clean(); await setRate({ liveRetailRate: '15.5', lastRateSync: new Date() }); });
    afterAll(async () => {
        if (before) await setRate(before);
        else await w.db.globalSettings.deleteMany({ where: { id: 1 } });
        await w.stop();
    });

    const now = new Date();
    const PERIOD = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const rowOf = (id) => w.db.businessEmployee.findUnique({ where: { id } });
    const hire = async (owner, pay) => {
        const user = await w.user('ama');
        const { employee } = (await w.call(owner, 'post', '/employees', { azmId: user.username, role: 'WAITER', ...pay })).body;
        return { user, row: employee };
    };
    /** A finished shift in this month: hours worked, with an hour of break beside them. */
    const worked = (biz, person, hours, at = new Date()) => w.db.shift.create({
        data: {
            businessProfileId: biz.id, employeeId: person.row.id, userId: person.user.id, shiftDate: at, startTime: at, endTime: at,
            status: 'CLOCKED_OUT', clockInTime: at, clockOutTime: at, actualMinutes: hours * 60 + 60, breakMinutes: 60,
        },
    });

    test('what was typed is what is kept, and a new rate changes nothing', async () => {
        const { owner, biz } = await w.business();
        const ama = await hire(owner, { payrollType: 'SALARY', salaryGhs: '3100.55' });
        expect(ama.row.salaryAmountGhs).toBe(3100.55);
        await setRate({ liveRetailRate: '11.3' });
        const again = await w.call(owner, 'patch', `/employees/${ama.row.id}`, { title: 'Cook', salaryGhs: '3100.55' });
        expect([again.body.employee.salaryAmountGhs, again.body.employee.salaryAmount]).toEqual([3100.55, ama.row.salaryAmount]);
        // The record says the title changed, and no pay.
        expect((await w.recordsOf(biz, 'EMPLOYEE_UPDATED')).map((r) => [r.metadata.after, r.metadata.pay])).toEqual([[{ title: 'Cook' }, undefined]]);
        await w.call(owner, 'patch', `/employees/${ama.row.id}`, { salaryGhs: '3200' });
        expect((await w.recordsOf(biz, 'EMPLOYEE_UPDATED')).pop().metadata.pay).toMatchObject({ before: { salaryAmountGhs: '3100.55' }, after: { salaryAmountGhs: '3200' } });
    });

    test('without a rate pay is still saved, and an older page cannot wipe it by accident', async () => {
        const { owner } = await w.business();
        await noRate();
        const ama = await hire(owner, { payrollType: 'SALARY', salaryGhs: '3100' });
        expect([ama.row.salaryAmountGhs, ama.row.salaryAmount]).toEqual([3100, null]);
        // The older form sends the USDC figure it was given, or 0 for none.
        await w.call(owner, 'patch', `/employees/${ama.row.id}`, { title: 'Cook', payrollType: 'SALARY', salaryAmount: 0 });
        expect(await rowOf(ama.row.id)).toMatchObject({ title: 'Cook', salaryAmount: null });
        expect(Number((await rowOf(ama.row.id)).salaryAmountGhs)).toBe(3100);
        // A real change in USDC there: the cedis no longer hold.
        await w.call(owner, 'patch', `/employees/${ama.row.id}`, { salaryAmount: 250 });
        expect((await rowOf(ama.row.id)).salaryAmountGhs).toBeNull();
    });

    test('the cedi columns are never taken from a body and never shown without a pay right', async () => {
        const { owner, biz } = await w.business();
        const lead = await w.staff(biz, 'STAFF', { permissions: ['employees.view', 'employees.update', 'shifts.view'] });
        const ama = await hire(owner, { payrollType: 'HOURLY', hourlyRateGhs: '20' });
        await w.db.businessEmployee.update({ where: { id: ama.row.id }, data: { permissions: ['shifts.view'] } });
        const seen = await w.call(lead, 'get', `/employees/${ama.row.id}`);
        expect(seen.status).toBe(200);
        expect(JSON.stringify(seen.body)).not.toMatch(/hourlyRate|salaryAmount/);
        expect((await w.call(lead, 'patch', `/employees/${ama.row.id}`, { hourlyRateGhs: '90' })).body.code).toBe('PAY_AUTHORITY_REQUIRED');
        await w.call(lead, 'patch', `/employees/${ama.row.id}`, { title: 'Cook', salaryAmountGhs: '9999' });
        expect(await rowOf(ama.row.id)).toMatchObject({ title: 'Cook', salaryAmountGhs: null });
    });

    test('payroll, the summary and the payslip are exact cedis, with overtime', async () => {
        const { owner, biz } = await w.business();
        await noRate();
        const ama = await hire(owner, { payrollType: 'HOURLY', hourlyRateGhs: '18.75' });
        await worked(biz, ama, 10);
        await worked(biz, ama, 7);
        const made = await w.call(owner, 'post', '/payroll/process', { period: PERIOD, employeeId: ama.row.id });
        // 17 hours, and 2 hours over eight at half as much again.
        const pay = { currency: 'GHS', gross: '337.50', net: '337.50', base: '318.75', overtime: '18.75', takenEarly: '0.00', approximate: false };
        expect(made.body.result.pay).toEqual(pay);
        // There is no USDC figure to give, so none is made up.
        expect([made.body.result.grossAmount, made.body.result.status]).toEqual([null, 'PENDING']);
        expect((await w.call(owner, 'get', `/payroll?period=${PERIOD}`)).body.records[0].pay).toEqual(pay);
        expect((await w.call(owner, 'get', `/payroll/summary?period=${PERIOD}`)).body.summary.pay)
            .toEqual({ currency: 'GHS', gross: '337.50', net: '337.50', overtime: '18.75', takenEarly: '0.00', approximate: false, withoutFigure: 0 });
        const [slip] = (await w.call(ama, 'get', '/employees/my-payroll')).body.records;
        expect(slip).toMatchObject({ currency: 'GHS', grossAmount: '337.50', netAmount: '337.50', ewaDeduction: '0.00', pay, businessProfile: { businessName: biz.businessName } });
        expect(slip).not.toHaveProperty('grossAmountGhs');
    });

    test('earned so far is counted in cedis; a salary never passes the salary', async () => {
        const { owner, biz } = await w.business();
        const ama = await hire(owner, { payrollType: 'SALARY', salaryGhs: '1600' });
        await worked(biz, ama, 8);
        const read = async () => [(await w.call(ama, 'get', '/employees/my-earnings')).body, (await w.call(ama, 'get', '/employees/my-dashboard')).body.dashboard];
        const [earnings, dashboard] = await read();
        expect(earnings).toMatchObject({ currency: 'GHS', accruedWages: 80, withdrawnEarly: 0, ewaAvailable: 0, ewaEligible: { eligible: false } });
        expect(dashboard.salaryInfo).toMatchObject({ currency: 'GHS', type: 'SALARY', monthlySalary: 1600, netAccrued: 80 });
        await worked(biz, ama, 400);
        expect((await read())[0].accruedWages).toBe(1600);
    });

    test('an older row is shown at today\'s rate and marked so, or without a figure', async () => {
        const { owner, biz } = await w.business();
        const kofi = await w.staff(biz, 'WAITER', { payrollType: 'SALARY', salaryAmount: 100 });
        await w.call(owner, 'post', '/payroll/process', { period: PERIOD, employeeId: kofi.row.id });
        const slip = async () => (await w.call(kofi, 'get', '/employees/my-payroll')).body.records[0];
        expect(await slip()).toMatchObject({ currency: null, pay: { currency: 'GHS', gross: '1550.00', net: '1550.00', approximate: true } });
        await noRate();
        expect(await slip()).toMatchObject({ currency: null, pay: null });
        expect((await w.call(owner, 'get', `/payroll/summary?period=${PERIOD}`)).body.summary.pay).toMatchObject({ gross: null, net: null, withoutFigure: 1 });
        expect((await w.call(kofi, 'get', '/employees/my-earnings')).body).toMatchObject({ currency: null, pay: null });
    });

    test('part taken early in USDC: what is left in cedis is not guessed', async () => {
        const { owner, biz } = await w.business();
        const ama = await hire(owner, { payrollType: 'SALARY', salaryGhs: '1600' });
        await w.db.businessEmployee.update({ where: { id: ama.row.id }, data: { withdrawnEarly: 5 } });
        const made = await w.call(owner, 'post', '/payroll/process', { period: PERIOD, employeeId: ama.row.id });
        expect(made.body.result.pay).toMatchObject({ gross: '1600.00', net: null, takenEarly: null });
        expect(biz.id).toBeTruthy();
    });

    test('nothing agreed in cedis is paid or drawn early in USDC', async () => {
        const { owner, biz } = await w.business();
        await w.db.user.update({ where: { id: owner.id }, data: { availableBalance: 100000 } });
        const ama = await hire(owner, { payrollType: 'SALARY', salaryGhs: '1600' });
        await w.db.businessEmployee.update({ where: { id: ama.row.id }, data: { accruedWages: 500, ewaEligible: true } });
        const { result } = (await w.call(owner, 'post', '/payroll/process', { period: PERIOD, employeeId: ama.row.id })).body;
        await expect(new PayrollService(w.db).disbursePayroll(result.id, biz.id)).rejects.toMatchObject({ code: 'PAYROLL_CEDI_PAY' });
        const context = { userId: owner.id, businessProfileId: biz.id, isBusinessOwner: true, isAdmin: false };
        await expect(runWithBusinessRequestContext(context, () => new EwaService(w.db).requestWithdrawal({
            employeeId: ama.row.id, amount: 5, destination: 'AZAMAN_BALANCE', idempotencyKey: 'cedi-pay-1',
        }))).rejects.toThrow(/pay agreed in cedis/);
        expect(await w.db.payrollRecord.findUnique({ where: { id: result.id } })).toMatchObject({ status: 'PENDING', paidAt: null });
        expect(Number((await w.db.user.findUnique({ where: { id: owner.id } })).availableBalance)).toBe(100000);
    });

    test('somebody who left is in the month they worked, and reads their own payslips there', async () => {
        const { owner, biz } = await w.business();
        const other = await w.business();
        const ama = await hire(owner, { payrollType: 'HOURLY', hourlyRateGhs: '20' });
        const idle = await hire(owner, { payrollType: 'HOURLY', hourlyRateGhs: '20' });
        await worked(biz, ama, 5);
        for (const person of [ama, idle]) await w.call(owner, 'delete', `/employees/${person.row.id}`);

        const { results } = (await w.call(owner, 'post', '/payroll/process', { period: PERIOD })).body;
        expect(results.map((r) => [r.employeeId, r.status, r.payroll.pay.gross])).toEqual([[ama.row.id, 'success', '100.00']]);
        expect(results[0].payroll.breakdown.leftOn).toEqual(expect.any(String));
        expect((await w.call(owner, 'post', '/payroll/process', { period: PERIOD, employeeId: idle.row.id })).status).toBe(400);
        for (const period of ['2026-13', '2026', undefined]) {
            expect((await w.call(owner, 'post', '/payroll/process', { period })).body.code).toBe('INVALID_PERIOD');
        }

        const slips = async (who, headers) => (await w.call(who, 'get', '/employees/my-payroll', undefined, headers)).body.records.map((r) => r.netAmount);
        expect(await slips(ama)).toEqual(['100.00']);
        expect(await slips(ama, { 'x-azaman-business': biz.id })).toEqual(['100.00']);
        expect(await slips(idle)).toEqual([]);
        expect(await slips(idle, { 'x-azaman-business': biz.id })).toEqual([]);
        const places = (await w.call(ama, 'get', '/employees/my-workplaces')).body;
        expect([places.workplaces, places.past.map((p) => p.businessName)]).toEqual([[], [biz.businessName]]);

        // With a new job, that one answers unless the old one is named.
        await w.staff(other.biz, 'WAITER', { user: ama.user });
        expect(await slips(ama)).toEqual([]);
        expect(await slips(ama, { 'x-azaman-business': biz.id })).toEqual(['100.00']);
    });
});
