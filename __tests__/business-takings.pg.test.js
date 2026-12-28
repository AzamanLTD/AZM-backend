/**
 * What a business took in a day, on real PostgreSQL through the real router:
 * every kind of sale together, what was taken back, the same weekday a week
 * earlier, and who may read it.
 */
const { peopleWorld } = require('./helpers/peopleWorld');
const { getTakings } = require('../services/businessOS/takingsService');
const { addIncome, takeBackIncome, bookRefund } = require('../services/outsidePayments/income');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[business-takings] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

// A Friday, twenty past two in the afternoon.
const NOW = new Date('2026-12-25T14:20:00.000Z');
const at = (text) => new Date(`2026-12-${text}:00.000Z`);

run('what a business took in (real PostgreSQL)', () => {
    const w = peopleWorld('takings');
    beforeAll(w.start);
    beforeEach(w.clean);
    afterAll(w.stop);

    let made = 0;
    const row = (biz, when, amountGhs, category = 'SALES', paymentMethod = 'CASH', more = {}) => w.db.businessLedgerEntry.create({
        data: {
            businessProfileId: biz.id, type: 'INCOME', category, description: 'A sale', currency: 'GHS', amount: null, amountGhs,
            sourceType: 'POS_SALE', sourceId: `s${made += 1}`, metadata: { paymentMethod }, createdAt: at(when), ...more,
        },
    });
    const read = (biz, more = {}) => getTakings(w.db, { businessProfileId: biz.id, joinedAt: at('01T08:00'), now: NOW, ...more });

    test('the till, the tables and the orders together, beside last Friday up to the same moment', async () => {
        const { biz } = await w.business();
        const other = (await w.business()).biz;
        await row(biz, '25T09:10', '40.00');
        await row(biz, '25T09:50', '60.50');
        await row(biz, '25T13:00', '120.00', 'DINE_IN', 'MTN');
        await row(biz, '25T13:30', '300.00', 'SHOP_ORDER', 'BANK');
        await row(biz, '18T10:00', '200.00');
        // Last Friday evening has not come round yet.
        await row(biz, '18T20:00', '999.00');
        await row(biz, '24T10:00', '777.00');
        await row(other, '25T10:00', '5000.00');

        const t = await read(biz);
        expect(t).toMatchObject({ from: '2026-12-25', to: '2026-12-25', days: 1, inProgress: true, takenGhs: '520.50', payments: 4 });
        expect(t.before).toEqual({ from: '2026-12-18', to: '2026-12-18', until: '2026-12-18T14:20:00.000Z', takenGhs: '200.00', payments: 1 });
        expect(t.parts).toEqual([
            { kind: 'ORDER', amountGhs: '300.00', count: 1 },
            { kind: 'TABLE', amountGhs: '120.00', count: 1 },
            { kind: 'TILL', amountGhs: '100.50', count: 2 },
        ]);
        expect(t.methods.map((m) => [m.method, m.amountGhs])).toEqual([['BANK', '300.00'], ['MOMO', '120.00'], ['CASH', '100.50']]);
        expect(t.steps).toHaveLength(24);
        expect(t.steps[9]).toEqual({ at: '2026-12-25T09:00:00.000Z', amountGhs: '100.50' });
        expect(t.steps[10].amountGhs).toBe('0.00');
        expect(t.steps[15].amountGhs).toBeNull();
        expect(JSON.stringify(t)).not.toMatch(/usdc/i);
    });

    test('seven days, one figure a day, beside the seven before', async () => {
        const { biz } = await w.business();
        await row(biz, '19T10:00', '10.00');
        await row(biz, '25T10:00', '20.00');
        await row(biz, '12T10:00', '5.00');
        const t = await read(biz, { days: '7' });
        expect(t).toMatchObject({ from: '2026-12-19', to: '2026-12-25', takenGhs: '30.00', before: { from: '2026-12-12', to: '2026-12-18', takenGhs: '5.00' } });
        expect(t.steps.map((s) => s.amountGhs)).toEqual(['10.00', '0.00', '0.00', '0.00', '0.00', '0.00', '20.00']);
        // A week that is over is put beside the whole of the one before.
        expect((await read(biz, { days: '7', date: '2026-12-20' })).before.until).toBe('2026-12-14T00:00:00.000Z');
    });

    test('a sale taken back counts for nothing the same day, and is named when it was an earlier day', async () => {
        const { biz } = await w.business();
        const sale = (sourceId, amount) => ({ business: biz.id, sourceType: 'ORDER_OUTSIDE', sourceId, category: 'SHOP_ORDER', amount, description: 'Order', metadata: { paymentMethod: 'MTN' } });
        const day = new Date().toISOString().slice(0, 10);
        for (const [id, amount] of [['o1', '50.00'], ['o2', '80.00'], ['o3', '30.00']]) await addIncome(w.db, sale(id, amount));
        await w.db.businessLedgerEntry.updateMany({ where: { businessProfileId: biz.id, sourceId: 'o2' }, data: { createdAt: new Date(Date.now() - 3 * 864e5) } });
        for (const id of ['o1', 'o2']) await takeBackIncome(w.db, { business: biz.id, sourceType: 'ORDER_OUTSIDE', sourceId: id, reason: 'x' });
        await bookRefund(w.db, { business: biz.id, bill: { title: 'Order', reference: 'AZM-1', kind: 'ORDER', id: 'o9' }, row: { id: 'r1', method: 'MTN' }, amount: '12.00' });
        await row(biz, '25T10:00', '-7.00', 'SUPPLIES', 'CASH', { type: 'EXPENSE', createdAt: new Date() });

        const t = await read(biz, { now: new Date(Date.now() + 1), date: day });
        expect(t).toMatchObject({ takenGhs: '-50.00', correctedGhs: '-80.00', givenBackGhs: '12.00', spentGhs: '7.00' });
        // The way it was paid comes from the sale that was taken back.
        expect(t.methods).toEqual([{ method: 'MOMO', amountGhs: '-50.00', count: 0 }]);
    });

    test('a day before the business was here is unknown, not nothing; a figure kept in another money is counted apart', async () => {
        const { biz } = await w.business();
        await row(biz, '25T10:00', null, 'SALES', 'CASH', { currency: null, amount: '3.00' });
        const t = await read(biz, { joinedAt: at('23T08:00') });
        expect(t).toMatchObject({ takenGhs: '0.00', notInCedis: 1, before: { takenGhs: null, payments: null } });
        await expect(read(biz, { date: '2026-12-26' })).rejects.toMatchObject({ code: 'FUTURE_DATE', status: 400 });
        await expect(read(biz, { date: '2026-02-30' })).rejects.toMatchObject({ code: 'INVALID_DATE' });
        await expect(read(biz, { days: '30' })).rejects.toMatchObject({ code: 'INVALID_DAYS' });
    });

    test('only the owner can compare current receipts with the income book', async () => {
        const { owner, biz } = await w.business();
        const manager = await w.staff(biz, 'MANAGER');
        const other = await w.business();
        const endpoint = '/finance/takings?reconcile=1';
        const now = new Date(Date.now() - 60000);
        const billId = 'order-' + biz.id;
        await w.db.outsidePayment.create({ data: {
            kind: 'ORDER', billId, owner: owner.id, business: biz.id, payer: other.owner.id,
            amount: '70.25', received: '70.25', status: 'CONFIRMED', confirmedAt: now,
        } });
        await row(biz, '25T10:00', '70.25', 'SHOP_ORDER', 'MTN', { sourceId: billId, sourceType: 'ORDER_OUTSIDE', createdAt: now });
        const res = await w.call(owner, 'get', endpoint + '&days=7');
        expect(res.status).toBe(200);
        expect(res.body.takings).toMatchObject({ takenGhs: '70.25', testing: false,
            receiptReview: [{ matched: 1, confirmed: { count: 1, amountGhs: '70.25' },
                matchedMethods: [{ method: 'MOMO', count: 1, amountGhs: '70.25' }],
                unmatchedBills: { count: 0, amountGhs: '0.00' } }] });
        expect(JSON.stringify(res.body)).not.toContain(billId);
        expect((await w.call(manager, 'get', endpoint)).status).toBe(403);
        expect((await w.call(other.owner, 'get', endpoint)).body.takings.receiptReview).toEqual([]);
    });

    test('read by the owner and whoever sees the money, for their own business only', async () => {
        const { owner, biz } = await w.business();
        const esi = await w.staff(biz, 'MANAGER');
        const ama = await w.staff(biz, 'WAITER');
        await row(biz, '25T10:00', '15.00', 'SALES', 'CASH', { createdAt: new Date() });
        for (const who of [owner, esi]) {
            const res = await w.call(who, 'get', '/finance/takings');
            expect(res.status).toBe(200);
            expect(res.body.takings.takenGhs).toBe('15.00');
        }
        expect((await w.call(ama, 'get', '/finance/takings')).status).toBe(403);
        expect((await w.call((await w.business()).owner, 'get', '/finance/takings')).body.takings.takenGhs).toBe('0.00');
        expect((await w.call(owner, 'get', '/finance/takings?date=2099-01-01')).status).toBe(400);
    });
});
