/**
 * Cedi store checkout, phase 1 — the cedi escrow lifecycle on real PostgreSQL.
 *
 * A merchant prices a product in cedis; the customer's order gets a cedi escrow
 * (services/ghsStoreEscrowService), funded from their native cedi wallet and
 * released, refunded or split in cedis. Run against the real schema with the
 * SmartEscrow currency contract applied (the same SQL file the release
 * installer applies), so the CHECK constraints, the Decimal columns and the
 * ledger's unique identities are the database's, not a stub's.
 */
const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[ghs-store-escrow.pg] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

const overlay = require('../infra/install-business-currency-overlay');
const priceSvc = require('../services/businessPriceService');
const escrowService = require('../services/escrowService');
const ghsStore = require('../services/ghsStoreEscrowService');
const ledger = require('../services/ledgerService');
const {
    GHS_WALLET_CODE, creditNativeGhs, ghsWalletReconciliation, ghsEscrowHoldReconciliation,
} = require('../src/services/nativeGhsWalletService');

const D = (v) => new Prisma.Decimal(String(v));
const CONTRACT = overlay.SQL_FILES.find((f) => f.endsWith('2026-12-07-smart-escrow-currency-contract.sql'));
const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

run('cedi store escrow lifecycle (real PostgreSQL)', () => {
    let db;
    let seq = 0;
    let previousSwitch = null;
    const stamp = String(Date.now()).slice(-7);

    beforeAll(async () => {
        db = new PrismaClient();
        for (const sql of overlay.statementsFromFile(CONTRACT)) {
            // eslint-disable-next-line no-await-in-loop
            await db.$executeRawUnsafe(sql);
        }
        await db.$executeRawUnsafe(`ALTER TABLE "GlobalSettings" ADD COLUMN IF NOT EXISTS "nativeGhsPurchaseEnabled" BOOLEAN NOT NULL DEFAULT false`);
        const gs = await db.globalSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
        previousSwitch = gs.nativeGhsPurchaseEnabled;
        await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true, smartEscrowFeePctGhs: null } });
    });

    afterAll(async () => {
        await flush();
        if (db) {
            await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: previousSwitch === true } });
            await db.$disconnect();
        }
    });

    afterEach(flush);

    // Other suites reset the User sequence without removing ledger accounts.
    // Reserve a fresh id before funding so retries cannot inherit an old liability.
    async function freshWalletUserId() {
        for (let attempt = 0; attempt < 1000; attempt += 1) {
            const [{ id }] = await db.$queryRaw`SELECT nextval(pg_get_serial_sequence('"User"', 'id'))::int AS id`;
            const existing = await db.ledgerAccount.findUnique({
                where: { code: GHS_WALLET_CODE(id) }, select: { id: true },
            });
            if (!existing) return id;
        }
        throw new Error('Could not reserve a fresh wallet for the escrow fixture');
    }

    async function seed({ walletGhs = '100.00', priceGhs = '40.00' } = {}) {
        seq += 1;
        const tag = `${stamp}-${seq}`;
        const owner = await db.user.create({ data: { id: await freshWalletUserId(), username: `ghs-esc-owner-${tag}`, email: `ghs-esc-o-${tag}@t.test`, password: 'x' } });
        const customer = await db.user.create({ data: { id: await freshWalletUserId(), username: `ghs-esc-cust-${tag}`, email: `ghs-esc-c-${tag}@t.test`, password: 'x' } });
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `GHS Escrow Test ${tag}`, bizId: `BIZ-GHSE-${tag}`, category: 'FOOD_BEVERAGE' },
        });
        const product = await db.businessProduct.create({
            data: { businessProfileId: profile.id, name: `GHS escrow product ${tag}`, slug: `ghs-escrow-test-${tag}`, priceUsdc: D('10.50') },
        });
        await db.$transaction((tx) => priceSvc.setPrice(tx, {
            businessProductId: product.id, amountGhs: priceGhs, confirmedByType: 'BUSINESS', confirmedById: 'test-owner', confirm: true,
        }));
        if (D(walletGhs).gt(0)) {
            await db.$transaction((tx) => creditNativeGhs({ tx, userId: customer.id, amountGhs: walletGhs, idempotencyKey: `test:ghs-esc:seed:${tag}` }));
        }
        const { order, escrow } = await ghsStore.createGhsStoreOrder(db, {
            businessProfileId: profile.id, customerId: customer.id, productId: product.id, title: `GHS escrow test order ${tag}`,
        });
        return { owner, customer, profile, product, order, escrow };
    }

    const wallet = async (id) => D((await db.user.findUnique({ where: { id }, select: { nativeGhsBalance: true } })).nativeGhsBalance).toFixed(2);

    async function expectReconciled(escrowId, ...userIds) {
        for (const userId of userIds) {
            // eslint-disable-next-line no-await-in-loop
            const r = await ghsWalletReconciliation({ db, userId });
            expect({ userId, reconciled: r.reconciled }).toEqual({ userId, reconciled: true });
        }
        const holds = await ghsEscrowHoldReconciliation({ db, escrowId });
        expect(holds.exceptions).toEqual([]);
        expect(holds.reconciled).toBe(true);
        const postingsFor = await db.ledgerTransaction.findMany({ where: { relatedEntityId: escrowId }, select: { id: true } });
        for (const { id } of postingsFor) {
            // eslint-disable-next-line no-await-in-loop
            const lines = await db.journalEntry.findMany({ where: { ledgerTransactionId: id } });
            const debit = lines.reduce((a, l) => a.plus(l.debit), D(0));
            const credit = lines.reduce((a, l) => a.plus(l.credit), D(0));
            expect(debit.eq(credit)).toBe(true);
        }
    }

    test('order → cedi escrow → fund → both satisfied → the merchant cedi wallet is paid', async () => {
        const { owner, customer, order, escrow } = await seed();
        expect(order.currency).toBe('GHS');
        expect(escrow).toEqual(expect.objectContaining({ currency: 'GHS', amountUsdc: null, feeUsdc: null }));
        expect(D(escrow.feeGhs).toFixed(2)).toBe('0.20');

        const funded = await escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id });
        expect(funded.escrow).toEqual(expect.objectContaining({ status: 'FUNDED', fundingSource: 'GHS_WALLET' }));
        expect(await wallet(customer.id)).toBe('59.80');

        await escrowService.markSatisfied(db, { escrowId: escrow.id, userId: owner.id });
        const done = await escrowService.markSatisfied(db, { escrowId: escrow.id, userId: customer.id });
        expect(done.settled).toBe(true);
        expect(await wallet(owner.id)).toBe('40.00');
        const merchant = await db.user.findUnique({ where: { id: owner.id }, select: { availableBalance: true } });
        expect(D(merchant.availableBalance).toFixed(2)).toBe('0.00');
        await expectReconciled(escrow.id, customer.id, owner.id);
    });

    test('the order read carries the escrow currency and its cedi amount and fee', async () => {
        const orderSvc = require('../services/businessOrderService');
        const { order } = await seed();
        const read = JSON.parse(JSON.stringify(await orderSvc.getOrder(db, { orderId: order.id })));
        expect(read.escrow).toEqual(expect.objectContaining({
            currency: 'GHS', amountGhs: '40', feeGhs: '0.2', amountUsdc: null, feeUsdc: null,
        }));
    });

    test('a short wallet is refused and nothing moves; a replayed fund moves nothing twice', async () => {
        const { customer, escrow } = await seed({ walletGhs: '40.10' });
        await expect(escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id })).rejects.toMatchObject({ code: 'GHS_INSUFFICIENT_BALANCE' });
        expect((await db.smartEscrow.findUnique({ where: { id: escrow.id } })).status).toBe('DRAFT');
        expect(await wallet(customer.id)).toBe('40.10');

        await db.$transaction((tx) => creditNativeGhs({ tx, userId: customer.id, amountGhs: '1.00', idempotencyKey: `test:ghs-esc:top:${escrow.id}` }));
        await escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id });
        await expect(escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id })).rejects.toThrow(/cannot be funded from status FUNDED/);
        expect(await wallet(customer.id)).toBe('0.90');
        await expectReconciled(escrow.id, customer.id);
    });

    test('two concurrent funds: one wins, one debit', async () => {
        const { customer, escrow } = await seed();
        const results = await Promise.allSettled([
            escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id }),
            escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id }),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(await wallet(customer.id)).toBe('59.80');
        await expectReconciled(escrow.id, customer.id);
    });

    test('dispute → SPLIT shares the cedis; dispute → FULL_REFUND returns price and fee', async () => {
        const a = await seed({ priceGhs: '33.33' });
        await escrowService.fundEscrow(db, { escrowId: a.escrow.id, payerId: a.customer.id });
        await escrowService.raiseDispute(db, { escrowId: a.escrow.id, raisedById: a.customer.id, reason: 'not as described' });
        await escrowService.resolveDispute(db, { escrowId: a.escrow.id, adminId: a.owner.id, ruling: 'SPLIT', payerPct: 50, payeePct: 50 });
        // 33.33 / 2 = 16.665 → 16.67 to the payer, 16.66 to the payee.
        expect(await wallet(a.owner.id)).toBe('16.66');
        expect(await wallet(a.customer.id)).toBe(D('100').minus('33.33').minus('0.17').plus('16.67').toFixed(2));
        await expectReconciled(a.escrow.id, a.customer.id, a.owner.id);

        const b = await seed();
        await escrowService.fundEscrow(db, { escrowId: b.escrow.id, payerId: b.customer.id });
        await escrowService.raiseDispute(db, { escrowId: b.escrow.id, raisedById: b.customer.id, reason: 'never arrived' });
        await escrowService.resolveDispute(db, { escrowId: b.escrow.id, adminId: b.owner.id, ruling: 'FULL_REFUND' });
        expect(await wallet(b.customer.id)).toBe('100.00');
        await expectReconciled(b.escrow.id, b.customer.id);
    });

    test('the database refuses a cedi escrow that carries USDC, and a funding source on a USDC escrow', async () => {
        const { escrow } = await seed();
        await expect(db.$executeRawUnsafe(`UPDATE "SmartEscrow" SET "amountUsdc" = 1 WHERE "id" = $1`, escrow.id)).rejects.toThrow(/ck_smartescrow_currency_shape/);
        await expect(db.$executeRawUnsafe(`UPDATE "SmartEscrow" SET "fundingSource" = 'USDC_CONVERTED' WHERE "id" = $1`, escrow.id)).rejects.toThrow(/ck_smartescrow_funding_source/);
        await expect(db.$executeRawUnsafe(`UPDATE "SmartEscrow" SET "currency" = NULL WHERE "id" = $1`, escrow.id)).rejects.toThrow(/ck_smartescrow_currency_shape/);
        // The cedi hold accounts are GHS liabilities in the catalog.
        const funded = await escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: escrow.payerId });
        const acct = await db.ledgerAccount.findUnique({ where: { code: `ghs:escrow:escrow-${funded.escrow.id}:locked` } });
        expect(acct).toEqual(expect.objectContaining({ asset: 'GHS', accountClass: 'LIABILITY' }));
        expect(D((await ledger.accountBalance(db, acct.code)).balance).toFixed(2)).toBe('40.00');
    });

    test('the kill switch off refuses a new cedi order escrow and a fund; nothing is written', async () => {
        const { customer, escrow } = await seed();
        await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: false } });
        try {
            await expect(escrowService.fundEscrow(db, { escrowId: escrow.id, payerId: customer.id })).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
            expect(await wallet(customer.id)).toBe('100.00');
            const before = await db.smartEscrow.count();
            await expect(escrowService.createGhsEscrow(db, { ticketId: escrow.ticketId, payerId: customer.id, payeeId: escrow.payeeId, amountGhs: '1.00' }))
                .rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
            expect(await db.smartEscrow.count()).toBe(before);
        } finally {
            await db.globalSettings.update({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true } });
        }
    });
});
