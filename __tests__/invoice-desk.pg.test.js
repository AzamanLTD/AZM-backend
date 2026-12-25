/**
 * Invoices written from a phone, on real PostgreSQL through the real routes:
 * who can be billed, the day to pay by, sending and reminding once, what still
 * waits, and the next copy of one that repeats.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { peopleWorld } = require('./helpers/peopleWorld');
const desk = require('../services/businessOS/invoiceDesk');

test('the next time: a day, a week, and months that are shorter', () => {
    const at = (s) => new Date(`${s}T09:00:00.000Z`);
    const next = (interval, from) => desk.nextTime(interval, at(from)).toISOString();
    expect(next('DAILY', '2026-12-31')).toBe('2027-01-01T09:00:00.000Z');
    expect(next('WEEKLY', '2026-12-28')).toBe('2027-01-04T09:00:00.000Z');
    expect(next('MONTHLY', '2027-01-31')).toBe('2027-02-28T09:00:00.000Z');
    expect(next('QUARTERLY', '2026-11-30')).toBe('2027-02-28T09:00:00.000Z');
    expect(next('YEARLY', '2028-02-29')).toBe('2029-02-28T09:00:00.000Z');
});

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[invoice-desk] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('invoices from a phone (real PostgreSQL)', () => {
    const w = peopleWorld('invoicedesk');
    beforeAll(() => {
        w.start();
        w.app.use('/api/business', require('../routes/businessRoutes'));
    });
    const clean = async () => {
        const places = (await w.db.businessProfile.findMany({ where: { user: { username: { startsWith: 'invoicedesk' } } }, select: { id: true } })).map((p) => p.id);
        const mine = { businessProfileId: { in: places } };
        const invoices = (await w.db.businessInvoice.findMany({ where: mine, select: { id: true } })).map((i) => i.id);
        await w.db.auditLog.deleteMany({ where: { targetId: { in: invoices } } });
        await w.db.outsidePayment.deleteMany({ where: { business: { in: places } } });
        await w.db.businessInvoice.deleteMany({ where: mine });
        await w.db.businessOrder.deleteMany({ where: mine });
        await w.clean();
    };
    beforeEach(clean);
    afterAll(async () => { await clean(); await w.stop(); });

    const ask = (who, method, path, body, headers = {}) => {
        const token = jwt.sign({ id: who.id }, process.env.JWT_SECRET);
        const req = request(w.app)[method](`/api/business${path}`).set('Authorization', `Bearer ${token}`).set(headers);
        return body === undefined ? req : req.send(body);
    };
    const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const settled = () => new Promise((r) => { setTimeout(r, 60); });
    const shop = async () => {
        const { owner, biz } = await w.business('RETAIL');
        const ama = await w.user('ama');
        const make = async (more = {}, who = owner) => ask(who, 'post', '/invoices', {
            customerId: ama.id, currency: 'GHS', lineItems: [{ description: 'Braids', quantity: 2, unitPrice: '75.50' }], taxLines: [], ...more,
        });
        const sent = async (more) => {
            const { invoice } = (await make(more)).body;
            expect((await ask(owner, 'post', `/invoices/${invoice.id}/send`)).status).toBe(200);
            await settled();
            return invoice;
        };
        return { owner, biz, ama, make, sent };
    };

    test('it has a day to pay by, and only a sensible one', async () => {
        const s = await shop();
        const res = await s.make({ dueDate: day(7) }).then((r) => r);
        expect(res.status).toBe(201);
        expect(res.body.invoice).toMatchObject({ billTotalGhs: 151, dueDate: `${day(7)}T00:00:00.000Z` });
        for (const dueDate of [day(-1), day(400), '2027-02-30', 'tomorrow', 7]) {
            const no = await s.make({ dueDate });
            expect([dueDate, no.status, no.body.code]).toEqual([dueDate, 400, 'INVALID_DUE_DATE']);
        }
        expect((await s.make()).body.invoice.dueDate).toBeNull();
        const key = { 'Idempotency-Key': `desk-${Date.now()}` };
        const body = { customerId: s.ama.id, currency: 'GHS', lineItems: [{ description: 'Cut', quantity: 1, unitPrice: '40' }], taxLines: [], dueDate: day(3) };
        const first = await ask(s.owner, 'post', '/invoices', body, key);
        const again = await ask(s.owner, 'post', '/invoices', body, key);
        expect([again.status, again.body.invoice.id]).toEqual([200, first.body.invoice.id]);
        expect((await ask(s.owner, 'post', '/invoices', { ...body, dueDate: day(4) }, key)).status).toBe(409);
    });

    test('a branch or a table of another business is refused', async () => {
        const [s, other] = [await shop(), await shop()];
        const theirs = await w.db.businessLocation.create({ data: { businessProfileId: other.biz.id, label: 'Theirs', address: 'Osu' } });
        const table = await w.db.businessTable.create({ data: { locationId: theirs.id, label: 'T1' } });
        for (const more of [{ locationId: theirs.id }, { tableId: table.id }]) {
            expect((await s.make(more)).body).toMatchObject({ success: false, code: 'PLACE_NOT_FOUND' });
        }
        const ours = await w.db.businessLocation.create({ data: { businessProfileId: s.biz.id, label: 'Ours', address: 'Osu' } });
        expect((await s.make({ locationId: ours.id })).status).toBe(201);
    });

    test('who to bill: people this shop has dealt with, the latest first, and nobody else', async () => {
        const [s, other] = [await shop(), await shop()];
        await s.make();
        await other.make();
        const kofi = await w.user('kofi');
        await w.db.user.update({ where: { id: kofi.id }, data: { displayName: 'Kofi 100%' } });
        await w.db.businessOrder.create({ data: { businessProfileId: s.biz.id, customerId: kofi.id, orderRef: `ORD-ID-${Date.now()}`, title: 'Soap', amountUsdc: 1, createdAt: new Date(Date.now() + 5000) } });
        const names = async (q = '', who = s.owner) => (await ask(who, 'get', `/invoices/people?q=${encodeURIComponent(q)}`)).body.people?.map((p) => p.name);
        expect(await names()).toEqual(['Kofi 100%', s.ama.username]);
        expect(await names('kofi 100%')).toEqual(['Kofi 100%']);
        expect(await names('%')).toEqual(['Kofi 100%']);
        expect(await names(other.ama.username)).toEqual([]);
        const waiter = await w.staff(s.biz, 'WAITER');
        expect((await ask(waiter.user, 'get', '/invoices/people')).status).toBe(403);
        const seen = (await ask(s.owner, 'get', '/invoices/people')).body.people[0];
        expect(Object.keys(seen).sort()).toEqual(['id', 'lastAt', 'name', 'profilePictureUrl', 'username']);
    });

    test('sent twice tells the customer once', async () => {
        const s = await shop();
        const invoice = await s.sent();
        expect((await ask(s.owner, 'post', `/invoices/${invoice.id}/send`)).status).toBe(200);
        await settled();
        expect(w.notices.filter((n) => n.userId === s.ama.id)).toHaveLength(1);
    });

    test('reminded once in a day, two at once included, and never while their payment waits to be looked at', async () => {
        const s = await shop();
        const invoice = await s.sent({ dueDate: day(1) });
        w.notices.length = 0;
        const read = async () => (await ask(s.owner, 'get', `/invoices/${invoice.id}`)).body.reminder;
        expect(await read()).toEqual({ can: true, lastAt: null, toCheck: false });
        const both = await Promise.all([1, 2].map(() => ask(s.owner, 'post', `/invoices/${invoice.id}/remind`)));
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        await settled();
        expect(w.notices.map((n) => [n.userId, n.actionPayload.route])).toEqual([[s.ama.id, `/bills/${invoice.id}`]]);
        expect(w.notices[0].body).toContain('151.00');
        expect((await read()).can).toBe(false);

        const second = await s.sent();
        await w.db.outsidePayment.create({ data: { kind: 'INVOICE', billId: second.id, business: s.biz.id, owner: s.owner.id, payer: s.ama.id, amount: '151.00', status: 'WAITING' } });
        expect((await ask(s.owner, 'post', `/invoices/${second.id}/remind`)).body.code).toBe('PAYMENT_TO_CHECK');
        expect((await ask(s.owner, 'get', `/invoices/${second.id}`)).body.reminder).toEqual({ can: false, lastAt: null, toCheck: true });

        const draft = (await s.make()).body.invoice;
        expect((await ask(s.owner, 'post', `/invoices/${draft.id}/remind`)).body.code).toBe('INVOICE_STATE_CHANGED');
        const stranger = await shop();
        expect((await ask(stranger.owner, 'post', `/invoices/${invoice.id}/remind`)).status).toBe(404);
        expect((await ask(s.ama, 'get', `/invoices/${invoice.id}`)).body).not.toHaveProperty('reminder');
    });

    test('what waits and what is late, found by a word, and a wrong question in plain words', async () => {
        const s = await shop();
        const late = await s.sent({ dueDate: day(0) });
        await w.db.businessInvoice.update({ where: { id: late.id }, data: { dueDate: new Date(`${day(-2)}T00:00:00.000Z`) } });
        await s.sent({ lineItems: [{ description: 'Cut', quantity: 1, unitPrice: '40' }] });
        await s.make();
        const stats = (await w.call(s.owner, 'get', '/invoices/stats')).body.stats;
        expect(stats.waiting).toEqual({ count: 2, ghs: '191.00', late: 1, lateGhs: '151.00' });
        const list = async (q) => (await ask(s.owner, 'get', `/invoices?${q}`)).body;
        expect((await list('status=SENT')).invoices).toHaveLength(2);
        expect((await list(`q=${late.invoiceRef.slice(-9)}`)).invoices.map((i) => i.id)).toEqual([late.id]);
        expect((await list('limit=-3')).invoices.length).toBeGreaterThan(0);
        const wrong = await ask(s.owner, 'get', '/invoices?status=LATE');
        expect([wrong.status, wrong.body.code]).toEqual([400, 'INVALID_STATUS']);
        const odd = await ask(s.owner, 'post', '/invoices', { customerId: 'x', currency: 'GHS', lineItems: [{ description: 'a', quantity: 1, unitPrice: '1' }] });
        expect(odd.status).toBe(400);
        expect(JSON.stringify(odd.body)).not.toMatch(/prisma/i);
    });

    test('one that repeats makes its next copy once, as a draft, and says so', async () => {
        const s = await shop();
        const invoice = await s.sent({ dueDate: day(5) });
        expect((await w.call(s.owner, 'post', `/invoices/${invoice.id}/enable-recurring`, { interval: 'MONTHLY' })).status).toBe(200);
        await w.db.businessInvoice.update({ where: { id: invoice.id }, data: { recurringNextDate: new Date(Date.now() - 1000) } });
        w.notices.length = 0;
        await Promise.all([desk.repeatAll(w.app), desk.repeatAll(w.app)]);
        const copies = await w.db.businessInvoice.findMany({ where: { recurringParentId: invoice.id }, include: { lineItems: true } });
        expect(copies).toHaveLength(1);
        expect(copies[0]).toMatchObject({ status: 'DRAFT', currency: 'GHS', customerId: s.ama.id, isRecurring: false });
        expect(copies[0].billTotalGhs.toFixed(2)).toBe('151.00');
        expect(copies[0].dueDate.toISOString().slice(0, 10)).toBe(day(5));
        expect(copies[0].lineItems.map((l) => [l.description, l.quantity])).toEqual([['Braids', 2]]);
        expect(w.notices.filter((n) => n.userId === s.owner.id).map((n) => n.actionPayload.opens)).toEqual(['INVOICE']);
        expect(w.notices.some((n) => n.userId === s.ama.id)).toBe(false);
        const parent = await w.db.businessInvoice.findUnique({ where: { id: invoice.id } });
        expect(parent.recurringNextDate.getTime()).toBeGreaterThan(Date.now() + 26 * 864e5);
        expect((await w.call(s.owner, 'post', '/invoices/process-recurring')).body).toMatchObject({ success: true, generated: 0 });
        const listed = (await w.call(s.owner, 'get', '/invoices/recurring')).body.invoices[0];
        expect(Object.keys(listed.customer).sort()).toEqual(['displayName', 'id', 'username']);
    });
});
