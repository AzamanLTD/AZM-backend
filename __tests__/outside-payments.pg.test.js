'use strict';

/**
 * Paying a business outside Azaman, on real PostgreSQL through the real routes:
 * every kind of bill, proof with and without a picture, the shop's answers, who
 * may give them, and the older shop-order routes beside it.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const sharp = require('sharp');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');
const { installPaymentHistory, removePaymentHistory } = require('./helpers/paymentHistoryDatabase');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

run('paying a business outside Azaman (PostgreSQL)', () => {
    let db; let app; let payments; let store; let picture;
    let owner; let biz; let branch; let customer; let other;
    let notices; let emitted;
    let seq = 0;
    const key = process.env.ENCRYPTION_KEY;

    // Every test has its own business and people, so only the tables it counts in are emptied.
    const clear = () => db.$executeRawUnsafe(
        'TRUNCATE TABLE "OutsidePayment", "ShopReceipt", "ShopPaymentActivity", "ShopReceivingAccount", "BusinessLedgerEntry", "SharedBill" CASCADE');

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
        db = new PrismaClient();
        await installPaymentHistory(db);
        payments = require('../services/outsidePayments');
        store = require('../services/externalPaymentStore');
        picture = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'red' } }).png().toBuffer();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('notificationService', { sendNotification: async (n) => { notices.push(n); return { id: 'n' }; } });
        const io = { to: (room) => ({ to: (r2) => io.to(`${room},${r2}`), emit: (event, payload) => emitted.push({ room, event, payload }) }) };
        app.set('socketio', io);
        require('../src/sockets/liveChannels').setLiveIO(io);
        app.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        app.use('/api', require('../middleware/testingBusinessMoney').testingBusinessMoney());
        app.use('/api', require('../middleware/phaseOnePayments'));
        app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
    }, 120000);
    afterAll(async () => {
        require('../src/sockets/liveChannels').setLiveIO(null);
        // Nothing is left for suites that read every shop.
        await db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await db.globalSettings.updateMany({ data: { sharedBillsEnabled: false } });
        await removePaymentHistory(db);
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    }, 120000);
    beforeEach(async () => {
        await clear();
        notices = []; emitted = [];
        const seeded = await seedBusiness(db, { owner: { availableBalance: 0 }, businessName: 'Makola Trading' });
        owner = seeded.owner;
        biz = seeded.biz;
        branch = await db.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Makola', address: 'Accra' } });
        customer = await seedUser(db, { availableBalance: 0 });
        other = await seedUser(db, { availableBalance: 0 });
        await account();
    });

    // ── Seeds ────────────────────────────────────────────────────────────────

    /** Approve a receiving account, as Azaman does. */
    async function account(details = {}, business = biz, ownerId = owner.id) {
        const shop = require('../services/shopReceipts');
        const method = { channel: 'MOMO', provider: 'MTN MoMo', accountName: 'MAKOLA TRADING', accountNumber: '0240000001', ...details };
        const { revision } = await db.$transaction((tx) => shop.configure(tx, ownerId, business.id, { method }));
        await db.$transaction((tx) => shop.approve(tx, 0, business.id, revision, true));
        return revision;
    }
    const n = () => { seq += 1; return `${Date.now().toString(36)}${seq}`.toUpperCase(); };
    const invoice = (over = {}) => db.businessInvoice.create({
        data: {
            businessProfileId: biz.id, customerId: customer.id, invoiceRef: `INV-${n()}`, status: 'SENT', currency: 'GHS',
            subtotalGhs: '45.00', billTotalGhs: '45.00', subtotalUsdc: 0, billTotalUsdc: 0, ...over,
        },
    });
    const order = (over = {}) => db.businessOrder.create({
        data: {
            businessProfileId: biz.id, customerId: customer.id, orderRef: `ORD-${n()}`, title: 'Cloth', status: 'AWAITING_PAYMENT',
            currency: 'GHS', amountGhs: '45.00', paymentMode: 'DIRECT', fulfilment: 'PICKUP', ...over,
        },
    });
    const tab = (over = {}, lines = [['Jollof', '30.00', customer.id], ['Sobolo', '10.00', customer.id]]) => db.dineInTab.create({
        data: {
            businessProfileId: biz.id, customerId: customer.id, status: 'FINALIZED', currency: 'GHS', subtotalGhs: '40.00', grandTotalGhs: '40.00', ...over,
            items: { create: lines.map(([name, price, addedBy]) => ({ name, unitPriceGhs: price, lineTotalGhs: price, unitPriceUsdc: 0, lineTotalUsdc: 0, addedBy })) },
        },
    });
    const stay = (over = {}) => db.reservation.create({
        data: {
            reservationRef: `RES-${n()}`, businessProfileId: biz.id, customerId: customer.id, startDatetime: new Date(Date.now() + 48 * HOUR),
            endDatetime: new Date(Date.now() + 72 * HOUR), amountUsdc: 0, currency: 'GHS', amountGhs: '450.00', status: 'PENDING', ...over,
        },
    });
    const seat = async (over = {}) => {
        const vehicle = await db.transitVehicle.create({ data: { businessProfileId: biz.id, type: 'BUS', capacity: 8 } });
        const trip = await db.transitTrip.create({
            data: {
                businessProfileId: biz.id, vehicleId: vehicle.id, routeName: 'A - B', origin: 'Accra', destination: 'Kumasi',
                departureAt: new Date(Date.now() + 48 * HOUR), fareUsdc: 0, fareGhs: '150.00', availableSeats: 7,
            },
        });
        return db.transitBooking.create({
            data: {
                businessProfileId: biz.id, customerId: customer.id, tripId: trip.id, status: 'PENDING', pickupAddress: 'Accra', dropoffAddress: 'Kumasi',
                amountUsdc: 0, currency: 'GHS', amountGhs: '150.00', bookingRef: `TRN-${n()}`, expiresAt: new Date(Date.now() + HOUR),
                seats: { create: [{ tripId: trip.id, seatId: '1A' }] }, ...over,
            },
        });
    };
    const staff = async (permissions = [], grant = null) => {
        const user = await seedUser(db, { availableBalance: 0 });
        const job = await db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: user.id, status: 'ACTIVE', role: 'STAFF', permissions } });
        if (grant) await db.shopReceiptGrant.create({ data: { outlet: grant, employee: job.id, owner: owner.id, holder: user.id } });
        return { ...user, job };
    };

    // ── Calls ────────────────────────────────────────────────────────────────

    const token = (user) => jwt.sign({ id: user.id, role: user.role, tokenVersion: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const call = (user, method, path, headers = {}) => request(app)[method](`/api/external-payments${path}`).set('Authorization', `Bearer ${token(user)}`).set(headers);
    const at = (kind, bill) => `/bills/${kind}/${bill.id}`;
    const see = async (user, kind, bill) => (await call(user, 'get', at(kind, bill))).body.payment;
    const DETAILS = { transactionId: '40012345678', amount: '45.00', network: 'MTN', readBy: 'MESSAGE_TEXT' };
    const prove = async (kind, bill, more = {}, user = customer) => {
        const now = await see(user, kind, bill);
        return call(user, 'post', `${at(kind, bill)}/proof/details`).send({
            version: now.version, revision: now.details?.revision, ...DETAILS, amount: now.due, ...more,
        });
    };
    const answer = async (kind, bill, more = {}, user = owner, headers = {}) => {
        const now = (await call(user, 'get', at(kind, bill), headers)).body.payment;
        return call(user, 'post', `${at(kind, bill)}/review`, headers).send({
            version: now?.version ?? 1, type: 'CONFIRM', received: now?.expected ?? '45.00', checkedExternally: true, ...more,
        });
    };
    const problem = (kind, bill, reason, more = {}) => answer(kind, bill, { type: 'PROBLEM', reason, received: undefined, checkedExternally: undefined, ...more });
    const books = (where = {}) => db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id, ...where }, orderBy: { createdAt: 'asc' } });
    const until = async (test) => { for (let i = 0; i < 100 && !test(); i += 1) await new Promise((r) => { setTimeout(r, 30); }); };

    // ── Seeing and proving ───────────────────────────────────────────────────

    test('an invoice from first look to paid: the account, proof without a picture, one income line', async () => {
        const bill = await invoice();
        const first = await see(customer, 'INVOICE', bill);
        expect(first).toMatchObject({
            kind: 'INVOICE', id: bill.id, reference: bill.invoiceRef, role: 'PAYER', state: 'TO_PAY', version: 0,
            currency: 'GHS', amount: '45.00', due: '45.00', received: '0.00', test: false, notice: null, payAtBusiness: false, blocked: null,
            details: { channel: 'MOMO', provider: 'MTN MoMo', accountName: 'MAKOLA TRADING', accountNumber: '0240000001' },
            next: ['SEND_PROOF'], attemptsLeft: 5, attempts: [],
        });
        expect(first.business).toEqual({ id: biz.id, bizId: biz.bizId, name: 'Makola Trading', logoUrl: null, accentColor: null });
        await db.businessProfile.update({ where: { id: biz.id }, data: { adAccentColor: '#14513F' } });
        expect((await see(customer, 'INVOICE', bill)).business.accentColor).toBe('#14513F');
        await db.businessProfile.update({ where: { id: biz.id }, data: { brandAccentColor: '#7A1F2B' } });
        const sent = await prove('INVOICE', bill, { receiverName: 'MAKOLA T', receiverNumber: '024****001', paidAt: null });
        expect(sent.status).toBe(200);
        expect(sent.body.payment.business.accentColor).toBe('#7A1F2B');
        expect(sent.body.payment).toMatchObject({ state: 'WAITING', version: 1, details: null, next: [], nudge: { left: 2 } });
        expect(sent.body.payment.attempts[0]).toMatchObject({
            number: 1, proof: 'DETAILS', transactionId: '40012345678', amount: '45.00', receiverName: 'MAKOLA T', receiverNumber: '024****001',
            paidAt: null, network: 'MTN', readBy: 'MESSAGE_TEXT', typed: [], incomplete: false, missing: [], pictures: [], problem: null,
        });
        expect((await db.businessInvoice.findUnique({ where: { id: bill.id } })).status).toBe('SENT');

        const theirs = await see(owner, 'INVOICE', bill);
        expect(theirs).toMatchObject({ role: 'BUSINESS', state: 'WAITING', expected: '45.00', next: ['CONFIRM', 'PROBLEM'], customer: { id: customer.id } });
        expect(theirs.customerWord).toMatch(/Check your own account/);
        expect(theirs.attempts[0]).toMatchObject({ proof: 'DETAILS', amountDiffers: false, usedBefore: [] });
        expect(theirs).not.toHaveProperty('details');

        const done = await answer('INVOICE', bill);
        expect(done.body.payment).toMatchObject({ state: 'PAID', due: '0.00', received: '45.00' });
        expect(await db.businessInvoice.findUnique({ where: { id: bill.id } })).toMatchObject({ status: 'PAID', paymentMethod: 'MOMO', payTxHash: null });
        const [entry, ...more] = await books();
        expect(more).toEqual([]);
        expect(entry).toMatchObject({ type: 'INCOME', currency: 'GHS', amount: null, sourceId: bill.id, metadata: { paidOutsideAzaman: true, paymentMethod: 'MOMO' } });
        expect(entry.amountGhs.toFixed(2)).toBe('45.00');
        expect(await see(customer, 'INVOICE', bill)).toMatchObject({ state: 'PAID', due: '0.00', next: [], details: null });

        await until(() => notices.length >= 2 && emitted.some((e) => e.event === 'invoice_paid'));
        expect(notices.map((x) => x.userId)).toEqual([owner.id, customer.id]);
        expect(JSON.stringify(notices)).not.toMatch(/45\.00|40012345678|0240000001/);
        expect(emitted.filter((e) => e.event === 'outside_payment_updated').map((e) => e.payload.state)).toEqual(['WAITING', 'PAID']);
        const { history } = (await call(owner, 'get', `${at('INVOICE', bill)}/history`)).body;
        expect(history.map((h) => h.action)).toEqual(['ISSUED', 'DETAILS_SHOWN', 'PROOF_SENT', 'CONFIRMED']);
        expect((await call(customer, 'get', `${at('INVOICE', bill)}/history`)).status).toBe(404);
    });

    test('what is private is sealed, and the balance can never be sent', async () => {
        const bill = await invoice();
        const now = await see(customer, 'INVOICE', bill);
        const body = { version: 0, revision: now.details.revision, ...DETAILS };
        const post = (extra) => call(customer, 'post', `${at('INVOICE', bill)}/proof/details`).send({ ...body, ...extra });
        for (const extra of [{ balance: '900.00' }, { message: 'Payment made for GHS 45.00. Current Balance: GHS 900' }]) {
            expect(await post(extra)).toMatchObject({ status: 400, body: { code: 'UNKNOWN_FIELD' } });
        }
        for (const extra of [
            { amount: undefined }, { typed: ['balance'] }, { missing: ['balance'] }, { senderId: 'x'.repeat(41) }, { amount: '45.001' }, { amount: 45 }, { transactionId: 'ID with words' }, { transactionId: 'A'.repeat(41) },
            { readBy: 'GUESSED' }, { network: 'VODAFONE' }, { receiverName: 'x'.repeat(121) }, { receiverNumber: 'my number' }, { revision: undefined },
        ]) expect((await post(extra)).status).toBe(400);
        expect((await post({ paidAt: new Date(Date.now() + HOUR).toISOString() })).body.code).toBe('TIME_IN_FUTURE');
        expect(await db.outsidePayment.count()).toBe(0);
        await post({ receiverName: 'MAKOLA T', network: null });
        const [row] = await db.outsidePaymentAttempt.findMany();
        const stored = JSON.stringify(row);
        expect(stored).not.toMatch(/40012345678|MAKOLA/);
        expect(row.details).toMatch(/^enc:v1:/);
        expect(row.transactionHash).toMatch(/^[0-9a-f]{64}$/);
    });

    test('sent as it is: the shop sees what is missing and what was typed by hand', async () => {
        const bill = await invoice();
        const sent = await prove('INVOICE', bill, {
            transactionId: null, reference: 'Cloth', senderName: 'AMA B', senderNumber: '024****777', senderId: 'MobileMoney',
            typed: ['reference', 'receiverName'], incomplete: true, missing: ['transactionId', 'receiverName', 'paidAt'],
        });
        expect(sent.status).toBe(200);
        expect((await see(owner, 'INVOICE', bill)).attempts[0]).toMatchObject({
            transactionId: null, reference: 'Cloth', senderName: 'AMA B', senderNumber: '024****777', senderId: 'MobileMoney', receiverName: null,
            typed: ['reference'], incomplete: true, missing: ['transactionId', 'receiverName', 'paidAt'], usedBefore: [],
        });
        const second = await invoice();
        await prove('INVOICE', second, { transactionId: undefined });
        expect((await see(owner, 'INVOICE', second)).attempts[0]).toMatchObject({ incomplete: true, missing: ['transactionId'], usedBefore: [] });
    });

    test('proof with a picture; only the two sides can open it', async () => {
        const bill = await invoice();
        const now = await see(customer, 'INVOICE', bill);
        const sent = await call(customer, 'post', `${at('INVOICE', bill)}/proof/picture`)
            .field({ version: '0', revision: now.details.revision }).attach('receipt', picture, 'p.png');
        expect(sent.body.payment.attempts[0]).toMatchObject({ proof: 'PICTURE', pictures: [{ number: 1 }], transactionId: null, amount: null, paidAt: null });
        const open = (user) => call(user, 'get', `${at('INVOICE', bill)}/proof/1/pictures/1`);
        const seen = await open(owner);
        expect(seen.headers['content-type']).toBe('image/png');
        expect(seen.headers['cache-control']).toBe('private, no-store');
        expect((await open(customer)).status).toBe(200);
        expect((await open(other)).status).toBe(404);
        expect((await db.outsidePaymentPicture.findFirst()).image).toMatch(/^enc:v1:/);
    });

    test('several pictures of one message, in order; the same file on another bill is pointed out', async () => {
        const colour = (background) => sharp({ create: { width: 4, height: 4, channels: 3, background } }).png().toBuffer();
        const files = await Promise.all(['red', 'green', 'blue', 'white', 'black', 'grey', 'pink'].map(colour));
        const send = async (bill, list, user = customer) => {
            const now = await see(user, 'INVOICE', bill);
            const req = call(user, 'post', `${at('INVOICE', bill)}/proof/picture`).field({ version: String(now.version), revision: now.details?.revision ?? 'x' });
            list.forEach((file, i) => req.attach('receipt', file, `${i}.png`));
            return req;
        };
        const [first, second] = [await invoice(), await invoice({ customerId: other.id })];
        expect(await send(first, files)).toMatchObject({ status: 400, body: { code: 'TOO_MANY_PICTURES' } });
        expect((await send(first, [files[0], Buffer.from('not a picture')])).body.code).toBe('INVALID_RECEIPT');
        expect((await send(first, files.slice(0, 6))).body.payment.attempts[0].pictures).toHaveLength(6);
        expect((await send(first, files.slice(0, 6))).body.repeated).toBe(true);
        const third = await call(owner, 'get', `${at('INVOICE', first)}/proof/1/pictures/3`);
        expect((await sharp(third.body).stats()).dominant.b).toBeGreaterThan(200);
        const stored = (await see(owner, 'INVOICE', first)).attempts[0].pictures;
        expect(stored[1].sha256).toBe(require('node:crypto').createHash('sha256').update(files[1]).digest('hex'));

        const sent = await send(second, [files[1]], other);
        expect(JSON.stringify(sent.body)).not.toMatch(/usedBefore|sha256/);
        expect((await see(owner, 'INVOICE', second)).attempts[0].usedBefore).toEqual([expect.objectContaining({ same: 'PICTURE', elsewhere: false, id: first.id, sameCustomer: false })]);
        // At another business only the fact is said.
        const far = await seedBusiness(db, { owner: { availableBalance: 0 } });
        await account({}, far.biz, far.owner.id);
        const theirs = await invoice({ businessProfileId: far.biz.id });
        await send(theirs, [files[1]]);
        const warned = (await see(far.owner, 'INVOICE', theirs)).attempts[0].usedBefore;
        expect(warned).toHaveLength(2);
        expect(warned[0]).toMatchObject({ same: 'PICTURE', elsewhere: true, id: null, reference: null });
        expect(JSON.stringify(warned)).not.toContain(first.id);
    });

    test('no approved account means "pay at the business", and nothing to prove', async () => {
        await db.shopReceivingAccount.deleteMany();
        const bill = await invoice();
        expect(await see(customer, 'INVOICE', bill)).toMatchObject({ state: 'TO_PAY', details: null, payAtBusiness: true, next: [] });
        const sent = await call(customer, 'post', `${at('INVOICE', bill)}/proof/details`).send({ version: 0, revision: 'made-up', ...DETAILS });
        expect(sent).toMatchObject({ status: 409, body: { code: 'DETAILS_CHANGED' } });
    });

    test('details that changed after the customer saw them', async () => {
        const bill = await invoice();
        const before = (await see(customer, 'INVOICE', bill)).details.revision;
        await account({ accountNumber: '0240000009' });
        const post = (extra) => call(customer, 'post', `${at('INVOICE', bill)}/proof/details`).send({ version: 0, revision: before, ...DETAILS, ...extra });
        expect(await post({})).toMatchObject({ status: 409, body: { code: 'DETAILS_CHANGED' } });
        expect((await post({ revision: 'never-shown', paidToOldDetails: true })).body.code).toBe('DETAILS_CHANGED');
        expect((await post({ paidToOldDetails: true })).body.payment.attempts[0].paidToOldDetails).toBe(true);
        expect((await see(owner, 'INVOICE', bill)).attempts[0].paidToOldDetails).toBe(true);
    });

    test('the same transaction ID on another bill is pointed out to the shop only', async () => {
        const [first, second] = [await invoice(), await invoice({ customerId: other.id })];
        await prove('INVOICE', first, { transactionId: '00000.4001 2345'.replace(' ', '') });
        const sent = await prove('INVOICE', second, { transactionId: '0000040012345' }, other);
        expect(sent.status).toBe(200);
        expect(JSON.stringify(sent.body)).not.toMatch(/usedBefore/);
        const shop = await see(owner, 'INVOICE', second);
        expect(shop.attempts[0].usedBefore).toEqual([expect.objectContaining({ same: 'TRANSACTION_ID', kind: 'INVOICE', id: first.id, reference: first.invoiceRef, sameCustomer: false, confirmed: false })]);
        expect((await see(owner, 'INVOICE', first)).attempts[0].usedBefore).toEqual([]);
        // The zeros in front are part of the ID, and another shop never hears of it.
        const third = await invoice();
        await prove('INVOICE', third, { transactionId: '40012345' });
        expect((await see(owner, 'INVOICE', third)).attempts[0].usedBefore).toEqual([]);
    });

    // ── The shop's answers ───────────────────────────────────────────────────

    test('two people confirming at once: one income line, one change', async () => {
        const bill = await invoice();
        await prove('INVOICE', bill);
        const clerk = await staff(['invoices.manage']);
        const [a, b, c] = await Promise.all([answer('INVOICE', bill), answer('INVOICE', bill, {}, clerk), answer('INVOICE', bill)]);
        expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
        expect([a, b, c].filter((r) => !r.body.already)).toHaveLength(1);
        expect(await books()).toHaveLength(1);
        expect(await db.auditLog.count({ where: { targetId: bill.id } })).toBe(1);
        expect(await db.shopPaymentActivity.count({ where: { billId: bill.id, action: 'CONFIRMED' } })).toBe(1);
    });

    test('two proofs at once: one is kept, and the same one again changes nothing', async () => {
        const bill = await invoice();
        const { revision } = (await see(customer, 'INVOICE', bill)).details;
        const post = (transactionId) => call(customer, 'post', `${at('INVOICE', bill)}/proof/details`).send({ version: 0, revision, ...DETAILS, transactionId });
        const both = await Promise.all([post('11111111111'), post('22222222222')]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        const same = await Promise.all([post('11111111111'), post('22222222222')]);
        expect(same.filter((r) => r.body.repeated)).toHaveLength(1);
        expect(await db.outsidePaymentAttempt.count()).toBe(1);
    });

    test('"less" counts: the customer pays the rest, exactly, and every attempt is kept', async () => {
        const bill = await invoice();
        await prove('INVOICE', bill, { transactionId: 'FIRST.1' });
        expect((await problem('INVOICE', bill, 'LESS', { received: '45.00' })).body.code).toBe('AMOUNT_NOT_LESS');
        expect((await problem('INVOICE', bill, 'LESS')).body.code).toBe('AMOUNT_NOT_LESS');
        await problem('INVOICE', bill, 'LESS', { received: '29.99', note: 'Fees were taken off' });
        const back = await see(customer, 'INVOICE', bill);
        expect(back).toMatchObject({ state: 'PROBLEM', due: '15.01', received: '29.99', next: ['SEND_PROOF', 'ASK_AZAMAN'], attemptsLeft: 4 });
        expect(back.attempts[0].problem).toEqual({ reason: 'LESS', received: '29.99', note: 'Fees were taken off' });
        expect(back.details.accountNumber).toBe('0240000001');

        await prove('INVOICE', bill, { transactionId: 'SECOND.2' });
        expect((await answer('INVOICE', bill, { received: '45.00' })).body.code).toBe('AMOUNT_DIFFERS');
        const done = await answer('INVOICE', bill, { received: '15.01' });
        expect(done.body.payment).toMatchObject({ state: 'PAID', received: '45.00' });
        expect(done.body.payment.attempts.map((a) => [a.transactionId, a.status, a.received])).toEqual([['FIRST.1', 'PROBLEM', '29.99'], ['SECOND.2', 'CONFIRMED', '15.01']]);
        expect((await books()).map((e) => e.amountGhs.toFixed(2))).toEqual(['45.00']);
    });

    test('not received, more, other: the customer sees why, and five proofs are the limit', async () => {
        const bill = await invoice();
        await prove('INVOICE', bill);
        expect((await problem('INVOICE', bill, 'OTHER')).body.code).toBe('NOTE_NEEDED');
        await problem('INVOICE', bill, 'NOT_RECEIVED');
        for (let i = 2; i <= 5; i += 1) {
            expect((await prove('INVOICE', bill, { transactionId: `TRY.${i}` })).status).toBe(200);
            await problem('INVOICE', bill, 'OTHER', { note: 'Wrong person' });
        }
        expect(await see(customer, 'INVOICE', bill)).toMatchObject({ attemptsLeft: 0, details: null, blocked: { code: 'TOO_MANY_PROOFS' }, next: ['ASK_AZAMAN'] });
        const more = await call(customer, 'post', `${at('INVOICE', bill)}/proof/details`).send({ version: 10, revision: 'x', ...DETAILS });
        expect(more.body.code).toBe('TOO_MANY_PROOFS');
        expect(await db.outsidePaymentAttempt.count()).toBe(5);
        // The money turned up after all.
        expect((await answer('INVOICE', bill)).body.payment.state).toBe('PAID');

        const second = await invoice();
        await prove('INVOICE', second);
        await problem('INVOICE', second, 'MORE', { received: '50.00' });
        expect(await see(customer, 'INVOICE', second)).toMatchObject({ state: 'PROBLEM', due: '0.00', details: null, next: ['ASK_AZAMAN'] });
        const nothing = await see(customer, 'INVOICE', second);
        expect((await call(customer, 'post', `${at('INVOICE', second)}/proof/details`).send({ version: nothing.version, revision: 'x', ...DETAILS })).body.code).toBe('NOTHING_OWED');
        expect((await answer('INVOICE', second)).body.payment).toMatchObject({ state: 'PAID', received: '45.00' });
    });

    test('an old page, a missing tick and a bill closed meanwhile are refused', async () => {
        const bill = await invoice();
        await prove('INVOICE', bill);
        expect((await answer('INVOICE', bill, { version: 9 })).body.code).toBe('STALE_RECORD');
        expect((await answer('INVOICE', bill, { checkedExternally: false })).status).toBe(400);
        await db.businessInvoice.update({ where: { id: bill.id }, data: { status: 'VOIDED' } });
        expect((await answer('INVOICE', bill)).body.code).toBe('BILL_CLOSED');
        expect(await books()).toEqual([]);
        expect(await see(customer, 'INVOICE', bill)).toMatchObject({ state: 'WAITING', billOpen: false });
    });

    test('who may answer', async () => {
        const bill = await invoice({ locationId: branch.id });
        await prove('INVOICE', bill);
        const second = await db.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Osu', address: 'Osu' } });
        const seen = async (user) => (await call(user, 'get', at('INVOICE', bill))).status;
        expect(await seen(other)).toBe(404);
        expect(await seen(await staff(['orders.manage']))).toBe(404);
        expect(await seen(await staff([], second.id))).toBe(404);
        const named = await staff([], branch.id);
        expect(await seen(named)).toBe(200);
        await db.businessEmployee.update({ where: { id: named.job.id }, data: { status: 'SUSPENDED' } });
        expect(await seen(named)).toBe(404);
        const elsewhere = await seedBusiness(db, { owner: { availableBalance: 0 } });
        expect(await seen(elsewhere.owner)).toBe(404);
        // The customer, also when they work there.
        expect((await answer('INVOICE', bill, {}, customer)).body.code).toBe('OWN_PAYMENT');
        await db.businessEmployee.create({ data: { businessProfileId: biz.id, userId: customer.id, status: 'ACTIVE', role: 'MANAGER', permissions: ['*'] } });
        expect((await answer('INVOICE', bill, {}, customer)).body.code).toBe('OWN_PAYMENT');
        expect((await answer('INVOICE', bill, {}, await staff(['invoices.manage']))).body.payment.state).toBe('PAID');
    });

    test('the customer reminds the shop twice, spaced out; then Azaman', async () => {
        const bill = await invoice();
        await prove('INVOICE', bill);
        const start = Date.now();
        const who = { user: customer.id, actorFor: () => customer.id };
        const nudge = (minutes) => payments.nudge(db, who, { kind: 'INVOICE', id: bill.id, now: start + minutes * MIN });
        await expect(nudge(4)).rejects.toMatchObject({ code: 'NUDGE_TOO_SOON' });
        expect((await nudge(6)).payment.nudge.left).toBe(1);
        await expect(nudge(7)).rejects.toMatchObject({ code: 'NUDGE_TOO_SOON' });
        await nudge(22);
        await expect(nudge(90)).rejects.toMatchObject({ code: 'NUDGE_LIMIT' });
        const later = async (user, minutes) => (await payments.read(db, { user, actorFor: () => user }, { kind: 'INVOICE', id: bill.id, now: start + minutes * MIN })).payment;
        expect((await later(customer.id, 20)).next).not.toContain('ASK_AZAMAN');
        expect(await later(customer.id, 31)).toMatchObject({ next: ['ASK_AZAMAN'], askAzaman: { now: true, topic: 'PAYMENTS' } });
        expect((await later(owner.id, 31)).askAzaman.now).toBe(true);
    });

    // ── The other bills ──────────────────────────────────────────────────────

    test('a table bill: tax as at the till, closed as the till closes it', async () => {
        await db.businessTaxPreset.create({ data: { businessProfileId: biz.id, name: 'VAT', type: 'PERCENTAGE', value: '15', isDefault: true } });
        const open = await tab({ status: 'OPEN' });
        expect(await see(customer, 'TABLE', open)).toMatchObject({ state: 'CLOSED' });
        const bill = await tab();
        expect(await see(customer, 'TABLE', bill)).toMatchObject({ amount: '46.00', due: '46.00', state: 'TO_PAY' });
        await prove('TABLE', bill);
        expect((await call(await staff(['invoices.manage']), 'get', at('TABLE', bill))).status).toBe(404);
        expect((await answer('TABLE', bill, { method: 'CASH' }, await staff(['orders.manage']))).body.payment.state).toBe('PAID');
        const closed = await db.dineInTab.findUnique({ where: { id: bill.id } });
        expect(closed).toMatchObject({ status: 'PAID', paymentMethod: 'CASH' });
        expect([closed.subtotalGhs, closed.taxTotalGhs, closed.grandTotalGhs].map((v) => v.toFixed(2))).toEqual(['40.00', '6.00', '46.00']);
        expect((await books()).map((e) => [e.sourceType, e.category, e.amountGhs.toFixed(2)])).toEqual([['DINE_IN_OUTSIDE', 'DINE_IN', '46.00']]);
    });

    test("parts of a table bill: each pays their own, and the last one closes it", async () => {
        await db.globalSettings.upsert({ where: { id: 1 }, update: { sharedBillsEnabled: true }, create: { id: 1, sharedBillsEnabled: true } });
        try {
            const sharedBills = require('../services/sharedBillService');
            const bill = await tab({}, [['Jollof', '30.00', customer.id], ['Banku', '15.50', other.id]]);
            await db.dineInTabGuest.create({ data: { dineInTabId: bill.id, userId: other.id } });
            await sharedBills.getDineInBill(db, { tabId: bill.id, viewerId: customer.id });
            const shares = await db.sharedBillShare.findMany();
            const [mine, theirs] = [customer, other].map((u) => shares.find((s) => s.userId === u.id));
            expect(await see(customer, 'TABLE_SHARE', mine)).toMatchObject({ amount: '30.00', state: 'TO_PAY' });
            expect((await call(other, 'get', at('TABLE_SHARE', mine))).status).toBe(404);
            expect((await prove('TABLE_SHARE', mine)).status).toBe(200);
            // The split stands still while a proof waits, and the whole bill is not payable.
            await expect(sharedBills.setDineInSplit(db, { tabId: bill.id, userId: customer.id, mode: 'EVEN' })).rejects.toMatchObject({ code: 'PAYMENT_BEING_CHECKED' });
            expect((await see(customer, 'TABLE', bill)).blocked.code).toBe('PAID_BY_SHARES');
            await answer('TABLE_SHARE', mine);
            expect(await db.dineInTab.findUnique({ where: { id: bill.id } })).toMatchObject({ status: 'FINALIZED' });
            await prove('TABLE_SHARE', theirs, {}, other);
            await answer('TABLE_SHARE', theirs);
            expect(await db.dineInTab.findUnique({ where: { id: bill.id } })).toMatchObject({ status: 'CLOSED', paymentMethod: 'SPLIT' });
            const whole = await db.sharedBill.findFirst();
            expect([whole.status, whole.paidGhs.toFixed(2)]).toEqual(['PAID', '45.50']);
            expect((await db.sharedBillPayment.findMany()).map((p) => p.feeGhs.toFixed(2))).toEqual(['0.00', '0.00']);
            expect((await books()).map((e) => e.amountGhs.toFixed(2))).toEqual(['30.00', '15.50']);
            expect(await db.transactionHistory.count({ where: { userId: { in: [customer.id, other.id, owner.id] } } })).toBe(0);
        } finally {
            await db.globalSettings.updateMany({ data: { sharedBillsEnabled: false } });
        }
    });

    test('a room: the request is kept while proof waits, and confirming the money confirms it', async () => {
        const bill = await stay({ createdAt: new Date(Date.now() - 24 * HOUR), expiresAt: new Date(Date.now() - HOUR) });
        await db.businessProfile.update({ where: { id: biz.id }, data: { category: 'HOSPITALITY' } });
        await prove('STAY', bill);
        await require('../services/bookingExpiryService').sweepPendingStays(db);
        expect((await db.reservation.findUnique({ where: { id: bill.id } })).status).toBe('PENDING');
        expect((await answer('STAY', bill, {}, await staff(['reservations.manage']))).body.payment.state).toBe('PAID');
        const row = await db.reservation.findUnique({ where: { id: bill.id } });
        expect(row).toMatchObject({ status: 'CONFIRMED', metadata: { directPayment: { method: 'MOMO', amountGhs: '450.00' } } });
        expect((await books()).map((e) => [e.category, e.amountGhs.toFixed(2)])).toEqual([['ROOM', '450.00']]);
    });

    test('a room for the day is paid to the hotel exactly as a night is', async () => {
        await db.businessProfile.update({ where: { id: biz.id }, data: { category: 'HOSPITALITY' } });
        const day = new Date(Date.now() + 48 * HOUR).toISOString().slice(0, 10);
        const bill = await stay({
            dayStay: true, startDatetime: new Date(`${day}T09:00:00.000Z`), endDatetime: new Date(`${day}T17:00:00.000Z`), amountGhs: '120.00',
        });
        expect(await see(customer, 'STAY', bill)).toMatchObject({ title: 'Day stay', due: '120.00', state: 'TO_PAY' });
        await prove('STAY', bill);
        expect((await answer('STAY', bill, {}, await staff(['reservations.manage']))).body.payment.state).toBe('PAID');
        expect(await db.reservation.findUnique({ where: { id: bill.id } }))
            .toMatchObject({ status: 'CONFIRMED', dayStay: true, metadata: { directPayment: { method: 'MOMO', amountGhs: '120.00' } } });
        expect((await books()).map((e) => [e.category, e.amountGhs.toFixed(2)])).toEqual([['ROOM', '120.00']]);
    });

    test('a coach seat: kept while proof waits, confirmed by the same rule as at the counter', async () => {
        const bill = await seat({ createdAt: new Date(Date.now() - 24 * HOUR), expiresAt: new Date(Date.now() - HOUR) });
        await prove('SEAT', bill);
        const Worker = require('../workers/transitBookingExpiryWorker');
        await new Worker(db, null, null)._tick();
        expect((await db.transitBooking.findUnique({ where: { id: bill.id } })).status).toBe('PENDING');
        const transit = require('../services/transitReservationService');
        await expect(transit.releaseReservation(db, { bookingId: bill.id, businessProfileId: biz.id, actorUserId: owner.id })).rejects.toMatchObject({ code: 'PAYMENT_BEING_CHECKED' });
        expect((await answer('SEAT', bill, {}, await staff(['transit.counter.sell']))).body.payment.state).toBe('PAID');
        const row = await db.transitBooking.findUnique({ where: { id: bill.id } });
        expect(row).toMatchObject({ status: 'CONFIRMED', metadata: { directPayment: { method: 'MOMO', amountGhs: '150.00' } } });
        expect((await books()).map((e) => e.amountGhs.toFixed(2))).toEqual(['150.00']);

        // Recorded at the counter while a proof was open: the payment is settled too.
        const second = await seat();
        await prove('SEAT', second);
        await transit.confirmReservation(db, { bookingId: second.id, businessProfileId: biz.id, actorUserId: owner.id, paid: true, method: 'CASH' });
        expect(await see(customer, 'SEAT', second)).toMatchObject({ state: 'PAID', due: '0.00' });
    });

    test('a shop order: details without waiting for the shop, then handed over as before', async () => {
        const bill = await order();
        await prove('ORDER', bill);
        const receipt = await db.shopReceipt.findUnique({ where: { orderId: bill.id } });
        expect(receipt).toMatchObject({ version: 2, outlet: branch.id });
        await require('../services/orderExpiryService').sweepUnpaidOrders(db, { now: new Date(Date.now() + 90 * 24 * HOUR) });
        expect((await db.businessOrder.findUnique({ where: { id: bill.id } })).status).toBe('AWAITING_PAYMENT');
        // Permission to work on orders is not permission to say money arrived.
        expect((await call(await staff(['orders.manage']), 'get', at('ORDER', bill))).status).toBe(404);
        const fulfilment = require('../services/shopFulfilmentService');
        const handOver = () => fulfilment.handOver(db, { businessProfileId: biz.id, orderId: bill.id, code: fulfilment.pickupCodeFor(bill.id, 0), requireExternalReceipt: true });
        await expect(handOver()).rejects.toMatchObject({ code: 'RECEIPT_REQUIRED' });
        expect((await answer('ORDER', bill, {}, await staff([], branch.id))).body.payment.state).toBe('PAID');
        expect((await db.businessOrder.findUnique({ where: { id: bill.id } })).status).toBe('AWAITING_PAYMENT');
        await handOver();
        expect((await db.businessOrder.findUnique({ where: { id: bill.id } })).status).toBe('COMPLETED');
        expect((await books()).map((e) => [e.sourceType, e.amountGhs.toFixed(2)])).toEqual([['ORDER_OUTSIDE', '45.00']]);
    });

    test('an order of a shop with no branch', async () => {
        await db.businessLocation.deleteMany();
        const bill = await order({ expiresAt: new Date(Date.now() - HOUR) });
        await prove('ORDER', bill);
        await require('../services/orderExpiryService').sweepUnpaidOrders(db);
        await answer('ORDER', bill);
        const fulfilment = require('../services/shopFulfilmentService');
        await fulfilment.handOver(db, { businessProfileId: biz.id, orderId: bill.id, code: fulfilment.pickupCodeFor(bill.id, 0), requireExternalReceipt: true });
        expect((await db.businessOrder.findUnique({ where: { id: bill.id } })).status).toBe('COMPLETED');
    });

    // ── Older apps and portals ───────────────────────────────────────────────

    const oldOrder = (bill) => `/shop/orders/${bill.id}`;
    const oldProof = async (bill, amount = '45.00') => {
        const { record } = (await call(customer, 'get', oldOrder(bill))).body;
        return call(customer, 'post', `${oldOrder(bill)}/proof`).field({
            version: '1', revision: record.revision, sender: 'Ama', reference: '40012345678', amount, paidAt: '2026-12-20T12:00:00Z',
        }).attach('receipt', picture, 'p.png');
    };

    test("an old app and an old portal, start to finish on today's routes", async () => {
        const bill = await order();
        await call(owner, 'post', `${oldOrder(bill)}/accept`).send({ outlet: branch.id, amount: '45.00' }).expect(200);
        await oldProof(bill).then((r) => expect(r.body.record).toMatchObject({ status: 'AWAITING_RECIPIENT', version: 2 }));
        expect(await see(customer, 'ORDER', bill)).toMatchObject({ state: 'WAITING', attempts: [{ proof: 'PICTURE', transactionId: '40012345678', senderName: 'Ama', pictures: [{ number: 1 }] }] });
        expect((await db.outsidePaymentPicture.findFirst()).sha256).toBe(require('node:crypto').createHash('sha256').update(picture).digest('hex'));
        await call(owner, 'post', `${oldOrder(bill)}/review`).send({ version: 2, type: 'CONFIRM', received: '45.00', checkedExternally: true }).expect(200);
        expect(await see(customer, 'ORDER', bill)).toMatchObject({ state: 'PAID', due: '0.00' });
        expect(await books()).toHaveLength(1);
        const fulfilment = require('../services/shopFulfilmentService');
        await fulfilment.handOver(db, { businessProfileId: biz.id, orderId: bill.id, code: fulfilment.pickupCodeFor(bill.id, 0), requireExternalReceipt: true });
        expect(await books()).toHaveLength(1);
    });

    test('a new app with an old portal, and an old app with a new portal', async () => {
        const first = await order();
        await prove('ORDER', first);
        const list = (await call(owner, 'get', `/shop/business/${biz.id}`)).body;
        expect(list.orders.find((o) => o.id === first.id).version).toBe(2);
        const old = (await call(owner, 'get', oldOrder(first))).body.record;
        expect(old).toMatchObject({ status: 'AWAITING_RECIPIENT', proof: { sender: 'No picture: details only', reference: '40012345678', amount: '45.00' } });
        // The older page always loads a picture: it gets an empty one.
        expect((await call(owner, 'get', `${oldOrder(first)}/proof`, { Accept: 'application/json' })).body.file.mime).toBe('image/png');
        await call(owner, 'post', `${oldOrder(first)}/review`).send({ version: 2, type: 'DISPUTE', reason: 'LESS', received: '40.00' }).expect(200);
        expect(await see(customer, 'ORDER', first)).toMatchObject({ state: 'PROBLEM', due: '5.00' });
        await prove('ORDER', first, { transactionId: 'REST.1' });
        await call(owner, 'post', `${oldOrder(first)}/review`).send({ version: 2, type: 'CONFIRM', received: '45.00', checkedExternally: true }).expect(200);
        expect(await see(owner, 'ORDER', first)).toMatchObject({ state: 'PAID', received: '45.00' });
        expect(await books()).toHaveLength(1);

        const second = await order();
        await call(owner, 'post', `${oldOrder(second)}/accept`).send({ outlet: branch.id, amount: '45.00' }).expect(200);
        await oldProof(second);
        await db.outsidePayment.deleteMany({ where: { billId: second.id } }); // sent before this path existed
        const waiting = (await call(owner, 'get', `/bills/business/${biz.id}?status=WAITING`)).body.payments;
        expect(waiting.map((p) => p.id)).toEqual([second.id]);
        await problem('ORDER', second, 'OTHER', { note: 'Wrong name' });
        expect((await call(customer, 'get', oldOrder(second))).body.record).toMatchObject({ status: 'DISPUTED', dispute: { reason: 'OTHER', note: 'Wrong name' } });
        expect((await call(customer, 'get', `${oldOrder(second)}/proof`)).headers['content-type']).toBe('image/png');
    });

    test('a price offer is answered before anything is paid', async () => {
        const bill = await order();
        await call(owner, 'post', `${oldOrder(bill)}/quote`).send({ outlet: branch.id, amount: '45.00', total: '40.00', version: 0 }).expect(200);
        expect(await see(customer, 'ORDER', bill)).toMatchObject({ details: null, blocked: { code: 'PRICE_OFFERED' }, next: ['ANSWER_OFFER'] });
        await call(customer, 'post', `${oldOrder(bill)}/quote/decision`).send({ version: 1, decision: 'ACCEPTED' }).expect(200);
        expect(await see(customer, 'ORDER', bill)).toMatchObject({ amount: '40.00', next: ['SEND_PROOF'] });
    });

    // ── By hand, lists, testing businesses, closing an account ───────────────

    test('an invoice marked by hand writes the same income line, and undo takes it back', async () => {
        const invoices = require('../services/invoiceOutsidePaymentService');
        const by = { businessProfileId: biz.id, actor: { id: owner.id, name: owner.username } };
        const bill = await invoice();
        await prove('INVOICE', bill);
        await invoices.markPaid(db, { invoiceId: bill.id, method: 'BANK', ...by });
        expect(await see(customer, 'INVOICE', bill)).toMatchObject({ state: 'PAID', due: '0.00' });
        await invoices.undoMarkPaid(db, { invoiceId: bill.id, ...by });
        expect(await see(customer, 'INVOICE', bill)).toMatchObject({ state: 'WAITING', due: '45.00', received: '0.00' });
        expect((await books()).map((e) => e.amountGhs.toFixed(2))).toEqual(['45.00', '-45.00']);
        await answer('INVOICE', bill);
        const all = await books();
        expect(all.map((e) => e.amountGhs.toFixed(2))).toEqual(['45.00', '-45.00', '45.00']);
        expect(all[1].reversalOfId).toBe(all[0].id);
    });

    test('both lists', async () => {
        const [a, b] = [await invoice(), await order()];
        await prove('INVOICE', a);
        await prove('ORDER', b);
        await answer('INVOICE', a);
        expect((await call(customer, 'get', '/bills/mine')).body.payments.map((p) => [p.kind, p.state])).toEqual([['INVOICE', 'PAID'], ['ORDER', 'WAITING']]);
        const shop = async (user) => (await call(user, 'get', `/bills/business/${biz.id}`));
        expect((await shop(owner)).body.payments.map((p) => [p.kind, p.state])).toEqual([['ORDER', 'WAITING'], ['INVOICE', 'PAID']]);
        expect((await shop(await staff(['invoices.manage']))).body.payments.map((p) => p.kind)).toEqual(['INVOICE']);
        expect((await shop(await staff([], branch.id))).body.payments.map((p) => p.kind).sort()).toEqual(['INVOICE', 'ORDER']);
        expect((await shop(customer)).status).toBe(404);
        expect((await shop(await staff(['orders.view']))).status).toBe(404);
    });

    test('a testing business: the whole path with details nobody can pay to', async () => {
        await db.businessProfile.update({ where: { id: biz.id }, data: { isTesting: true, kybStatus: 'PENDING', isVerified: false } });
        for (const [kind, bill] of [['INVOICE', await invoice()], ['ORDER', await order()], ['TABLE', await tab()]]) {
            const seen = await see(customer, kind, bill);
            expect(seen).toMatchObject({ test: true, notice: 'This is a test shop. Do not send money.', details: { accountName: 'TEST SHOP, DO NOT PAY', accountNumber: '000 000 0000' } });
            await prove(kind, bill, { transactionId: `TEST.${kind}` });
            expect((await answer(kind, bill)).body.payment).toMatchObject({ state: 'PAID', test: true });
        }
        expect((await db.outsidePayment.findMany()).every((p) => p.test)).toBe(true);
        expect((await books()).every((e) => e.metadata.test === true)).toBe(true);
        await until(() => notices.length >= 6);
        expect(notices.every((x) => x.title.startsWith('Test: '))).toBe(true);
        // The real account set before the mark is not shown, and the older money routes stay refused.
        const paid = await call(customer, 'post', `/shop/orders/${(await order()).id}/proof`);
        expect(paid.body.code).toBe('TESTING_BUSINESS_NO_MONEY');
    });

    test("an admin works in a testing business as its owner, and in no other business of that owner", async () => {
        const admin = await seedUser(db, { availableBalance: 0, role: 'ADMIN' });
        const real = await db.businessProfile.create({ data: { userId: owner.id, businessName: 'Real', bizId: `BIZ-R-${n()}`, category: 'RETAIL', kybStatus: 'VERIFIED' } });
        await account({}, real);
        await db.businessProfile.update({ where: { id: biz.id }, data: { isTesting: true } });
        const scope = { 'x-admin-business-id': biz.id };
        const bill = await invoice();
        await prove('INVOICE', bill);
        expect((await call(admin, 'get', at('INVOICE', bill), scope)).status).toBe(200);
        expect((await answer('INVOICE', bill, {}, admin, scope)).body.payment.state).toBe('PAID');
        const theirs = await invoice({ businessProfileId: real.id });
        await prove('INVOICE', theirs);
        expect((await call(admin, 'get', at('INVOICE', theirs), scope)).status).toBe(404);
    });

    test("closing an account blanks the proofs, and the data file holds the person's own", async () => {
        const bill = await invoice();
        await prove('INVOICE', bill, { receiverName: 'MAKOLA T' });
        await problem('INVOICE', bill, 'OTHER', { note: 'Private words' });
        const { SECTIONS } = require('../services/dataExport/dataPlan');
        const section = SECTIONS.find((s) => s.key === 'paymentsToBusinesses');
        const [row] = await db.outsidePayment.findMany({ where: section.where(customer.id), select: section.select });
        const shown = section.shape(row, customer.id);
        expect(shown).toMatchObject({ kind: 'INVOICE', status: 'PROBLEM', proofs: [{ proof: 'DETAILS', details: { transactionId: '40012345678' }, answer: { reason: 'OTHER', note: 'Private words' } }] });

        const { STATEMENTS } = require('../services/accountDeletion/erasurePlan');
        for (const step of STATEMENTS.filter((s) => ['outsidePaymentAttempt', 'outsidePaymentPicture'].includes(s.model))) {
            const ids = (await db[step.scope.model].findMany({ where: step.scope.where(customer.id), select: { [step.scope.pick]: true } })).map((r) => r[step.scope.pick]);
            await db[step.model].updateMany({ where: { [step.scope.into]: { in: ids } }, data: step.data(customer.id) });
        }
        const [attempt] = await db.outsidePaymentAttempt.findMany();
        expect(attempt).toMatchObject({ details: null, note: null, status: 'PROBLEM' });
        expect((await see(owner, 'INVOICE', bill)).attempts[0]).toMatchObject({ transactionId: null, amount: null });
    });

    test('the owner and staff of a business cannot review it', async () => {
        const reviews = require('../services/businessReviewService');
        const clerk = await staff(['orders.view']);
        for (const person of [owner, clerk]) {
            const bill = await invoice({ customerId: person.id, status: 'PAID' });
            await expect(reviews.createReview(db, { businessProfileId: biz.id, reviewerId: person.id, rating: 5, sourceType: 'INVOICE', invoiceId: bill.id })).rejects.toThrow(/own business|work/i);
            expect(await reviews.listReviewableSources(db, { businessProfileId: biz.id, customerId: person.id })).toEqual([]);
        }
        const bill = await invoice({ status: 'PAID' });
        await expect(reviews.createReview(db, { businessProfileId: biz.id, reviewerId: customer.id, rating: 4, sourceType: 'INVOICE', invoiceId: bill.id })).resolves.toMatchObject({ rating: 4 });
        expect(await db.businessReview.count({ where: { businessProfileId: biz.id } })).toBe(1);
    });
});
