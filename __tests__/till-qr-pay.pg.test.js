/**
 * Azaman pay by QR at the till, end to end on real PostgreSQL, through the
 * real routers (business side and customer side) and the real second factor.
 *
 * WHAT THIS PROVES:
 *   • the till offers only the ways to pay that are switched on, and says why
 *     one is off; an admin can stop cash for one business (audited) and the
 *     cash sale is then refused with POS_CASH_OFF;
 *   • a QR sale is priced in cedis when rung up and writes NO order and takes
 *     NO stock until it is paid;
 *   • paying it (password second factor) debits the customer's cedi wallet by
 *     the sale plus the cedi escrow fee, funds a cedi escrow held for the
 *     store, writes the customer's order as handed over, takes the stock,
 *     writes the store's INCOME/SALES cedi row, and the store's sales report
 *     counts it as a counter sale; the wallets and holds reconcile;
 *   • the normal release rules then pay the store (the timed release);
 *   • a second payment, an expired code, a cancelled sale, a wrong password
 *     and a short wallet each change nothing.
 */
const request = require('supertest');
const express = require('express');
const bcrypt = require('bcryptjs');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__TILL_QR_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});
// KYC is its own gate with its own tests; these users are not KYC'd.
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));

const { PrismaClient, Prisma } = require('@prisma/client');
const businessOSRoutes = require('../routes/businessOSRoutes');
const businessOSPosRoutes = require('../routes/businessOSPosRoutes');
const tillPayRoutes = require('../routes/tillPayRoutes');
const businessAdminCtrl = require('../controllers/businessAdminController');
const priceService = require('../services/businessPriceService');
const businessOrderService = require('../services/businessOrderService');
const { getAnalytics } = require('../services/storefrontService');
const overlay = require('../infra/install-business-currency-overlay');
const { TILL_QR_SALE_DDL } = require('../infra/lib/tillQrSaleDdl');
const {
    creditNativeGhs, ghsWalletReconciliation, ghsEscrowHoldReconciliation,
} = require('../src/services/nativeGhsWalletService');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[till-qr-pay.pg] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

const D = (v) => new Prisma.Decimal(String(v));
const CONTRACT = overlay.SQL_FILES.find((f) => f.endsWith('2026-12-07-smart-escrow-currency-contract.sql'));
const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };
const PASSWORD = 'counter-pass-1';

run('Azaman pay by QR at the till (real PostgreSQL)', () => {
    let db;
    let app;
    let seq = 0;
    let previous = null;
    let passwordHash;
    const stamp = String(Date.now()).slice(-7);
    const NAME = 'TillQr Test';

    const as = (user) => { global.__TILL_QR_USER__ = user ? { id: user.id, username: user.username } : null; };

    beforeAll(async () => {
        db = new PrismaClient();
        for (const sql of overlay.statementsFromFile(CONTRACT)) {
            // eslint-disable-next-line no-await-in-loop
            await db.$executeRawUnsafe(sql);
        }
        // The installer is idempotent: running it on a converged database is a no-op.
        for (const sql of TILL_QR_SALE_DDL) {
            // eslint-disable-next-line no-await-in-loop
            await db.$executeRawUnsafe(sql);
        }
        const gs = await db.globalSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
        previous = {
            posCashTillEnabled: gs.posCashTillEnabled,
            tillQrPayEnabled: gs.tillQrPayEnabled,
            nativeGhsPurchaseEnabled: gs.nativeGhsPurchaseEnabled,
            smartEscrowFeePctGhs: gs.smartEscrowFeePctGhs,
        };
        await db.globalSettings.update({
            where: { id: 1 },
            data: { posCashTillEnabled: true, tillQrPayEnabled: true, nativeGhsPurchaseEnabled: true, smartEscrowFeePctGhs: '0.01' },
        });
        passwordHash = await bcrypt.hash(PASSWORD, 4);

        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/business-os', businessOSPosRoutes);
        app.use('/api/business-os', businessOSRoutes);
        app.use('/api/till-pay', tillPayRoutes);
        app.patch('/api/admin/businesses/:bizId/till', businessAdminCtrl.setBusinessTill);
    });

    afterAll(async () => {
        await flush();
        if (db) {
            await db.globalSettings.update({ where: { id: 1 }, data: previous });
            await db.$disconnect();
        }
    });
    afterEach(flush);

    async function seed({ walletGhs = '5000.00', stockQty = 4 } = {}) {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        const owner = await db.user.create({ data: { username: `tillqr-owner-${tag}`, email: `tillqr-o-${tag}@t.test`, password: passwordHash } });
        const customer = await db.user.create({
            data: { username: `tillqr-cust-${tag}`, displayName: 'Ama Mensah', email: `tillqr-c-${tag}@t.test`, password: passwordHash },
        });
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `${NAME} ${tag}`, bizId: `BIZ-TQR-${tag}`, category: 'RETAIL', kybStatus: 'VERIFIED', isVerified: true },
        });
        const phone = await db.businessProduct.create({
            data: {
                businessProfileId: profile.id, name: 'Tecno Spark 20', slug: `tillqr-phone-${tag}`,
                priceUsdc: D('999'), stockQty, barcode: `6900000${tag.replace(/\D/g, '')}`,
            },
        });
        await db.$transaction((tx) => priceService.setPrice(tx, {
            businessProductId: phone.id, amountGhs: '1850.00', confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
        }));
        if (D(walletGhs).gt(0)) {
            await db.$transaction((tx) => creditNativeGhs({ tx, userId: customer.id, amountGhs: walletGhs, idempotencyKey: `test:tillqr:seed:${tag}` }));
        }
        return { owner, customer, profile, phone, tag };
    }

    const wallet = async (id) => D((await db.user.findUnique({ where: { id }, select: { nativeGhsBalance: true } })).nativeGhsBalance).toFixed(2);
    const stock = async (id) => (await db.businessProduct.findUnique({ where: { id }, select: { stockQty: true } })).stockQty;
    const ordersOf = (profile) => db.businessOrder.count({ where: { businessProfileId: profile.id } });
    const tokenOf = (sale) => sale.qrText.replace('azaman-till:v1:', '');

    async function startSale(ctx, { quantity = 1, key = `qr-${ctx.tag}-${Math.random()}` } = {}) {
        as(ctx.owner);
        const res = await request(app).post('/api/business-os/pos/qr-sale')
            .send({ items: [{ productId: ctx.phone.id, quantity }], idempotencyKey: key });
        return res;
    }

    const pay = (ctx, token, body = { password: PASSWORD }) => {
        as(ctx.customer);
        return request(app).post(`/api/till-pay/${token}/pay`).send(body);
    };

    async function expectReconciled(escrowId, ...userIds) {
        for (const userId of userIds) {
            // eslint-disable-next-line no-await-in-loop
            const r = await ghsWalletReconciliation({ db, userId });
            expect({ userId, reconciled: r.reconciled }).toEqual({ userId, reconciled: true });
        }
        const holds = await ghsEscrowHoldReconciliation({ db, escrowId });
        expect(holds.exceptions).toEqual([]);
        expect(holds.reconciled).toBe(true);
    }

    test('the till says how it can be paid, and an admin can stop cash for one business', async () => {
        const ctx = await seed();
        as(ctx.owner);
        let res = await request(app).get('/api/business-os/pos/settlement');
        expect(res.body).toEqual({ success: true, available: true, currency: 'GHS', methods: ['CASH', 'AZAMAN_QR'], why: { cash: null, qr: null } });

        res = await request(app).get('/api/business-os/pos/settings');
        expect(res.body).toEqual({ success: true, settings: { cash: true, qr: true }, allowed: { cash: true, qr: true } });

        // The business turns QR off at its own till.
        res = await request(app).patch('/api/business-os/pos/settings').send({ qr: false });
        expect(res.status).toBe(200);
        expect(res.body.settings).toEqual({ cash: true, qr: false });
        res = await request(app).get('/api/business-os/pos/settlement');
        expect(res.body).toMatchObject({ methods: ['CASH'], why: { cash: null, qr: 'OFF_BUSINESS' } });
        res = await startSale(ctx);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'POS_QR_OFF', why: 'OFF_BUSINESS' });
        expect(await db.tillQrSale.count({ where: { businessProfileId: ctx.profile.id } })).toBe(0);
        res = await request(app).patch('/api/business-os/pos/settings').send({ qr: 'yes' });
        expect(res.status).toBe(400);

        // An admin stops cash for this business (audited); the business's own
        // switch cannot turn it back on.
        global.__TILL_QR_USER__ = { id: 1, username: 'admin' };
        const out = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await businessAdminCtrl.setBusinessTill({ app: { get: () => db }, params: { bizId: ctx.profile.bizId }, body: { cashAllowed: false }, user: { id: 1, username: 'admin' }, ip: '127.0.0.1' }, out);
        expect(out.statusCode).toBe(200);
        expect(out.body.business).toMatchObject({ id: ctx.profile.id, bizId: ctx.profile.bizId, adminTill: { cashAllowed: false } });
        const auditRow = await db.auditLog.findFirst({ where: { targetId: ctx.profile.id, action: 'BUSINESS_TILL_CASH_STOPPED' } });
        expect(auditRow.metadata).toMatchObject({ before: { cashAllowed: true }, after: { cashAllowed: false } });
        // The rest of businessMeta is kept.
        const meta = (await db.businessProfile.findUnique({ where: { id: ctx.profile.id }, select: { businessMeta: true } })).businessMeta;
        expect(meta).toEqual({ till: { qr: false }, adminTill: { cashAllowed: false } });

        as(ctx.owner);
        res = await request(app).get('/api/business-os/pos/settlement');
        expect(res.body).toEqual({ success: true, available: false, currency: 'GHS', methods: [], why: { cash: 'OFF_ADMIN', qr: 'OFF_BUSINESS' } });
        res = await request(app).get('/api/business-os/pos/settings');
        expect(res.body).toMatchObject({ settings: { cash: true, qr: false }, allowed: { cash: false, qr: true } });
        res = await request(app).post('/api/business-os/pos/order')
            .send({ items: [{ productId: ctx.phone.id, quantity: 1 }], paymentMethod: 'CASH', cashGiven: '2000.00', idempotencyKey: `cash-${ctx.tag}` });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'POS_CASH_OFF', why: 'OFF_ADMIN' });
        expect(await ordersOf(ctx.profile)).toBe(0);
        expect(await stock(ctx.phone.id)).toBe(4);

        // The barcode lookup answers in cedis, with isAvailable.
        res = await request(app).get('/api/business-os/retail/products/lookup').query({ barcode: ctx.phone.barcode });
        expect(res.body).toMatchObject({ success: true, id: ctx.phone.id, priceGhs: '1850.00', stockQty: 4, isAvailable: true });
    });

    test('scan, QR, pay: the wallet pays, the escrow holds, the order and stock and books follow, the report counts it', async () => {
        const ctx = await seed();
        const started = await startSale(ctx, { quantity: 2 });
        expect(started.status).toBe(201);
        const { sale } = started.body;
        expect(sale).toMatchObject({
            orderRef: expect.stringMatching(/^POS-/), status: 'WAITING', currency: 'GHS',
            amountGhs: '3700.00', subtotalGhs: '3700.00', taxGhs: '0.00',
            lines: [{ productId: ctx.phone.id, name: 'Tecno Spark 20', quantity: 2, unitPriceGhs: '1850.00', lineTotalGhs: '3700.00' }],
            qrText: expect.stringMatching(/^azaman-till:v1:[A-Za-z0-9_-]{43}$/),
            customerName: null, paidAt: null,
        });
        expect(new Date(sale.expiresAt).getTime() - Date.now()).toBeGreaterThan(9 * 60 * 1000);
        // Nothing is an order yet, and no stock moved.
        expect(await ordersOf(ctx.profile)).toBe(0);
        expect(await stock(ctx.phone.id)).toBe(4);

        // The same key again is the same sale.
        as(ctx.owner);
        const replay = await request(app).post('/api/business-os/pos/qr-sale')
            .send({ items: [{ productId: ctx.phone.id, quantity: 2 }], idempotencyKey: (await db.tillQrSale.findUnique({ where: { id: sale.id } })).idempotencyKey });
        expect(replay.status).toBe(200);
        expect(replay.body).toMatchObject({ duplicate: true, sale: { id: sale.id, qrText: sale.qrText } });

        // The customer reads what they scanned: the sale, and the fee (1%).
        const token = tokenOf(sale);
        as(ctx.customer);
        let res = await request(app).get(`/api/till-pay/${token}`);
        expect(res.status).toBe(200);
        expect(res.body.sale).toMatchObject({
            storeName: ctx.profile.businessName, storeId: ctx.profile.id, orderRef: sale.orderRef,
            amountGhs: '3700.00', taxGhs: '0.00', feeGhs: '37.00', payGhs: '3737.00', status: 'WAITING',
        });

        // A wrong password changes nothing.
        res = await pay(ctx, token, { password: 'wrong' });
        expect(res.status).toBe(401);
        expect(await wallet(ctx.customer.id)).toBe('5000.00');
        expect((await db.tillQrSale.findUnique({ where: { id: sale.id } })).status).toBe('WAITING');

        // Pay.
        res = await pay(ctx, token);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            success: true,
            sale: { status: 'PAID', amountGhs: '3700.00', feeGhs: '37.00', paidGhs: '3737.00', orderRef: sale.orderRef },
            order: { orderRef: sale.orderRef },
        });
        const { order } = res.body;
        expect(await wallet(ctx.customer.id)).toBe('1263.00');
        expect(await stock(ctx.phone.id)).toBe(2);

        const orderRow = await db.businessOrder.findUnique({ where: { id: order.id }, include: { items: true, escrow: true } });
        expect(orderRow).toMatchObject({
            customerId: ctx.customer.id, status: 'DELIVERED', currency: 'GHS', amountUsdc: null,
            paymentMethod: 'AZAMAN_QR', escrowId: order.escrowId,
        });
        expect(D(orderRow.amountGhs).toFixed(2)).toBe('3700.00');
        expect(orderRow.deliveredAt).not.toBeNull();
        expect(orderRow.items).toHaveLength(1);
        expect(orderRow.items[0]).toMatchObject({ quantity: 2, unitPrice: null, lineTotal: null });
        expect(D(orderRow.items[0].lineTotalGhs).toFixed(2)).toBe('3700.00');
        expect(orderRow.escrow).toMatchObject({ status: 'FUNDED', currency: 'GHS', payerId: ctx.customer.id, payeeId: ctx.owner.id, payeeSatisfied: true, payerSatisfied: false, fundingSource: 'GHS_WALLET' });

        const books = await db.businessLedgerEntry.findMany({ where: { businessProfileId: ctx.profile.id } });
        expect(books).toHaveLength(1);
        expect(books[0]).toMatchObject({ type: 'INCOME', category: 'SALES', currency: 'GHS', amount: null, sourceType: 'POS_SALE', sourceId: order.id });
        expect(D(books[0].amountGhs).toFixed(2)).toBe('3700.00');
        expect(books[0].metadata).toMatchObject({ paymentMethod: 'AZAMAN_QR', settlement: 'CEDI_ESCROW', escrowId: order.escrowId });

        // The till sees it paid, by name.
        as(ctx.owner);
        res = await request(app).get(`/api/business-os/pos/qr-sale/${sale.id}`);
        expect(res.body.sale).toMatchObject({ status: 'PAID', customerName: 'Ama Mensah', qrText: null, orderId: order.id });
        expect(res.body.sale.paidAt).toBeTruthy();

        // The store's sales report counts it as a counter sale.
        const { orderStats } = await getAnalytics(db, ctx.profile.id, { days: 1 });
        expect(orderStats).toMatchObject({ counterOrders: 1, onlineOrders: 0, counterRevenueGhs: '3700.00', revenueGhs: '3700.00' });

        // Paying twice is refused and charges nothing; so is cancelling a paid sale.
        res = await pay(ctx, token);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'TILL_SALE_ALREADY_PAID', paidByYou: true });
        expect(await wallet(ctx.customer.id)).toBe('1263.00');
        expect(await stock(ctx.phone.id)).toBe(2);
        as(ctx.owner);
        res = await request(app).post(`/api/business-os/pos/qr-sale/${sale.id}/cancel`);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('TILL_SALE_ALREADY_PAID');

        await expectReconciled(order.escrowId, ctx.customer.id);

        // The normal release rules: 72 hours after hand-over the store is paid.
        const swept = await businessOrderService.releaseDeliveredOrders(db, { now: Date.now() + 73 * 60 * 60 * 1000 });
        expect(swept.releasedOrders).toContain(order.id);
        expect((await db.businessOrder.findUnique({ where: { id: order.id } })).status).toBe('COMPLETED');
        expect(await wallet(ctx.owner.id)).toBe('3700.00');
        await expectReconciled(order.escrowId, ctx.customer.id, ctx.owner.id);
    });

    test('two payers at once: exactly one pays', async () => {
        const ctx = await seed();
        const other = await db.user.create({ data: { username: `tillqr-cust2-${ctx.tag}`, email: `tillqr-c2-${ctx.tag}@t.test`, password: passwordHash } });
        await db.$transaction((tx) => creditNativeGhs({ tx, userId: other.id, amountGhs: '5000.00', idempotencyKey: `test:tillqr:seed2:${ctx.tag}` }));
        const { sale } = (await startSale(ctx)).body;
        const token = tokenOf(sale);
        const results = [];
        for (const payer of [ctx.customer, other]) {
            as(payer);
            // eslint-disable-next-line no-await-in-loop
            results.push(await request(app).post(`/api/till-pay/${token}/pay`).send({ password: PASSWORD }));
        }
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(results[1].body).toMatchObject({ code: 'TILL_SALE_ALREADY_PAID', paidByYou: false });
        expect(await wallet(other.id)).toBe('5000.00');
        expect(await ordersOf(ctx.profile)).toBe(1);
        expect(await stock(ctx.phone.id)).toBe(3);
    });

    test('an expired code is refused and nothing is written', async () => {
        const ctx = await seed();
        const { sale } = (await startSale(ctx)).body;
        await db.$executeRawUnsafe(`UPDATE "TillQrSale" SET "expiresAt" = now() - interval '1 second' WHERE id = $1`, sale.id);
        const token = tokenOf(sale);
        as(ctx.customer);
        let res = await request(app).get(`/api/till-pay/${token}`);
        expect(res.status).toBe(410);
        expect(res.body.code).toBe('TILL_SALE_EXPIRED');
        res = await pay(ctx, token);
        expect(res.status).toBe(410);
        expect(res.body.code).toBe('TILL_SALE_EXPIRED');
        as(ctx.owner);
        res = await request(app).get(`/api/business-os/pos/qr-sale/${sale.id}`);
        expect(res.body.sale).toMatchObject({ status: 'EXPIRED', qrText: null });
        expect((await db.tillQrSale.findUnique({ where: { id: sale.id } })).status).toBe('EXPIRED');
        expect(await wallet(ctx.customer.id)).toBe('5000.00');
        expect(await ordersOf(ctx.profile)).toBe(0);
        expect(await stock(ctx.phone.id)).toBe(4);
    });

    test('a cancelled sale cannot be paid; an unknown code is a 404', async () => {
        const ctx = await seed();
        const { sale } = (await startSale(ctx)).body;
        as(ctx.owner);
        let res = await request(app).post(`/api/business-os/pos/qr-sale/${sale.id}/cancel`);
        expect(res.status).toBe(200);
        expect(res.body.sale).toMatchObject({ status: 'CANCELLED', qrText: null });
        res = await pay(ctx, tokenOf(sale));
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('TILL_SALE_CANCELLED');
        res = await pay(ctx, 'A'.repeat(43));
        expect(res.status).toBe(404);
        expect(await wallet(ctx.customer.id)).toBe('5000.00');
        expect(await ordersOf(ctx.profile)).toBe(0);
    });

    test('a short wallet is refused and nothing moves; the sale can still be paid after a top-up', async () => {
        const ctx = await seed({ walletGhs: '1860.00' });
        const { sale } = (await startSale(ctx)).body;
        const token = tokenOf(sale);
        // 1850.00 + 1% fee 18.50 = 1868.50 > 1860.00.
        let res = await pay(ctx, token);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'GHS_INSUFFICIENT_BALANCE', requiredGhs: '1868.50' });
        expect(await wallet(ctx.customer.id)).toBe('1860.00');
        expect((await db.tillQrSale.findUnique({ where: { id: sale.id } })).status).toBe('WAITING');
        expect(await ordersOf(ctx.profile)).toBe(0);
        expect(await stock(ctx.phone.id)).toBe(4);
        expect(await db.smartEscrow.count({ where: { payerId: ctx.customer.id } })).toBe(0);

        await db.$transaction((tx) => creditNativeGhs({ tx, userId: ctx.customer.id, amountGhs: '10.00', idempotencyKey: `test:tillqr:top:${ctx.tag}` }));
        res = await pay(ctx, token);
        expect(res.status).toBe(200);
        expect(await wallet(ctx.customer.id)).toBe('1.50');
    });

    test('stock that ran out before payment refuses the payment, nothing charged', async () => {
        const ctx = await seed({ stockQty: 1 });
        const { sale } = (await startSale(ctx)).body;
        await db.businessProduct.update({ where: { id: ctx.phone.id }, data: { stockQty: 0 } });
        const res = await pay(ctx, tokenOf(sale));
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('POS_INSUFFICIENT_STOCK');
        expect(await wallet(ctx.customer.id)).toBe('5000.00');
        expect((await db.tillQrSale.findUnique({ where: { id: sale.id } })).status).toBe('WAITING');
        expect(await ordersOf(ctx.profile)).toBe(0);
    });

    test('the owner cannot pay their own till', async () => {
        const ctx = await seed();
        const { sale } = (await startSale(ctx)).body;
        as(ctx.owner);
        const res = await request(app).post(`/api/till-pay/${tokenOf(sale)}/pay`).send({ password: PASSWORD });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('OWN_STORE');
        expect(await ordersOf(ctx.profile)).toBe(0);
    });
});
