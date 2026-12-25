/**
 * A paid table is free, and cash for a bill that was already brought (real
 * PostgreSQL, real routes).
 */
jest.mock('../middleware/authMiddleware', () => {
    const protect = (req, _res, next) => { req.user = global.__EAT_USER__; next(); };
    return { protect, optionalAuth: protect, adminOnly: (_req, _res, next) => next() };
});
jest.mock('../middleware/banGuardMiddleware', () => ({
    ...jest.requireActual('../middleware/banGuardMiddleware'), protectActive: (req, _res, next) => { req.user = global.__EAT_USER__; next(); },
}));

const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const invoiceService = require('../services/businessInvoiceService');
const { restaurantWorld } = require('./helpers/restaurant');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('a paid table is free (real PostgreSQL)', () => {
    let db;
    let eat;
    let key = 0;
    beforeAll(async () => {
        db = new PrismaClient();
        eat = restaurantWorld(db, 'tables');
        await eat.clean();
        await eat.start();
    });
    afterEach(() => eat.clean());
    afterAll(() => eat.stop());

    const setTable = (r, status, who = r.owner) => eat.patch(who, `/business-os/restaurant/tables/${r.t1.id}/status`, { status });
    const floorTable = async (r) => (await eat.get(r.owner, '/business-os/restaurant/tables')).body.tables.find((t) => t.id === r.t1.id);
    const scan = async (r, guest) => {
        const qr = await eat.get(r.owner, `/business-os/restaurant/tables/${r.t1.id}/qr`);
        return eat.post(guest, `/dine-in/tables/${qr.body.qr.token}/join`, {});
    };
    const add = (r, tabId, quantity = 1) => eat.post(r.owner, `/dine-in/tabs/${tabId}/items`, { productId: r.water.id, quantity });
    const cash = (r, tabId, cashReceived, extra = {}) => eat.post(r.owner, '/business-os/pos/cash-close-tab', {
        tabId, cashReceived, currency: 'GHS', idempotencyKey: `close-${Date.now()}-${(key += 1)}`, ...extra,
    });
    const tabRow = (id) => db.dineInTab.findUnique({ where: { id }, include: { invoice: true } });

    test('after cash the next guest scans and sits down at once; the table says it needs cleaning', async () => {
        const r = await eat.restaurant();
        const first = await eat.user('first');
        const joined = await scan(r, first);
        expect(joined.status).toBe(201);
        const tabId = joined.body.tab.id;
        await add(r, tabId, 2);
        expect((await cash(r, tabId, '10.00')).body).toMatchObject({ success: true, change: 2 });
        expect(await tabRow(tabId)).toMatchObject({ status: 'PAID' });

        expect(await floorTable(r)).toMatchObject({ status: 'CLEANING', needsCleaning: true, currentTab: null });
        const phone = (await eat.get(r.owner, '/dine-in/floor')).body.floor;
        expect(phone.freeTables).toEqual([expect.objectContaining({ id: r.t1.id, needsCleaning: true })]);

        // The guest who paid is not held here, and somebody else can sit down.
        const second = await eat.user('second');
        const next = await scan(r, second);
        expect(next.status).toBe(201);
        expect(next.body.tab.id).not.toBe(tabId);
        expect(await floorTable(r)).toMatchObject({ status: 'OPEN', needsCleaning: false, currentTab: expect.objectContaining({ id: next.body.tab.id }) });
        // One bill at a time still holds.
        expect((await scan(r, first)).status).toBe(409);
    });

    test('a waiter seats a party at a paid table, and a paid guest can sit at another one', async () => {
        const r = await eat.restaurant();
        const t2 = await db.businessTable.create({ data: { locationId: r.osu.id, label: 'T2' } });
        const guest = await eat.user('g');
        const tabId = (await scan(r, guest)).body.tab.id;
        await add(r, tabId);
        await cash(r, tabId, '4.00');
        const seated = await eat.post(r.owner, '/dine-in/floor/tabs', { tableId: r.t1.id, walkIn: true, guestCount: 5 });
        expect(seated.status).toBe(201);
        expect(seated.body.table).toMatchObject({ partySize: 5, guestCount: 5 });
        const qr = await eat.get(r.owner, `/business-os/restaurant/tables/${t2.id}/qr`);
        expect((await eat.post(guest, `/dine-in/tables/${qr.body.qr.token}/join`, {})).status).toBe(201);
    });

    test('the reports count a bill when it is paid, not when the table is cleared', async () => {
        const r = await eat.restaurant();
        const tab = (await eat.post(r.owner, '/dine-in/floor/tabs', { tableId: r.t1.id, walkIn: true, partySize: 2 })).body.table;
        await add(r, tab.tabId, 3);
        await cash(r, tab.tabId, '12.00');
        const day = new Date().toISOString().slice(0, 10);
        const report = await eat.get(r.owner, `/dine-in/reports?from=${day}`);
        expect(report.status).toBe(200);
        expect(JSON.stringify(report.body.report)).toContain('12.00');
    });

    test('nobody can end a bill that still has something to pay; the try is written down', async () => {
        const r = await eat.restaurant();
        const waiter = await eat.staff(r.profile, 'WAITER');
        const tabId = (await scan(r, await eat.user('g'))).body.tab.id;
        await add(r, tabId, 2);
        const refused = await setTable(r, 'OPEN', waiter);
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ code: 'BILL_NOT_PAID', tabId, amountGhs: '8.00' });
        expect(refused.body.message).toContain('GHS 8.00');
        expect(await tabRow(tabId)).toMatchObject({ status: 'OPEN' });
        expect(await eat.auditOf('TABLE_FREE_REFUSED', r.t1.id)).toEqual([expect.objectContaining({ actorId: waiter.id })]);

        // Another business's table answers as one that does not exist.
        const other = await eat.restaurant();
        expect((await setTable(r, 'OPEN', other.owner)).status).toBe(404);
    });

    test('a bill with nothing on it is called off, with a record, and is no sale', async () => {
        const r = await eat.restaurant();
        const tabId = (await scan(r, await eat.user('g'))).body.tab.id;
        expect((await setTable(r, 'OPEN')).body).toMatchObject({ success: true, status: 'OPEN' });
        expect(await tabRow(tabId)).toMatchObject({ status: 'CANCELLED' });
        expect(await eat.auditOf('TABLE_FREED', r.t1.id)).toHaveLength(1);
        expect(await floorTable(r)).toMatchObject({ status: 'OPEN', currentTab: null });
    });

    test('"needs cleaning" is on the table: it leaves the bill alone and clears with one tap', async () => {
        const r = await eat.restaurant();
        const tabId = (await scan(r, await eat.user('g'))).body.tab.id;
        for (const status of ['CLEANING', 'EATING', 'BILLING']) expect((await setTable(r, status)).status).toBe(200);
        expect(await tabRow(tabId)).toMatchObject({ status: 'OPEN' });
        expect((await add(r, tabId)).status).toBe(200);
        await cash(r, tabId, '4.00');
        expect(await floorTable(r)).toMatchObject({ needsCleaning: true });
        await setTable(r, 'OPEN');
        expect(await floorTable(r)).toMatchObject({ needsCleaning: false, status: 'OPEN' });
    });

    test('setting a free table to "seated" opens a bill that takes dishes and cash', async () => {
        const r = await eat.restaurant();
        expect((await setTable(r, 'SEATED')).status).toBe(200);
        const tab = await db.dineInTab.findFirst({ where: { tableId: r.t1.id } });
        expect(tab).toMatchObject({ status: 'OPEN', currency: 'GHS', guestLabel: 'T1' });
        await add(r, tab.id);
        expect((await cash(r, tab.id, '4.00')).status).toBe(200);
    });

    describe('cash for a bill that was already brought', () => {
        async function broughtBill(r) {
            const guest = await eat.user('g');
            const tabId = (await scan(r, guest)).body.tab.id;
            await add(r, tabId, 5);
            expect((await eat.post(r.owner, `/dine-in/tabs/${tabId}/finalize`, {})).status).toBe(200);
            expect(await tabRow(tabId)).toMatchObject({ status: 'FINALIZED' });
            return { guest, tabId };
        }

        test('is taken at the amount the guest was shown, settles the invoice, tells the guest and frees the table', async () => {
            const r = await eat.restaurant();
            const { guest, tabId } = await broughtBill(r);
            // The guest tapped "pay", so the bill is an invoice now.
            const invoice = await invoiceService.createInvoice(db, {
                businessProfileId: r.profile.id, customerId: guest.id, locationId: r.osu.id, tableId: r.t1.id, currency: 'GHS',
                lineItems: [{ description: 'Water', quantity: 5, unitPrice: '4.00' }],
            });
            await invoiceService.sendInvoice(db, { invoiceId: invoice.id, businessProfileId: r.profile.id });
            await db.dineInTab.update({ where: { id: tabId }, data: { invoiceId: invoice.id } });
            // The tax changed after the bill was brought: the guest pays what the bill says.
            await db.businessTaxPreset.create({ data: { businessProfileId: r.profile.id, name: 'VAT', type: 'PERCENTAGE', value: '10', isDefault: true } });
            expect((await cash(r, tabId, '19.99')).body.code).toBe('INSUFFICIENT_CASH');
            const body = { idempotencyKey: `sent-${Date.now()}` };
            const paid = await cash(r, tabId, '50.00', body);
            expect(paid.body).toMatchObject({ success: true, grandTotal: 20, change: 30 });
            const row = await tabRow(tabId);
            expect(row).toMatchObject({ status: 'PAID', invoice: expect.objectContaining({ status: 'PAID', paymentMethod: 'CASH' }) });
            expect(row.grandTotalGhs.toFixed(2)).toBe('20.00');
            expect(eat.io.sent).toContainEqual(expect.objectContaining({ rooms: [`user_${guest.id}`], event: 'dine_in_tab_paid' }));
            // The till asks again: the same answer, in cedis, and no second income.
            expect((await cash(r, tabId, '50.00', body)).body).toMatchObject({ success: true, grandTotal: 20, change: 30, message: 'Duplicate (idempotent)' });
            expect(await db.businessLedgerEntry.count({ where: { businessProfileId: r.profile.id, type: 'INCOME' } })).toBe(1);
            expect((await scan(r, await eat.user('next'))).status).toBe(201);
        });

        test('is refused while a proof waits, when it was already paid directly, and when somebody paid their part', async () => {
            const r = await eat.restaurant();
            const { guest, tabId } = await broughtBill(r);
            const direct = await db.outsidePayment.create({
                data: { kind: 'TABLE', billId: tabId, business: r.profile.id, owner: r.owner.id, payer: guest.id, amount: '20.00', status: 'WAITING' },
            });
            expect(await cash(r, tabId, '20.00')).toMatchObject({ status: 409, body: { code: 'PAYMENT_BEING_CHECKED' } });
            await db.outsidePayment.update({ where: { id: direct.id }, data: { status: 'CONFIRMED', received: '20.00' } });
            expect(await cash(r, tabId, '20.00')).toMatchObject({ status: 409, body: { code: 'ALREADY_PAID' } });
            await db.outsidePayment.delete({ where: { id: direct.id } });

            const bill = await db.sharedBill.create({
                data: { subjectType: 'DINE_IN_TAB', subjectId: tabId, businessProfileId: r.profile.id, ownerId: guest.id, subtotalGhs: '20', totalGhs: '20', paidGhs: '5' },
            });
            expect(await cash(r, tabId, '20.00')).toMatchObject({ status: 409, body: { code: 'SHARED_BILL_PART_PAID' } });
            expect(await tabRow(tabId)).toMatchObject({ status: 'FINALIZED' });
            expect(await db.businessLedgerEntry.count({ where: { businessProfileId: r.profile.id } })).toBe(0);
            await db.sharedBill.update({ where: { id: bill.id }, data: { paidGhs: '0' } });
            expect((await cash(r, tabId, '20.00')).status).toBe(200);
        });
    });

    test('the migration changes the one-bill rule on a database that has the old one, twice over', async () => {
        const r = await eat.restaurant();
        await db.$executeRawUnsafe('DROP INDEX "DineInTab_active_tab_per_table_key"');
        await db.$executeRawUnsafe(`CREATE UNIQUE INDEX "DineInTab_active_tab_per_table_key" ON "DineInTab"("tableId") WHERE "status" <> 'CLOSED' AND "tableId" IS NOT NULL`);
        const row = (status) => db.dineInTab.create({ data: { businessProfileId: r.profile.id, tableId: r.t1.id, locationId: r.osu.id, guestLabel: 'x', currency: 'GHS', status } });
        await row('PAID');
        const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261226100000_eat_tables_and_dishes/migration.sql'), 'utf8');
        const change = sql.slice(sql.indexOf('DROP INDEX'), sql.indexOf('END $$;') + 7).split(/;\s*(?=DO \$\$)/);
        for (let i = 0; i < 2; i += 1) for (const statement of change) await db.$executeRawUnsafe(statement);
        await row('OPEN');
        await row('CANCELLED');
        await expect(row('FINALIZED')).rejects.toThrow();
        await db.$disconnect(); // a fresh connection after the refusal
    });
});
