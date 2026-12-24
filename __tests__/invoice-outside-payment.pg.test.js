/**
 * A shop marks a cedi invoice as paid to it directly, and takes that back, on
 * real PostgreSQL: once whatever the number of requests, with who did it on
 * record, one line in the shop's own income book, and no money row anywhere.
 */
const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[invoice-outside-payment] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;
const PREFIX = 'OutsidePay Test';

run('an invoice paid to the shop directly (real PostgreSQL)', () => {
    let db; let ctrl; let svc; let invoiceSvc;
    let seq = 0;
    let shop; let sent;

    beforeAll(() => {
        db = new PrismaClient();
        ctrl = require('../controllers/businessInvoiceController');
        svc = require('../services/invoiceOutsidePaymentService');
        invoiceSvc = require('../services/businessInvoiceService');
    });

    const cleanup = async () => {
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: PREFIX } }, select: { id: true } });
        const businessProfileId = { in: profiles.map((p) => p.id) };
        await db.dineInTab.deleteMany({ where: { businessProfileId } });
        await db.businessInvoice.deleteMany({ where: { businessProfileId } });
        await db.businessEmployee.deleteMany({ where: { businessProfileId } });
        await db.businessProfile.deleteMany({ where: { id: businessProfileId } });
        await db.user.deleteMany({ where: { username: { startsWith: 'outsidepay-' } } });
    };
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    const user = (kind) => {
        seq += 1;
        const tag = `outsidepay-${kind}${seq}-${Date.now()}`;
        return db.user.create({ data: { username: tag, email: `${tag}@t.test`, password: 'x' } });
    };
    const makeShop = async (extra = {}) => {
        const owner = await user('o');
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `${PREFIX} ${seq}`, bizId: `BIZ-OP-${seq}-${String(Date.now()).slice(-6)}`, category: 'RETAIL', ...extra },
        });
        return { owner, profile, customer: await user('c') };
    };
    const makeInvoice = async ({ currency = 'GHS', send = true } = {}) => {
        const draft = await invoiceSvc.createInvoice(db, {
            businessProfileId: shop.profile.id, customerId: shop.customer.id, currency,
            lineItems: [{ description: 'Panel', quantity: 3, unitPrice: '420.35' }], taxLines: [],
        });
        return send ? invoiceSvc.sendInvoice(db, { invoiceId: draft.id, businessProfileId: shop.profile.id }) : draft;
    };

    beforeEach(async () => { await cleanup(); shop = await makeShop({ adAccentColor: '#14513F' }); sent = []; });

    const call = async (handler, { who = shop.owner, invoiceId, body } = {}) => {
        const values = {
            prisma: db,
            socketio: { to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }) },
            notificationService: { sendNotification: async (n) => { sent.push({ notice: n }); } },
        };
        const out = { status: 200, body: null };
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = JSON.parse(JSON.stringify(b)); return this; } };
        await ctrl[handler]({
            method: handler === 'getInvoice' ? 'GET' : 'POST', originalUrl: '/api/business/invoices', headers: {}, query: {},
            get: () => undefined, app: { get: (k) => values[k] }, user: who, ip: '127.0.0.1', params: { invoiceId }, body,
        }, res);
        await new Promise((resolve) => setImmediate(resolve));
        return out;
    };
    const mark = (invoiceId, body, who) => call('markInvoicePaid', { invoiceId, body, who });
    const undo = (invoiceId, body, who) => call('undoInvoicePaid', { invoiceId, body, who });
    const audits = (targetId) => db.auditLog.findMany({ where: { targetType: 'BUSINESS_INVOICE', targetId }, orderBy: { createdAt: 'asc' } });

    const moneyState = async () => {
        const ids = [shop.owner.id, shop.customer.id];
        const [people, ...counts] = await Promise.all([
            db.user.findMany({
                where: { id: { in: ids } }, orderBy: { id: 'asc' },
                select: { availableBalance: true, escrowLockedBalance: true, azmBalance: true, totalVolumeUsdc: true },
            }),
            db.transactionHistory.count(), db.adminProfitLog.count(), db.azmRewardLog.count(),
            db.journalEntry.count(), db.ledgerTransaction.count(),
            db.storeRewardEvent.count(), db.customerTrustScore.count(),
        ]);
        const fees = await db.systemProfitFees.findUnique({ where: { id: 1 } });
        return JSON.stringify({ people, counts, fees: fees?.balance ?? null });
    };

    // The shop's own income book. It is what the shop says it took; no money moves.
    const book = async (sourceId) => (await db.businessLedgerEntry.findMany({ where: { businessProfileId: shop.profile.id }, orderBy: { createdAt: 'asc' } }))
        .map((e) => { expect(e).toMatchObject({ type: 'INCOME', currency: 'GHS', amount: null, sourceId }); return e.amountGhs.toFixed(2); });

    test('thirty requests at once: one mark, one audit row, one notice, no money row', async () => {
        const invoice = await makeInvoice();
        const before = await moneyState();
        const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => (
            mark(invoice.id, { method: ['CASH', 'MOMO', 'BANK'][i % 3], note: 'Paid at the shop' }))));

        expect(answers.map((a) => a.status)).toEqual(Array(30).fill(200));
        expect(answers.filter((a) => !a.body.alreadyPaid)).toHaveLength(1);
        const row = await db.businessInvoice.findUnique({ where: { id: invoice.id } });
        for (const { body } of answers) {
            expect(body.invoice).toMatchObject({ id: invoice.id, status: 'PAID', paymentMethod: row.paymentMethod, paidAt: row.paidAt.toISOString() });
        }
        expect(row.customerPaidGhs.toFixed(2)).toBe('1261.05');
        expect(row.payTxHash).toBeNull();
        expect(row.customerPaidUsdc).toBeNull();
        expect(Number(row.billTotalUsdc) + Number(row.feeUsdc) + Number(row.tipUsdc)).toBe(0);

        const log = await audits(invoice.id);
        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({ action: 'INVOICE_MARKED_PAID', actorId: shop.owner.id, actorName: shop.owner.username });
        expect(log[0].metadata).toMatchObject({
            businessProfileId: shop.profile.id, method: row.paymentMethod, amountGhs: '1261.05', note: 'Paid at the shop',
        });
        const notices = sent.filter((s) => s.notice);
        expect(notices).toHaveLength(1);
        expect(notices[0].notice.userId).toBe(shop.customer.id);
        expect(notices[0].notice.body).toContain(`${shop.profile.businessName} marked your invoice ${invoice.invoiceRef} as paid: GH₵ 1,261.05`);
        expect(sent.filter((s) => s.event === 'invoice_paid').map((s) => s.room).sort())
            .toEqual([`user_${shop.customer.id}`, `user_${shop.owner.id}`].sort());
        expect(JSON.stringify(sent)).not.toMatch(/usdc/i);
        expect(await moneyState()).toBe(before);
        expect(await book(invoice.id)).toEqual(['1261.05']);
    });

    test('thirty undos at once put it back once; it can then be marked again', async () => {
        const invoice = await makeInvoice();
        await mark(invoice.id, { method: 'MOMO' });
        const before = await moneyState();
        sent = [];
        const answers = await Promise.all(Array.from({ length: 30 }, () => undo(invoice.id, { note: 'Wrong invoice' })));
        expect(answers.map((a) => a.status)).toEqual(Array(30).fill(200));
        expect(answers.filter((a) => !a.body.alreadyOpen)).toHaveLength(1);
        const row = await db.businessInvoice.findUnique({ where: { id: invoice.id } });
        expect(row).toMatchObject({ status: 'SENT', paidAt: null, paymentMethod: null, customerPaidGhs: null });
        expect((await audits(invoice.id)).map((a) => a.action)).toEqual(['INVOICE_MARKED_PAID', 'INVOICE_PAID_MARK_UNDONE']);
        expect(sent.filter((s) => s.notice)).toHaveLength(1);
        expect(sent.filter((s) => s.event).map((s) => s.event).sort())
            .toEqual(['invoice_payment_undone', 'invoice_payment_undone', 'invoice_received']);
        expect(await moneyState()).toBe(before);
        expect(await book(invoice.id)).toEqual(['1261.05', '-1261.05']);
        expect((await mark(invoice.id, { method: 'CASH' })).body.invoice.paymentMethod).toBe('CASH');
        expect(await book(invoice.id)).toEqual(['1261.05', '-1261.05', '1261.05']);
    });

    test('after 24 hours, or when paid in Azaman, it cannot be undone', async () => {
        const invoice = await makeInvoice();
        await mark(invoice.id, { method: 'CASH' });
        await db.businessInvoice.update({ where: { id: invoice.id }, data: { paidAt: new Date(Date.now() - svc.UNDO_WINDOW_MS - 60000) } });
        expect(await undo(invoice.id)).toMatchObject({ status: 409, body: { code: 'UNDO_WINDOW_PASSED' } });
        await db.businessInvoice.update({ where: { id: invoice.id }, data: { paidAt: new Date(), payTxHash: `INV_PAY_${invoice.id}` } });
        expect(await undo(invoice.id)).toMatchObject({ status: 409, body: { code: 'PAID_IN_AZAMAN' } });
        expect((await db.businessInvoice.findUnique({ where: { id: invoice.id } })).status).toBe('PAID');
    });

    test('a draft, a cancelled bill, a USDC bill, a table bill and a wrong method are refused', async () => {
        const draft = await makeInvoice({ send: false });
        expect(await mark(draft.id, { method: 'CASH' })).toMatchObject({ status: 409, body: { code: 'INVOICE_STATE_CHANGED' } });
        await invoiceSvc.voidInvoice(db, { invoiceId: draft.id, businessProfileId: shop.profile.id });
        expect(await mark(draft.id, { method: 'CASH' })).toMatchObject({ status: 409, body: { code: 'INVOICE_STATE_CHANGED' } });
        const dollars = await makeInvoice({ currency: 'USDC' });
        expect(await mark(dollars.id, { method: 'CASH' })).toMatchObject({ status: 409, body: { code: 'INVOICE_NOT_IN_CEDIS' } });
        const invoice = await makeInvoice();
        expect(await mark(invoice.id, { method: 'USDC' })).toMatchObject({ status: 400, body: { code: 'INVALID_METHOD' } });
        await db.dineInTab.create({ data: { businessProfileId: shop.profile.id, customerId: shop.customer.id, currency: 'GHS', status: 'FINALIZED', invoiceId: invoice.id } });
        expect(await mark(invoice.id, { method: 'CASH' })).toMatchObject({ status: 409, body: { code: 'INVOICE_BELONGS_TO_TAB' } });
        await db.businessInvoice.update({ where: { id: invoice.id }, data: { status: 'PAID', paidAt: new Date(), paymentMethod: 'CASH' } });
        expect(await undo(invoice.id)).toMatchObject({ status: 409, body: { code: 'INVOICE_BELONGS_TO_TAB' } });
        expect(sent.filter((s) => s.notice)).toHaveLength(0);
    });

    test('only the shop itself, by someone who may manage invoices', async () => {
        const invoice = await makeInvoice();
        const viewer = await user('v');
        await db.businessEmployee.create({
            data: { businessProfileId: shop.profile.id, userId: viewer.id, status: 'ACTIVE', role: 'STAFF', permissions: ['invoices.view'] },
        });
        const other = await makeShop();
        expect((await mark(invoice.id, { method: 'CASH' }, viewer)).status).toBe(403);
        expect((await mark(invoice.id, { method: 'CASH' }, shop.customer)).status).toBe(404);
        expect((await mark(invoice.id, { method: 'CASH' }, other.owner)).status).toBe(404);
        expect((await db.businessInvoice.findUnique({ where: { id: invoice.id } })).status).toBe('SENT');

        const read = async (who) => (await call('getInvoice', { invoiceId: invoice.id, who })).body;
        expect((await read(viewer)).outsidePayment).toMatchObject({ canMark: false, canUndo: false, recorded: null });
        expect((await read(shop.owner)).outsidePayment).toMatchObject({ canMark: true, methods: ['CASH', 'MOMO', 'BANK'] });
        await mark(invoice.id, { method: 'BANK', note: 'Seen on the statement' });
        const mine = await read(shop.owner);
        expect(mine.outsidePayment).toMatchObject({
            canMark: false, canUndo: true, recorded: { method: 'BANK', by: shop.owner.username, note: 'Seen on the statement' },
        });
        // The customer sees the invoice as paid, and never the shop's note.
        const theirs = await read(shop.customer);
        expect(theirs.invoice).toMatchObject({ status: 'PAID', paymentMethod: 'BANK' });
        expect(theirs.outsidePayment).toBeUndefined();
        expect(JSON.stringify(theirs)).not.toContain('Seen on the statement');
    });

    test('the customer gets the shop colour in the invoice and in their list', async () => {
        const invoice = await makeInvoice();
        const shopOf = async () => [
            (await invoiceSvc.getInvoice(db, { invoiceId: invoice.id })).businessProfile,
            (await invoiceSvc.listInvoicesForCustomer(db, { customerId: shop.customer.id })).invoices[0].businessProfile,
        ];
        for (const s of await shopOf()) {
            expect(s.accentColor).toBe('#14513F');
            expect(s).not.toHaveProperty('adAccentColor');
        }
        await db.businessProfile.update({ where: { id: shop.profile.id }, data: { brandAccentColor: '#7A1F2B' } });
        for (const s of await shopOf()) expect(s.accentColor).toBe('#7A1F2B');
        await db.businessProfile.update({ where: { id: shop.profile.id }, data: { brandAccentColor: null, adAccentColor: null } });
        for (const s of await shopOf()) expect(s.accentColor).toBeNull();
    });

    test('an invoice marked by its shop is not volume Azaman handled', async () => {
        const { VOLUME_SOURCES } = require('../src/lib/feeLabCatalog');
        const range = [new Date(Date.now() - 3600000), new Date(Date.now() + 3600000)];
        const volume = async () => (await db.$queryRaw(VOLUME_SOURCES.invoicesPaid.sql(...range))).length;
        const before = await volume();
        await mark((await makeInvoice()).id, { method: 'CASH' });
        expect(await volume()).toBe(before);
    });

    test('the PDF opens for the shop', async () => {
        const invoice = await makeInvoice();
        const { PassThrough } = require('stream');
        const res = new PassThrough();
        const chunks = [];
        res.setHeader = () => {}; res.headersSent = false;
        res.status = (c) => { throw new Error(`answered ${c}`); };
        res.on('data', (c) => chunks.push(c));
        const ended = new Promise((resolve) => res.on('end', resolve));
        await require('../controllers/invoiceController').downloadInvoicePdf({
            params: { id: invoice.id }, app: { get: () => db }, user: shop.owner, businessProfileId: shop.profile.id,
        }, res);
        await ended;
        expect(Buffer.concat(chunks).subarray(0, 5).toString()).toBe('%PDF-');
    });
});
