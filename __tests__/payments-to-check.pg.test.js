'use strict';

/**
 * "Payments to check" on real PostgreSQL through the real routes: the shop's one
 * list, where each customer was told to pay, money given back, a trip or a stay
 * the business calls off, and no bill paid twice.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const HOUR = 60 * 60 * 1000;
const today = () => new Date().toISOString().slice(0, 10);

run('payments to check (PostgreSQL)', () => {
    let db; let app; let refunds; let record;
    let owner; let biz; let ama; let kofi;
    let notices; let seq = 0;
    const key = process.env.ENCRYPTION_KEY;

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
        db = new PrismaClient();
        refunds = require('../services/outsidePayments/refunds');
        record = require('../services/outsidePayments/record');
        const on = { sharedBillsEnabled: true, nativeGhsPurchaseEnabled: true };
        await db.globalSettings.upsert({ where: { id: 1 }, update: on, create: { id: 1, ...on } });
    }, 120000);
    afterAll(async () => {
        // Nothing is left for suites that read every shop.
        await db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await db.globalSettings.updateMany({ data: { sharedBillsEnabled: false, nativeGhsPurchaseEnabled: false } });
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    }, 120000);
    beforeEach(async () => {
        // A notification can finish after its request. Keep each test's deliveries
        // with the app that received the request, even after the next test starts.
        const inbox = [];
        notices = inbox;
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('logger', { info() {}, warn() {}, error() {} });
        app.set('notificationService', { sendNotification: async (n) => { inbox.push(n); return { id: 'n' }; } });
        app.use('/api', require('../middleware/phaseOnePayments'));
        app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
        app.use('/api/reservations', require('../routes/reservationRoutes'));
        ({ owner, biz } = await seedBusiness(db, { owner: { availableBalance: 0 }, businessName: 'Makola Trading' }));
        [ama, kofi] = [await seedUser(db, { availableBalance: 0 }), await seedUser(db, { availableBalance: 0 })];
        await account();
    });

    // ── Seeds ────────────────────────────────────────────────────────────────

    async function account(accountNumber = '0240000001') {
        const shop = require('../services/shopReceipts');
        const method = { channel: 'MOMO', provider: 'MTN MoMo', accountName: 'MAKOLA TRADING', accountNumber };
        const { revision } = await db.$transaction((tx) => shop.configure(tx, owner.id, biz.id, { method }));
        await db.$transaction((tx) => shop.approve(tx, 0, biz.id, revision, true));
        return revision;
    }
    const n = () => { seq += 1; return `${Date.now().toString(36)}${seq}`.toUpperCase(); };
    const invoice = (over = {}) => db.businessInvoice.create({
        data: {
            businessProfileId: biz.id, customerId: ama.id, invoiceRef: `INV-${n()}`, status: 'SENT', currency: 'GHS',
            subtotalGhs: '45.00', billTotalGhs: '45.00', subtotalUsdc: 0, billTotalUsdc: 0, ...over,
        },
    });
    const order = () => db.businessOrder.create({
        data: {
            businessProfileId: biz.id, customerId: ama.id, orderRef: `ORD-${n()}`, title: 'Cloth', status: 'AWAITING_PAYMENT',
            currency: 'GHS', amountGhs: '45.00', paymentMode: 'DIRECT', fulfilment: 'PICKUP',
        },
    });
    // The database refuses two stays of one hotel at the same time, so every stay here has a night of its own.
    let night = 1;
    const stay = (over = {}) => {
        night += 1;
        return db.reservation.create({
            data: {
                reservationRef: `RES-${n()}`, businessProfileId: biz.id, customerId: ama.id, startDatetime: new Date(Date.now() + night * 24 * HOUR),
                endDatetime: new Date(Date.now() + (night + 1) * 24 * HOUR - 60000), amountUsdc: 0, currency: 'GHS', amountGhs: '450.00', status: 'PENDING', ...over,
            },
        });
    };
    const FUFU = () => [['Fufu', '45.00', ama.id]];
    const tab = (over = {}, lines = FUFU()) => db.dineInTab.create({
        data: {
            businessProfileId: biz.id, customerId: ama.id, status: 'FINALIZED', currency: 'GHS', subtotalGhs: '45.00', grandTotalGhs: '45.00', ...over,
            items: { create: lines.map(([name, price, addedBy]) => ({ name, unitPriceGhs: price, lineTotalGhs: price, unitPriceUsdc: 0, lineTotalUsdc: 0, addedBy })) },
        },
    });
    /** A table two people share, with each person's own part. */
    async function shared() {
        const bill = await tab({}, [['Jollof', '30.00', ama.id], ['Banku', '15.00', kofi.id]]);
        await db.dineInTabGuest.create({ data: { dineInTabId: bill.id, userId: kofi.id } });
        await require('../services/sharedBillService').getDineInBill(db, { tabId: bill.id, viewerId: ama.id });
        const shares = await db.sharedBillShare.findMany({ where: { bill: { subjectId: bill.id } } });
        return { bill, mine: shares.find((s) => s.userId === ama.id), theirs: shares.find((s) => s.userId === kofi.id) };
    }
    const trip = async () => {
        const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 8 } });
        return db.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: 'A - B', origin: 'Accra', destination: 'Kumasi',
                departureAt: new Date(Date.now() + 48 * HOUR), fareUsdc: 0, fareGhs: '150.00', availableSeats: 7,
            },
        });
    };
    const seat = async (on, seatId, over = {}) => db.transitBooking.create({
        data: {
            businessProfileId: biz.id, customerId: ama.id, tripId: on.id, status: 'PENDING', pickupAddress: 'Accra', dropoffAddress: 'Kumasi',
            amountUsdc: 0, currency: 'GHS', amountGhs: '150.00', bookingRef: `TRN-${n()}`, expiresAt: new Date(Date.now() + HOUR),
            seats: { create: [{ tripId: on.id, seatId }] }, ...over,
        },
    });
    const staff = async (permissions = []) => {
        const user = await seedUser(db, { availableBalance: 0 });
        await db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: user.id, status: 'ACTIVE', role: 'STAFF', permissions } });
        return user;
    };

    // ── Calls ────────────────────────────────────────────────────────────────

    const token = (user) => jwt.sign({ id: user.id, role: user.role, tokenVersion: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const api = (user, method, path) => request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token(user)}`);
    const call = (user, method, path) => api(user, method, `/external-payments/bills${path}`);
    const at = (kind, bill) => `/${kind}/${bill.id}`;
    const see = async (user, kind, bill) => (await call(user, 'get', at(kind, bill))).body.payment;
    const list = async (user = owner, query = '') => (await call(user, 'get', `/business/${biz.id}${query}`)).body;
    const counts = async (user = owner) => (await call(user, 'get', `/business/${biz.id}/counts`)).body.counts;
    const prove = async (kind, bill, user = ama) => {
        const now = await see(user, kind, bill);
        seq += 1;
        return call(user, 'post', `${at(kind, bill)}/proof/details`).send({
            version: now.version, revision: now.details?.revision, transactionId: String(40000000000 + seq), amount: now.due, readBy: 'TYPED',
        });
    };
    const answer = async (kind, bill, more = {}, user = owner) => {
        const now = await see(user, kind, bill);
        return call(user, 'post', `${at(kind, bill)}/review`).send({ version: now.version, type: 'CONFIRM', received: now.expected, checkedExternally: true, ...more });
    };
    const problem = (kind, bill, reason, more = {}) => answer(kind, bill, { type: 'PROBLEM', reason, received: undefined, checkedExternally: undefined, ...more });
    const paid = async (kind, bill, user = ama) => {
        expect((await prove(kind, bill, user)).status).toBe(200);
        expect((await answer(kind, bill)).body.payment.state).toBe('PAID');
    };
    const giveBack = async (kind, bill, more = {}) => {
        const now = await see(owner, kind, bill);
        return call(owner, 'post', `${at(kind, bill)}/refund/sent`).send({ version: now.version, ...more });
    };
    const says = async (what, kind, bill, user = ama) => {
        const now = await see(ama, kind, bill);
        return call(user, 'post', `${at(kind, bill)}/refund/${what}`).send({ version: now.version });
    };
    const books = async () => (await db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id }, orderBy: { createdAt: 'asc' } }))
        .map((e) => [e.type, e.category, e.amountGhs.toFixed(2)]);
    const until = async (test) => { for (let i = 0; i < 100 && !(await test()); i += 1) await new Promise((r) => { setTimeout(r, 30); }); };

    // ── The list ─────────────────────────────────────────────────────────────

    test('one list of every kind of bill: what waits, what was answered and by whom', async () => {
        const { theirs } = await shared();
        const [inv, ord, room, coach, whole] = [await invoice(), await order(), await stay(), await seat(await trip(), '1A'), await tab()];
        for (const [kind, bill, user] of [['INVOICE', inv], ['ORDER', ord], ['STAY', room], ['SEAT', coach], ['TABLE', whole], ['TABLE_SHARE', theirs, kofi]]) {
            expect((await prove(kind, bill, user)).status).toBe(200);
        }
        expect(await counts()).toEqual({ waiting: 6, refundsOwed: 0 });
        const first = await list(owner, '?status=WAITING');
        expect(first).toMatchObject({ more: false, counts: { waiting: 6, refundsOwed: 0 } });
        // The longest waiting first; the other way round when asked.
        const kinds = ['INVOICE', 'ORDER', 'STAY', 'SEAT', 'TABLE', 'TABLE_SHARE'];
        expect(first.payments.map((p) => p.kind)).toEqual(kinds);
        expect((await list(owner, '?status=WAITING&sort=newest')).payments.map((p) => p.kind)).toEqual([...kinds].reverse());
        expect(first.payments[0]).toMatchObject({
            id: inv.id, reference: inv.invoiceRef, title: 'Invoice', state: 'WAITING', amount: '45.00', expected: '45.00', next: ['CONFIRM', 'PROBLEM'],
            customer: { id: ama.id, username: ama.username },
            attempts: [{
                proof: 'DETAILS', method: 'MOMO', amount: '45.00', reviewedBy: null,
                paidTo: { accountName: 'MAKOLA TRADING', accountNumber: '0240000001', provider: 'MTN MoMo', inUse: true },
            }],
        });
        expect(first.payments[5]).toMatchObject({ customer: { id: kofi.id }, amount: '15.00' });

        const clerk = await staff(['invoices.manage']);
        await db.user.update({ where: { id: clerk.id }, data: { displayName: 'Esi Mensah' } });
        expect((await answer('INVOICE', inv, {}, clerk)).status).toBe(200);
        // The next person to answer the same payment hears who did.
        const late = await call(owner, 'post', `${at('INVOICE', inv)}/review`).send({ version: 1, type: 'CONFIRM', received: '45.00', checkedExternally: true });
        expect(late.body).toMatchObject({ already: true, payment: { state: 'PAID', attempts: [{ reviewedBy: { id: clerk.id, name: 'Esi Mensah' } }] } });
        const other = await call(owner, 'post', `${at('INVOICE', inv)}/review`).send({ version: 1, type: 'PROBLEM', reason: 'NOT_RECEIVED' });
        expect(other).toMatchObject({ status: 409, body: { code: 'ALREADY_PAID' } });
        const answered = await list(owner, '?status=ANSWERED&sort=newest');
        expect(answered.payments.map((p) => [p.kind, p.attempts[0].reviewedBy.name])).toEqual([['INVOICE', 'Esi Mensah']]);
        expect(await counts()).toEqual({ waiting: 5, refundsOwed: 0 });
        // The customer is not told who at the shop it was.
        expect(JSON.stringify(await see(ama, 'INVOICE', inv))).not.toMatch(/Esi|reviewedBy/);
    });

    test('staff see the bills their rights are for, and the same number in the count', async () => {
        const room = await stay();
        const roomBill = await tab({ reservationId: room.id });
        const table = await tab();
        const inv = await invoice();
        const kindOf = new Map([[room, 'STAY'], [roomBill, 'TABLE'], [table, 'TABLE'], [inv, 'INVOICE']]);
        for (const [bill, kind] of kindOf) expect((await prove(kind, bill)).status).toBe(200);
        for (const [rights, bills] of [
            [['reservations.manage'], [room]], [['hotel.folio.settle'], [roomBill]], [['orders.manage'], [table]], [['invoices.manage', 'orders.manage'], [inv, table]],
        ]) {
            const person = await staff(rights);
            expect((await list(person)).payments.map((p) => p.id).sort()).toEqual(bills.map((b) => b.id).sort());
            expect(await counts(person)).toEqual({ waiting: bills.length, refundsOwed: 0 });
            // Whatever is listed can be opened.
            for (const bill of bills) expect((await see(person, kindOf.get(bill), bill)).role).toBe('BUSINESS');
        }
        const nobody = await staff();
        for (const path of [`/business/${biz.id}`, `/business/${biz.id}/counts`]) {
            for (const user of [nobody, kofi]) expect((await call(user, 'get', path)).status).toBe(404);
        }
        expect((await call(owner, 'get', `/business/${biz.id}?status=EVERYTHING`)).status).toBe(400);
        // A page of bills asks for the payments of the bills it shows, and gets no other one.
        const idsOf = (payments) => payments.map((p) => p.id);
        expect(idsOf((await list(owner, `?kind=TABLE&ids=${table.id},${inv.id},unknown`)).payments)).toEqual([table.id]);
        expect(idsOf((await list(owner, `?kind=TABLE&ids=${table.id}&status=ANSWERED`)).payments)).toEqual([]);
        expect(idsOf((await list(await staff(['orders.manage']), `?kind=TABLE&ids=${table.id},${roomBill.id}`)).payments)).toEqual([table.id]);
        for (const query of ['?kind=TABLE', `?ids=${table.id}`, '?kind=CAR&ids=1', `?kind=SEAT&ids=${Array(31).fill('a').join(',')}`]) {
            expect((await call(owner, 'get', `/business/${biz.id}${query}`)).status).toBe(400);
        }
    });

    test('where the customer was told to pay stays readable after the account changes and after it is removed', async () => {
        const [first, second] = [await invoice(), await invoice()];
        await prove('INVOICE', first);
        await account('0240000002');
        await prove('INVOICE', second);
        const paidTo = async (user, bill) => (await see(user, 'INVOICE', bill)).attempts[0].paidTo;
        for (const user of [owner, ama]) {
            expect(await paidTo(user, first)).toMatchObject({ channel: 'MOMO', provider: 'MTN MoMo', accountName: 'MAKOLA TRADING', accountNumber: '0240000001', inUse: false });
            expect(await paidTo(user, second)).toMatchObject({ accountNumber: '0240000002', inUse: true });
        }
        await require('../services/receivingAccount').removeAccount(db, { userId: owner.id, business: biz.id });
        expect(await paidTo(owner, first)).toMatchObject({ accountNumber: '0240000001', inUse: false });
        expect(await paidTo(owner, second)).toMatchObject({ accountNumber: '0240000002', inUse: false });
        expect((await call(kofi, 'get', at('INVOICE', first))).status).toBe(404);
        const kept = await db.shopReceivingAccountVersion.findMany({ where: { business: biz.id } });
        expect(kept.length).toBeGreaterThanOrEqual(2);
        expect(JSON.stringify(kept)).not.toMatch(/0240000001|MAKOLA/);
    });

    // ── Money given back ─────────────────────────────────────────────────────

    test('a part goes back, then the rest: how, when and the reference, and the customer says it came', async () => {
        const bill = await invoice();
        await paid('INVOICE', bill);
        expect(await see(owner, 'INVOICE', bill)).toMatchObject({ next: ['GIVE_BACK'], canGiveBack: '45.00', refund: null });
        expect((await giveBack('INVOICE', bill)).body.code).toBe('AMOUNT_NEEDED');
        expect((await giveBack('INVOICE', bill, { amount: '45.01' })).body.code).toBe('TOO_MUCH_BACK');
        expect((await giveBack('INVOICE', bill, { amount: '5', sentOn: '2999-01-01' })).body.code).toBe('DAY_IN_FUTURE');
        expect((await giveBack('INVOICE', bill, { amount: '0' })).status).toBe(400);
        for (const [user, status] of [[ama, 403], [kofi, 404]]) {
            expect((await call(user, 'post', `${at('INVOICE', bill)}/refund/sent`).send({ version: 2, amount: '5' })).status).toBe(status);
        }
        expect(await db.outsidePaymentRefund.count({ where: { business: biz.id } })).toBe(0);

        const sent = await giveBack('INVOICE', bill, { amount: '10', method: 'BANK', sentOn: today(), reference: 'FT-9' });
        expect(sent.body.payment).toMatchObject({ state: 'PAID', canGiveBack: '35.00', refund: { state: 'SENT', amount: '10.00' } });
        expect(sent.body.payment.refund.sent).toEqual([expect.objectContaining({ amount: '10.00', method: 'BANK', reference: 'FT-9', state: 'SENT' })]);
        expect(sent.body.payment.refund.sent[0].sentOn.slice(0, 10)).toBe(today());
        expect(await see(ama, 'INVOICE', bill)).toMatchObject({ state: 'PAID', next: ['REFUND_RECEIVED', 'REFUND_MISSING'], refund: { amount: '10.00', sent: [{ reference: 'FT-9' }] } });
        expect((await db.outsidePaymentRefund.findFirst({ where: { business: biz.id } })).reference).toMatch(/^enc:v1:/);
        expect((await says('received', 'INVOICE', bill)).body.payment).toMatchObject({ state: 'PAID', refund: { state: 'RECEIVED' }, next: [] });
        expect(await books()).toEqual([['INCOME', 'INVOICE', '45.00'], ['REFUND', 'CUSTOMER_REFUND', '-10.00']]);

        // The same page twice: the second one is out of date and sends nothing.
        const now = await see(owner, 'INVOICE', bill);
        const both = await Promise.all([1, 2].map(() => call(owner, 'post', `${at('INVOICE', bill)}/refund/sent`).send({ version: now.version, amount: '35.00', method: 'MOMO' })));
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(both.find((r) => r.status === 200).body.payment).toMatchObject({ state: 'REFUND', canGiveBack: '0.00', refund: { state: 'SENT', amount: '45.00' } });
        expect((await says('received', 'INVOICE', bill)).body.payment.state).toBe('REFUNDED');
        expect((await books()).at(-1)).toEqual(['REFUND', 'CUSTOMER_REFUND', '-35.00']);
        expect((await giveBack('INVOICE', bill, { amount: '1' })).body.code).toBe('TOO_MUCH_BACK');
        expect((await list(owner, '?status=REFUND')).payments).toHaveLength(1);

        await until(() => notices.filter((x) => x.userId === ama.id).length >= 3);
        expect(notices.filter((x) => x.userId === ama.id).map((x) => x.body).join(' ')).toMatch(/on its way back/);
        expect(JSON.stringify(notices)).not.toMatch(/FT-9|45\.00|10\.00/);
    });

    test('it did not arrive: the shop owes it again, its book is put right, and both can ask Azaman at once', async () => {
        const bill = await stay();
        await paid('STAY', bill);
        await giveBack('STAY', bill, { amount: '100', method: 'MOMO' });
        expect((await says('missing', 'STAY', bill, kofi)).status).toBe(404);
        const lost = await says('missing', 'STAY', bill);
        expect(lost.body.payment).toMatchObject({ state: 'PAID', refund: { state: 'OWED', amount: '100.00', missing: true }, next: ['REFUND_RECEIVED', 'ASK_AZAMAN'] });
        expect((await says('missing', 'STAY', bill)).body.code).toBe('NOTHING_SENT');
        expect(await counts()).toEqual({ waiting: 0, refundsOwed: 1 });
        // Nothing is wiped from the book: the entry is taken back with one of its own.
        const before = [['INCOME', 'ROOM', '450.00'], ['REFUND', 'CUSTOMER_REFUND', '-100.00'], ['REFUND', 'CUSTOMER_REFUND', '100.00']];
        expect(await books()).toEqual(before);
        expect(await see(owner, 'STAY', bill)).toMatchObject({ next: ['REFUND_SENT'], askAzaman: { now: true } });
        const told = () => db.businessNotification.count({ where: { businessProfileId: biz.id, title: 'Money did not arrive' } });
        await until(told);
        expect(await told()).toBe(1);

        expect((await giveBack('STAY', bill, { method: 'CASH' })).body.payment.refund).toMatchObject({ state: 'SENT', amount: '100.00' });
        expect((await says('received', 'STAY', bill)).body.payment.refund.state).toBe('RECEIVED');
        expect(await books()).toEqual([...before, ['REFUND', 'CUSTOMER_REFUND', '-100.00']]);
        expect((await db.reservation.findUnique({ where: { id: bill.id } })).status).toBe('CONFIRMED');
    });

    test('a payment the shop wrote down itself can go back too, and is then not undone', async () => {
        const bill = await invoice();
        const byHand = require('../services/invoiceOutsidePaymentService');
        const actor = { id: owner.id, name: 'x', ip: null };
        await byHand.markPaid(db, { invoiceId: bill.id, businessProfileId: biz.id, method: 'CASH', actor });
        expect(await see(owner, 'INVOICE', bill)).toMatchObject({ version: 0, attempts: [], direct: { method: 'CASH' }, next: ['GIVE_BACK'], canGiveBack: '45.00' });
        expect((await giveBack('INVOICE', bill, { amount: '45.00', method: 'CASH', sentOn: today() })).body.payment.state).toBe('REFUND');
        await expect(byHand.undoMarkPaid(db, { invoiceId: bill.id, businessProfileId: biz.id, note: 'By mistake', actor })).rejects.toMatchObject({ status: 409 });
        expect((await says('received', 'INVOICE', bill)).body.payment.state).toBe('REFUNDED');
        expect((await books()).at(-1)).toEqual(['REFUND', 'CUSTOMER_REFUND', '-45.00']);
    });

    // ── The business calls it off ────────────────────────────────────────────

    test('a cancelled trip: everyone who paid the operator directly is owed their money', async () => {
        const on = await trip();
        const [mine, theirs, waiting, unpaid] = [
            await seat(on, '1A'), await seat(on, '1B', { customerId: kofi.id }), await seat(on, '2A'), await seat(on, '2B', { customerId: kofi.id }),
        ];
        await seat(on, '3A', { customerId: null, status: 'CONFIRMED', metadata: { channel: 'COUNTER', paidBy: 'CASH' } });
        await paid('SEAT', mine);
        await paid('SEAT', theirs, kofi);
        await prove('SEAT', waiting);
        await until(() => notices.length >= 5);
        notices.length = 0;
        const cancel = () => api(owner, 'post', `/business-os/transit/trips/${on.id}/cancel`).send({});
        const done = await cancel();
        expect(done.status).toBe(200);
        expect(done.body.summary).toMatchObject({ counterCashToRefund: 1, toGiveBack: { payments: 2, amountGhs: '300.00' } });
        expect(done.body.message).toMatch(/You have to give back GH₵ 300\.00/);
        expect(JSON.stringify(done.body)).not.toMatch(/CANCELLED_OWED|enc:v1/);
        expect((await db.transitBooking.findMany({ where: { tripId: on.id } })).map((b) => b.status)).toEqual(Array(5).fill('CANCELLED'));
        for (const [user, bill] of [[ama, mine], [kofi, theirs]]) {
            expect(await see(user, 'SEAT', bill)).toMatchObject({ state: 'REFUND', refund: { state: 'OWED', amount: '150.00' }, next: ['REFUND_RECEIVED'] });
        }
        const open = (await refunds.openRefunds(db)).refunds.filter((r) => r.business.id === biz.id);
        expect(open.map((r) => r.amount)).toEqual(['150.00', '150.00']);
        // A proof still to be checked: the money, if it came, goes back.
        expect(await see(owner, 'SEAT', waiting)).toMatchObject({ state: 'WAITING', then: ['REFUND'] });
        const told = (bill) => notices.filter((x) => [x.actionPayload.billId, x.actionPayload.bookingId].includes(bill.id)).map((x) => x.body);
        expect(told(mine)).toEqual([expect.stringMatching(/cancelled and has to give back what you paid/)]);
        expect(told(unpaid)).toEqual([expect.stringMatching(/was cancelled by the operator\.$/)]);
        expect((await answer('SEAT', waiting, { then: 'REFUND' })).body.payment).toMatchObject({ state: 'REFUND', refund: { state: 'OWED' } });
        expect(await counts()).toEqual({ waiting: 0, refundsOwed: 3 });
        // Again changes nothing.
        expect((await cancel()).body.summary.toGiveBack).toEqual({ payments: 0, amountGhs: '0.00' });
        expect(await counts()).toEqual({ waiting: 0, refundsOwed: 3 });

        expect((await giveBack('SEAT', mine, { method: 'MOMO', sentOn: today() })).body.payment.refund).toMatchObject({ state: 'SENT', amount: '150.00' });
        expect((await says('received', 'SEAT', mine)).body.payment.state).toBe('REFUNDED');
        expect(await books()).toEqual([['INCOME', 'TRANSIT', '150.00'], ['INCOME', 'TRANSIT', '150.00'], ['REFUND', 'CUSTOMER_REFUND', '-150.00']]);
    });

    test('a declined stay that was paid directly is owed back, and the guest is told so', async () => {
        const [bill, asked, unpaid] = [await stay(), await stay(), await stay()];
        await paid('STAY', bill);
        await prove('STAY', asked);
        notices.length = 0;
        for (const one of [bill, asked, unpaid]) expect((await api(owner, 'patch', `/reservations/${one.id}/decline`).send({ reason: 'Water damage' })).status).toBe(200);
        expect(await see(ama, 'STAY', bill)).toMatchObject({ state: 'REFUND', refund: { state: 'OWED', amount: '450.00' } });
        const said = notices.filter((x) => x.title === 'Your stay was cancelled').map((x) => x.body);
        expect(said[0]).toMatch(/^Makola Trading cancelled .*They have to give back the GH₵ 450\.00 you paid them directly\./);
        expect(said[1]).toMatch(/They still have to answer the proof of payment you sent\./);
        // Never accepted and never paid: a request turned down, not a stay cancelled.
        expect(said).toHaveLength(2);
        const turnedDown = notices.filter((x) => x.title === 'Your request was declined');
        expect(turnedDown).toEqual([expect.objectContaining({ userId: ama.id, body: expect.stringMatching(/Nothing was charged\. Reason: Water damage$/) })]);
        expect(turnedDown[0].actionPayload).toMatchObject({ route: '/bookings?tab=reservations', reservationId: unpaid.id });
    });

    // ── Never paid twice ─────────────────────────────────────────────────────

    /** Every way from an Azaman balance, straight at the service, past the phase-one stop. */
    const booking = (bookingType, amountGhs) => (bill) => db.$transaction((tx) => require('../services/bookingEscrowService')._createBookingEscrowTx(tx, {
        bookingType, bookingId: bill.id, payerId: ama.id, payeeId: owner.id, businessProfileId: biz.id,
        currency: 'GHS', amountGhs, feeGhs: '0.00', expiresAt: new Date(Date.now() + HOUR),
    }));
    const fromBalance = {
        ORDER: (bill) => require('../services/ghsStoreEscrowService').createGhsEscrowForOrder(db, { orderId: bill.id, customerId: ama.id }),
        STAY: booking('RESERVATION', '450.00'),
        SEAT: booking('TRANSIT', '150.00'),
        TABLE: (bill) => new (require('../services/marketplace/dineInService'))(db).confirmAndPay(bill.id, ama.id),
        TABLE_SHARE: (bill, tabId) => require('../services/sharedBillService').payShare(db, { shareId: bill.id, tabId, payerId: ama.id }),
    };
    const seedOf = { ORDER: order, STAY: () => stay(), SEAT: async () => seat(await trip(), '1A'), TABLE: () => tab() };

    test.each(['ORDER', 'STAY', 'SEAT', 'TABLE'])('%s: a direct payment that waits, or came, stops one from the balance', async (kind) => {
        const bill = await seedOf[kind]();
        await prove(kind, bill);
        await expect(fromBalance[kind](bill)).rejects.toMatchObject({ status: 409, code: 'PAYMENT_BEING_CHECKED' });
        await problem(kind, bill, 'LESS', { received: '10.00' });
        await expect(fromBalance[kind](bill)).rejects.toMatchObject({ status: 409, code: 'PART_PAID_DIRECTLY' });
        await prove(kind, bill);
        expect((await answer(kind, bill)).body.payment.state).toBe('PAID');
        await expect(fromBalance[kind](bill)).rejects.toBeTruthy();
        expect(await db.smartEscrow.count({ where: { payerId: ama.id } })).toBe(0);
        expect(await db.transactionHistory.count({ where: { userId: ama.id } })).toBe(0);
    });

    test.each(['ORDER', 'STAY', 'SEAT'])('%s: paid in Azaman takes no proof, and of both at once only one gets through', async (kind) => {
        const first = await seedOf[kind]();
        await fromBalance[kind](first);
        const send = (bill, body) => call(ama, 'post', `${at(kind, bill)}/proof/details`).send({ version: 0, transactionId: '12345678901', readBy: 'TYPED', ...body });
        expect(await see(ama, kind, first)).toMatchObject({ blocked: { code: 'PAID_IN_AZAMAN' }, details: null });
        expect(await send(first, { revision: 'x', amount: '45.00' })).toMatchObject({ status: 409, body: { code: 'PAID_IN_AZAMAN' } });

        const second = await seedOf[kind]();
        const { details, due } = await see(ama, kind, second);
        const [sent, escrow] = await Promise.all([
            send(second, { revision: details.revision, amount: due }).then((r) => r.status === 200),
            fromBalance[kind](second).then(() => true, () => false),
        ]);
        expect([sent, escrow].filter(Boolean)).toHaveLength(1);
    });

    test('parts of a table: neither the part, the rest nor the whole bill is paid from a balance beside a direct payment', async () => {
        const bills = require('../services/sharedBillService');
        const { bill, mine, theirs } = await shared();
        const both = { where: { id: { in: [ama.id, kofi.id] } } };
        await db.user.updateMany({ ...both, data: { nativeGhsBalance: '500.00' } });
        await prove('TABLE_SHARE', mine);
        await expect(fromBalance.TABLE_SHARE(mine, bill.id)).rejects.toMatchObject({ status: 409, code: 'PAYMENT_BEING_CHECKED' });
        await expect(bills.payRest(db, { tabId: bill.id, payerId: kofi.id })).rejects.toMatchObject({ status: 409, code: 'PAYMENT_BEING_CHECKED' });
        await expect(fromBalance.TABLE(bill)).rejects.toMatchObject({ status: 409, code: 'PAID_BY_SHARES' });
        await answer('TABLE_SHARE', mine);
        await expect(fromBalance.TABLE(bill)).rejects.toMatchObject({ code: 'SHARED_BILL_PART_PAID' });
        expect((await db.sharedBillShare.findUnique({ where: { id: theirs.id } })).status).toBe('UNPAID');

        // The host pays the whole bill directly: nobody's part is taken from a balance.
        const second = await shared();
        await prove('TABLE', second.bill);
        await expect(fromBalance.TABLE_SHARE(second.mine, second.bill.id)).rejects.toMatchObject({ status: 409, code: 'PAYMENT_BEING_CHECKED' });
        expect((await db.user.findMany(both)).map((u) => Number(u.nativeGhsBalance))).toEqual([500, 500]);
    });

    test('a bill the business wrote down as paid stops a balance too', async () => {
        const room = await stay({ status: 'CONFIRMED', metadata: { directPayment: { method: 'CASH', at: new Date().toISOString() } } });
        await expect(fromBalance.STAY(room)).rejects.toMatchObject({ status: 409, code: 'ALREADY_PAID' });
        const coach = await seat(await trip(), '1A', { status: 'CONFIRMED', metadata: { paidBy: 'CASH' } });
        await expect(fromBalance.SEAT(coach)).rejects.toMatchObject({ status: 409, code: 'ALREADY_PAID' });
        // A cedi invoice has no way to be paid from a balance today; the rule stands ready.
        const inv = await invoice();
        await prove('INVOICE', inv);
        await expect(record.refuseSecondPayment(db, 'INVOICE', inv.id)).rejects.toMatchObject({ code: 'PAYMENT_BEING_CHECKED' });
    });

    // ── The notice opens the payment ─────────────────────────────────────────

    test('the notices say which payment they are about, for either side', async () => {
        const bill = await stay();
        await prove('STAY', bill);
        const rows = () => db.businessNotification.findMany({ where: { businessProfileId: biz.id } });
        await until(async () => notices.length && (await rows()).length);
        expect(notices).toEqual([expect.objectContaining({
            userId: owner.id, title: 'Payment to check',
            actionPayload: { route: '/business/notifications', type: 'OUTSIDE_PAYMENT', side: 'BUSINESS', businessId: biz.id, kind: 'STAY', billId: bill.id, state: 'WAITING' },
        })]);
        expect(await rows()).toEqual([expect.objectContaining({
            type: 'PAYMENT_TO_CHECK', title: 'Payment to check', isRead: false, metadata: expect.objectContaining({ kind: 'STAY', billId: bill.id, reference: bill.reservationRef }),
        })]);
        notices.length = 0;
        await answer('STAY', bill);
        await until(() => notices.length);
        expect(notices[0]).toMatchObject({ userId: ama.id, actionPayload: { side: 'PAYER', kind: 'STAY', billId: bill.id, state: 'PAID' } });
    });
});
