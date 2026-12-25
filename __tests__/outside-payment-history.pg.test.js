'use strict';

/**
 * The unbroken history of a bill, and the admin's exact totals of money that
 * businesses confirmed, on real PostgreSQL through the real routes. The totals
 * are compared with the rows they come from.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const MIGRATION = path.join(__dirname, '..', 'prisma', 'migrations', '20261225120000_payment_history', 'migration.sql');
const today = () => new Date().toISOString().slice(0, 10);

run('payment history and totals (PostgreSQL)', () => {
    let db; let app; let owner; let biz; let customer; let admin;
    const key = process.env.ENCRYPTION_KEY;

    beforeAll(async () => {
        process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
        db = new PrismaClient();
        // A database made by `prisma db push` has the columns but not the functions.
        const statements = fs.readFileSync(MIGRATION, 'utf8').replace(/\r\n/g, '\n').match(/CREATE OR REPLACE (?:FUNCTION[\s\S]*?\$\$;|TRIGGER[\s\S]*?;)/g);
        expect(statements).toHaveLength(5);
        for (const statement of statements) await db.$executeRawUnsafe(statement);
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
        admin = await seedUser(db, { availableBalance: 0, role: 'ADMIN' });
        customer = await seedUser(db, { availableBalance: 0 });
    }, 120000);
    afterAll(async () => {
        for (const name of ['azm_payment_entry_chain', 'azm_payment_entry_keep']) await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON "ShopPaymentActivity"`);
        // Nothing is left for suites that read every shop.
        await db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    }, 120000);
    beforeEach(async () => { ({ owner, biz } = await business('RETAIL')); });

    async function business(category) {
        const seeded = await seedBusiness(db, { owner: { availableBalance: 0 } });
        const profile = await db.businessProfile.update({ where: { id: seeded.biz.id }, data: { category } });
        const shop = require('../services/shopReceipts');
        const method = { channel: 'MOMO', provider: 'MTN MoMo', accountName: 'SHOP', accountNumber: '0240000001' };
        const { revision } = await db.$transaction((tx) => shop.configure(tx, seeded.owner.id, profile.id, { method }));
        await db.$transaction((tx) => shop.approve(tx, 0, profile.id, revision, true));
        return { owner: seeded.owner, biz: profile };
    }
    let n = 0;
    const invoice = (over = {}) => {
        n += 1;
        return db.businessInvoice.create({
            data: { businessProfileId: biz.id, customerId: customer.id, invoiceRef: `H-${Date.now()}-${n}`, status: 'SENT', sentAt: new Date(), currency: 'GHS', billTotalGhs: '45.10', subtotalUsdc: 0, billTotalUsdc: 0, ...over },
        });
    };
    const token = (user) => jwt.sign({ id: user.id, role: user.role, tokenVersion: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const call = (user, method, where) => request(app)[method](`/api${where}`).set('Authorization', `Bearer ${token(user)}`);
    const at = (bill) => `/external-payments/bills/INVOICE/${bill.id}`;
    const see = async (user, bill) => (await call(user, 'get', at(bill))).body.payment;
    const prove = async (bill, amount) => {
        const now = await see(customer, bill);
        n += 1;
        return call(customer, 'post', `${at(bill)}/proof/details`).send({ version: now.version, revision: now.details.revision, amount: amount ?? now.due, transactionId: `H.${Date.now()}.${n}`, readBy: 'TYPED' }).expect(200);
    };
    const confirm = async (bill, who = owner) => {
        const now = await see(who, bill);
        return call(who, 'post', `${at(bill)}/review`).send({ version: now.version, type: 'CONFIRM', received: now.expected, checkedExternally: true }).expect(200);
    };
    const historyOf = async (bill) => (await call(owner, 'get', `${at(bill)}/history`)).body;

    test('issued, shown, proof, confirmed: each entry holds on to the one before', async () => {
        const bill = await invoice();
        await see(customer, bill);
        await see(customer, bill);
        await prove(bill);
        await confirm(bill);
        const { history, intact, fingerprint } = await historyOf(bill);
        expect(history.map((h) => h.action)).toEqual(['ISSUED', 'DETAILS_SHOWN', 'PROOF_SENT', 'CONFIRMED']);
        expect(history[0]).toMatchObject({ amount: '45.10', reason: bill.sentAt.toISOString() });
        expect(intact).toBe(true);
        expect(new Set(history.map((h) => h.hash)).size).toBe(4);
        expect(fingerprint).toBe(history[3].hash);
        // Both sides hold the newest fingerprint.
        expect((await see(customer, bill)).fingerprint).toBe(fingerprint);
        expect((await see(owner, bill)).fingerprint).toBe(fingerprint);
        const seen = (await call(admin, 'get', `/admin/outside-payments/INVOICE/${bill.id}/history`)).body;
        expect(seen).toMatchObject({ success: true, reference: bill.invoiceRef, intact: true, fingerprint });
        expect((await call(customer, 'get', `/admin/outside-payments/INVOICE/${bill.id}/history`)).status).toBe(403);
    });

    test('entries cannot be changed or taken out, and it shows when somebody gets around that', async () => {
        const spoil = {
            changed: (id) => db.$executeRaw`UPDATE "ShopPaymentActivity" SET amount=1 WHERE id=${id}`,
            'taken out': (id) => db.$executeRaw`DELETE FROM "ShopPaymentActivity" WHERE id=${id}`,
            'moved in time': (id) => db.$executeRaw`UPDATE "ShopPaymentActivity" SET created=created - interval '1 day' WHERE id=${id}`,
        };
        for (const [what, how] of Object.entries(spoil)) {
            const bill = await invoice();
            await prove(bill);
            await confirm(bill);
            const [{ id }] = await db.$queryRaw`SELECT id FROM "ShopPaymentActivity" WHERE "billId"=${bill.id} AND action='PROOF_SENT'`;
            await expect(how(id)).rejects.toThrow(/PAYMENT_HISTORY_IS_KEPT/);
            expect((await historyOf(bill)).intact).toBe(true);
            await db.$executeRawUnsafe('ALTER TABLE "ShopPaymentActivity" DISABLE TRIGGER azm_payment_entry_keep');
            try { await how(id); } finally { await db.$executeRawUnsafe('ALTER TABLE "ShopPaymentActivity" ENABLE TRIGGER azm_payment_entry_keep'); }
            expect([what, (await historyOf(bill)).intact]).toEqual([what, false]);
        }
    });

    test('many entries at once still make one chain, and a bill let go says so', async () => {
        const bill = await invoice();
        const { log } = require('../services/outsidePayments/record');
        await Promise.all(Array.from({ length: 12 }, (_, i) => db.$transaction((tx) => log(tx, { actor: owner.id, action: `NOTE_${i}`, business: biz.id, bill: { kind: 'INVOICE', id: bill.id } }))));
        const { history, intact } = await historyOf(bill);
        expect([history.length, intact]).toEqual([12, true]);

        n += 1;
        const order = await db.businessOrder.create({
            data: { businessProfileId: biz.id, customerId: customer.id, orderRef: `H-O-${Date.now()}-${n}`, title: 'Cloth', status: 'AWAITING_PAYMENT', currency: 'GHS', amountGhs: '5.00', paymentMode: 'DIRECT', expiresAt: new Date(Date.now() - 3600000) },
        });
        await require('../services/orderExpiryService').sweepUnpaidOrders(db);
        const released = (await call(owner, 'get', `/external-payments/bills/ORDER/${order.id}/history`)).body;
        expect(released.history.map((h) => [h.action, h.actor, h.reason])).toEqual([['RELEASED', 0, 'UNPAID_TIMEOUT']]);
    });

    test('the totals add up to the rows, count only what is confirmed, and take back what was taken back', async () => {
        const totals = async (query = '') => (await call(admin, 'get', `/admin/outside-payments/totals${query}`)).body;
        const cents = (text) => Math.round(Number(text) * 100);
        const before = await totals();
        const [first, second, open, undone, byHand] = [await invoice(), await invoice({ billTotalGhs: '0.33' }), await invoice(), await invoice({ billTotalGhs: '7.00' }), await invoice({ billTotalGhs: '100.00' })];
        for (const bill of [first, second]) { await prove(bill); await confirm(bill); }
        await prove(open);
        const invoices = require('../services/invoiceOutsidePaymentService');
        const by = { businessProfileId: biz.id, actor: { id: owner.id, name: owner.username } };
        for (const bill of [undone, byHand]) await invoices.markPaid(db, { invoiceId: bill.id, method: 'CASH', ...by });
        await invoices.undoMarkPaid(db, { invoiceId: undone.id, ...by });
        // Marked before income lines existed: no line, still an invoice paid today.
        await invoice({ status: 'PAID', paidAt: new Date(), paymentMethod: 'BANK', customerPaidGhs: '20.00', billTotalGhs: '20.00' });
        // Neither of these counts: a testing shop, and an invoice paid in Azaman.
        await invoice({ status: 'PAID', paidAt: new Date(), paymentMethod: null, payTxHash: `x-${Date.now()}`, customerPaidGhs: '999.00' });
        const real = { owner, biz };
        ({ owner, biz } = await business('RETAIL'));
        await db.businessProfile.update({ where: { id: biz.id }, data: { isTesting: true } });
        const test = await invoice();
        const seen = await see(customer, test);
        await call(customer, 'post', `${at(test)}/proof/details`).send({ version: 0, revision: seen.details.revision, amount: '45.10', readBy: 'TYPED' }).expect(200);
        await confirm(test);
        ({ owner, biz } = real);

        const after = await totals();
        expect(after).toMatchObject({ success: true, source: 'OUTSIDE', currency: 'GHS', from: today(), to: today() });
        const added = (path) => path(after) - path(before);
        expect(added((t) => cents(t.confirmed.amountGhs))).toBe(4510 + 33 + 10000 + 2000);
        expect(added((t) => t.confirmed.payments)).toBe(4);
        expect(added((t) => cents(t.confirmed.takenBack.amountGhs))).toBe(700);
        expect(added((t) => cents(t.unconfirmed.amountGhs))).toBe(4510);
        expect(added((t) => t.unconfirmed.payments)).toBe(1);
        expect(after.byBusiness.find((b) => b.id === biz.id)).toMatchObject({ payments: 4, amountGhs: '165.43', bizId: biz.bizId });
        for (const part of ['byDay', 'byVertical', 'byKind', 'byMethod']) {
            expect([part, after[part].reduce((sum, row) => sum + cents(row.amountGhs), 0)]).toEqual([part, cents(after.confirmed.amountGhs)]);
            expect([part, after[part].reduce((sum, row) => sum + row.payments, 0)]).toEqual([part, after.confirmed.payments]);
        }
        expect(after.byVertical.map((v) => v.vertical)).toContain('SHOP');

        // Against the rows, and against the admin page's own count of invoices paid today.
        let rows = [];
        for (let page = 0, more = true; more; page += 1) {
            const body = (await call(admin, 'get', `/admin/outside-payments/rows?page=${page}`)).body;
            rows = rows.concat(body.rows);
            more = body.more;
        }
        const standing = rows.filter((r) => !r.takenBack);
        expect(standing).toHaveLength(after.confirmed.payments);
        expect(standing.reduce((sum, r) => sum + cents(r.amountGhs), 0)).toBe(cents(after.confirmed.amountGhs));
        const paidToday = await db.businessInvoice.count({
            where: { status: 'PAID', paidAt: { gte: new Date(`${today()}T00:00:00Z`) }, payTxHash: null, currency: 'GHS', dineInTab: { is: null }, businessProfileId: biz.id },
        });
        expect(standing.filter((r) => r.kind === 'INVOICE' && r.bizId === biz.bizId)).toHaveLength(paidToday);
    });

    test('money that goes back is never counted as confirmed', async () => {
        const totals = async () => (await call(admin, 'get', '/admin/outside-payments/totals')).body;
        const before = await totals();
        const bill = await invoice({ status: 'VOIDED', voidedAt: new Date() });
        await call(customer, 'post', `${at(bill)}/proof/details`).send({ version: 0, late: true, amount: '45.10', transactionId: `B.${Date.now()}`, readBy: 'TYPED' }).expect(200);
        await call(owner, 'post', `${at(bill)}/review`).send({ version: 1, type: 'CONFIRM', received: '45.10', checkedExternally: true, then: 'REFUND' }).expect(200);
        const after = await totals();
        expect(after.confirmed).toEqual(before.confirmed);
        expect(after.refundsOwed.payments).toBe(before.refundsOwed.payments + 1);
    });

    test('days are asked for as days, by those who may see reports', async () => {
        const ask = (user, query) => call(user, 'get', `/admin/outside-payments/totals${query}`);
        expect((await ask(admin, '?from=2026-13-01')).body.code).toBe('INVALID_PERIOD');
        expect((await ask(admin, '?from=2026-12-02&to=2026-12-01')).status).toBe(400);
        expect((await ask(admin, '?from=2020-01-01&to=2026-12-01')).status).toBe(400);
        expect((await ask(admin, '?from=2019-01-01&to=2019-01-31')).body).toMatchObject({ confirmed: { payments: 0, amountGhs: '0.00' }, byDay: [], byBusiness: [] });
        expect((await ask(customer, '')).status).toBe(403);
    });
});
