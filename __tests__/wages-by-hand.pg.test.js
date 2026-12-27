/**
 * Wages a business paid itself, on real PostgreSQL through the real router:
 * marked once, written in the books once, told to the worker, taken back in
 * full, and no balance or platform ledger touched.
 */
const { peopleWorld } = require('./helpers/peopleWorld');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[wages-by-hand] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('wages paid by hand (real PostgreSQL)', () => {
    const w = peopleWorld('handpay');
    beforeAll(() => w.start());
    beforeEach(() => w.clean());
    afterAll(() => w.stop());

    const now = new Date();
    const PERIOD = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const hire = async (owner, name, pay) => {
        const user = await w.user(name);
        const { employee } = (await w.call(owner, 'post', '/employees', { azmId: user.username, role: 'WAITER', ...pay })).body;
        return { user, row: employee };
    };
    /** A business with two salaries worked out for this month. */
    const month = async () => {
        const { owner, biz } = await w.business();
        const ama = await hire(owner, 'ama', { payrollType: 'SALARY', salaryGhs: '2000.50' });
        const kojo = await hire(owner, 'kojo', { payrollType: 'SALARY', salaryGhs: '1500' });
        await w.call(owner, 'post', '/payroll/process', { period: PERIOD });
        const slipOf = (person) => w.db.payrollRecord.findFirst({ where: { employeeId: person.row.id } });
        w.notices.length = 0;
        return { owner, biz, ama, kojo, slipOf, a: await slipOf(ama), k: await slipOf(kojo) };
    };
    const mark = (who, records, how = 'CASH') => w.call(who, 'post', '/payroll/paid-by-hand', { how, records });
    const books = (biz) => w.db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id }, orderBy: { createdAt: 'asc' } });

    test('the payslip reads paid, the books carry the cedis, the worker is told, and no money moves', async () => {
        const { owner, biz, ama, a, k } = await month();
        const before = [await w.db.journalEntry.count(), await w.db.transactionHistory.count()];
        const { status, body } = await mark(owner, [{ id: a.id, net: '2000.50' }]);
        expect([status, body.results[0].status, body.results[0].record.status, body.results[0].record.pay.net]).toEqual([200, 'paid', 'PROCESSED', '2000.50']);
        expect(body.results[0].record.breakdown.paidByHand.how).toBe('CASH');
        expect((await books(biz)).map((e) => [e.type, e.currency, e.amount, String(e.amountGhs), e.sourceId])).toEqual([['PAYROLL', 'GHS', null, '-2000.5', a.id]]);
        const told = w.toldTo(ama);
        expect(told).toHaveLength(1);
        expect(told[0].body).toMatch(/says it paid you in cash/);
        expect(JSON.stringify(told[0])).not.toMatch(/2000|2,000/);
        expect([await w.db.journalEntry.count(), await w.db.transactionHistory.count()]).toEqual(before);
        expect((await w.db.user.findUnique({ where: { id: ama.user.id } })).availableUsdc?.toString() ?? '0').toBe('0');
        expect((await w.recordsOf(biz, 'WAGES_MARKED_PAID')).map((r) => [r.metadata.how, r.metadata.amountGhs])).toEqual([['CASH', '2000.5']]);

        // The month, the owner's page and the money page say the same thing.
        const { summary } = (await w.call(owner, 'get', `/payroll/summary?period=${PERIOD}`)).body;
        expect([summary.processed, summary.pending]).toEqual([1, 1]);
        expect((await w.call(owner, 'get', '/dashboard/employee-stats')).body.stats.wagesPaid).toMatchObject({ net: '2000.50', approximate: false });
        expect((await w.call(owner, 'get', '/finance/payroll-position')).body.data.owed).toMatchObject({ net: '1500.00', approximate: false });
        // Working the month out again leaves the paid one alone.
        await w.call(owner, 'post', '/payroll/process', { period: PERIOD });
        expect((await w.db.payrollRecord.findUnique({ where: { id: a.id } })).status).toBe('PROCESSED');
        expect((await w.db.payrollRecord.findUnique({ where: { id: k.id } })).status).toBe('PENDING');
    });

    test('two taps at once write one entry, and each person stands alone', async () => {
        const { owner, biz, a, k } = await month();
        const both = await Promise.all([mark(owner, [{ id: a.id, net: '2000.50' }]), mark(owner, [{ id: a.id, net: '2000.50' }], 'BANK')]);
        expect(both.map((r) => r.body.results[0].status).sort()).toEqual(['paid', 'refused']);
        const { results } = (await mark(owner, [{ id: a.id, net: '2000.50' }, { id: k.id, net: '1500.00' }])).body;
        expect(results.map((r) => [r.status, r.code])).toEqual([['refused', 'WAGES_ALREADY_PAID'], ['paid', undefined]]);
        expect(await books(biz)).toHaveLength(2);
    });

    test('somebody without agreed pay gets no payslip of 0.00, and the others get theirs', async () => {
        const { owner, biz } = await w.business();
        const ama = await hire(owner, 'ama', { payrollType: 'SALARY', salaryGhs: '2000.50' });
        const helper = await hire(owner, 'helper', { payrollType: 'SALARY' });
        // One written before this rule waits no longer.
        await w.db.payrollRecord.create({ data: { businessProfileId: biz.id, employeeId: helper.row.id, userId: helper.user.id, period: PERIOD, payrollType: 'SALARY', grossAmount: 0, netAmount: 0, baseAmount: 0 } });
        const { results } = (await w.call(owner, 'post', '/payroll/process', { period: PERIOD })).body;
        expect(Object.fromEntries(results.map((r) => [r.employeeId, r.error || r.status]))).toEqual({ [ama.row.id]: 'success', [helper.row.id]: 'Their pay is not set yet.' });
        const { summary } = (await w.call(owner, 'get', `/payroll/summary?period=${PERIOD}`)).body;
        expect([summary.totalEmployees, summary.pending, summary.pay.net, summary.pay.approximate]).toEqual([1, 1, '2000.50', false]);
    });

    test('said by mistake it is taken back in full, and can be marked again', async () => {
        const { owner, biz, ama, a, slipOf } = await month();
        await mark(owner, [{ id: a.id, net: '2000.50' }], 'MOMO');
        w.notices.length = 0;
        const back = await w.call(owner, 'post', `/payroll/${a.id}/not-paid`);
        expect([back.status, back.body.record.status, back.body.record.paidAt, back.body.record.breakdown.paidByHand]).toEqual([200, 'PENDING', null, undefined]);
        expect((await books(biz)).map((e) => String(e.amountGhs))).toEqual(['-2000.5', '2000.5']);
        expect(w.toldTo(ama)[0].body).toMatch(/still waiting/);
        expect((await w.call(owner, 'post', `/payroll/${a.id}/not-paid`)).status).toBe(409);
        await mark(owner, [{ id: a.id, net: '2000.50' }]);
        expect((await slipOf(ama)).status).toBe('PROCESSED');
        expect((await books(biz)).reduce((sum, e) => sum + Number(e.amountGhs), 0)).toBe(-2000.5);
        // Already taken out of the books there: taking it back does not do it twice.
        const last = (await books(biz)).pop();
        expect((await w.call(owner, 'delete', `/ledger/${last.id}`)).status).toBe(200);
        expect((await w.call(owner, 'post', `/payroll/${a.id}/not-paid`)).status).toBe(200);
        expect((await books(biz)).reduce((sum, e) => sum + Number(e.amountGhs), 0)).toBe(0);
    });

    test('a figure that changed, one not known in cedis, and a wrong request are refused', async () => {
        const { owner, biz, ama, a, k } = await month();
        await w.call(owner, 'patch', `/employees/${ama.row.id}`, { salaryGhs: '2100' });
        await w.call(owner, 'post', '/payroll/process', { period: PERIOD });
        expect((await mark(owner, [{ id: a.id, net: '2000.50' }])).body.results[0].code).toBe('WAGES_CHANGED');
        await w.db.payrollRecord.update({ where: { id: k.id }, data: { netAmountGhs: null } });
        expect((await mark(owner, [{ id: k.id, net: '1500.00' }])).body.results[0].code).toBe('WAGES_NOT_IN_CEDIS');
        for (const body of [{ how: 'GOLD', records: [{ id: a.id, net: '1' }] }, { how: 'toString', records: [{ id: a.id, net: '1' }] }, { how: 'CASH', records: [] },
            { how: 'CASH', records: [{ id: a.id, net: '1e3' }] }, { how: 'CASH', records: [null] }, { how: 'CASH', records: 'all' }]) {
            expect((await w.call(owner, 'post', '/payroll/paid-by-hand', body)).status).toBe(400);
        }
        expect(await books(biz)).toHaveLength(0);
    });

    test('another business and staff without the pay right change nothing', async () => {
        const { owner, biz, a } = await month();
        const other = await w.business();
        expect((await mark(other.owner, [{ id: a.id, net: '2000.50' }])).body.results[0].code).toBe('PAYROLL_NOT_FOUND');
        const manager = await w.staff(biz, 'WAITER');
        expect((await mark(manager, [{ id: a.id, net: '2000.50' }])).status).toBe(403);
        await mark(owner, [{ id: a.id, net: '2000.50' }]);
        expect((await w.call(other.owner, 'post', `/payroll/${a.id}/not-paid`)).status).toBe(404);
        expect((await w.call(manager, 'post', `/payroll/${a.id}/not-paid`)).status).toBe(403);
        expect(await books(biz)).toHaveLength(1);
    });
});
