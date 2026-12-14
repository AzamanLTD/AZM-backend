// =============================================================================
// Cedi store checkout, phase 1 — the whole lifecycle of a cedi escrow through
// the services, on the REAL ledger (services/ledgerService) over an in-memory
// Prisma that keeps exact Decimals, rolls failed transactions back and runs
// transactions one at a time.
//
//   create → fund (cedi wallet) → release to the merchant's cedi wallet
//   create → fund → refund (fee per the fee-refund rule)
//   create → fund → dispute → FULL_RELEASE | FULL_REFUND | SPLIT
//
// Proved for every path: each posting balances in GHS, the cedi wallets'
// projections equal their ledger liabilities, and the holds reconcile against
// the escrow rows. Also: idempotency, a short wallet, a concurrent double
// fund, the kill switch, the funding source, the fee setting and its fallback.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/businessOrderService', () => ({
    updateOrderStatusFromEscrow: jest.fn(async () => null),
    createGhsOrder: jest.fn(),
}));
jest.mock('../services/bizNotificationService', () => ({ notifyOrderEvent: jest.fn(async () => ({})) }));
jest.mock('../services/reconciliationExceptionService', () => ({ recordReconciliationExceptionLoud: jest.fn(async () => undefined) }));
jest.mock('../utils/securityCheck', () => ({ runDoubleCheck: jest.fn(async () => undefined) }));

const { Prisma } = require('@prisma/client');
const { makeDb, D } = require('./helpers/ghsEscrowPrismaFake');
const ledger = require('../services/ledgerService');
const escrowService = require('../services/escrowService');
const postings = require('../services/ghsEscrowPostings');
const ghsStore = require('../services/ghsStoreEscrowService');
const businessOrderService = require('../services/businessOrderService');
const { recordReconciliationExceptionLoud } = require('../services/reconciliationExceptionService');
const { runDoubleCheck } = require('../utils/securityCheck');
const { ghsWalletReconciliation, ghsEscrowHoldReconciliation, GHS_WALLET_CODE } = require('../src/services/nativeGhsWalletService');

// Let the post-commit hooks (setImmediate) finish before the next test and
// before the environment is torn down.
afterEach(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); });

const BUYER = 10;
const MERCHANT = 20;
const ADMIN = 99;

// The buyer's cedi wallet is funded through a real ledger posting so the
// projection and the liability agree from the start (as the deposit path does).
async function seedWallet(db, userId, amount) {
    await db.$transaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data: { nativeGhsBalance: { increment: D(amount) } } });
        await ledger.post(tx, {
            idempotencyKey: `test:seed:${userId}:${amount}`,
            entryType: 'DEPOSIT',
            description: 'test cedi deposit',
            userId,
            lines: [{ account: 'fiat:momo:ghs', debit: amount }, { account: GHS_WALLET_CODE(userId), credit: amount }],
        });
    });
}

async function world({ wallet = '100.00', enabled = true, feeGhs = undefined, feeUsdc = '0.005' } = {}) {
    const db = makeDb({
        user: [
            { id: BUYER, availableBalance: D(0), escrowLockedBalance: D(0), disputeEscrowBalance: D(0), nativeGhsBalance: D(0), banStatus: 'ACTIVE' },
            { id: MERCHANT, availableBalance: D(0), escrowLockedBalance: D(0), disputeEscrowBalance: D(0), nativeGhsBalance: D(0), banStatus: 'ACTIVE' },
            { id: ADMIN, role: 'ADMIN', availableBalance: D(0), nativeGhsBalance: D(0) },
        ],
        globalSettings: [{
            id: 1, nativeGhsPurchaseEnabled: enabled, smartEscrowFeePct: feeUsdc == null ? null : D(feeUsdc),
            smartEscrowFeePctGhs: feeGhs == null ? null : D(feeGhs), escrowDraftExpiryHours: 24, escrowFundedExpiryDays: 30,
        }],
        ticket: [{ id: 'tk-1', creatorId: BUYER, counterpartyId: MERCHANT }],
        businessProfile: [{ id: 'bp-1', userId: MERCHANT, isSuspended: false }],
    });
    if (wallet && D(wallet).gt(0)) await seedWallet(db, BUYER, wallet);
    return db;
}

const create = (db, amountGhs = '40.00', ticketId = 'tk-1') => escrowService.createGhsEscrow(db, {
    ticketId, payerId: BUYER, payeeId: MERCHANT, amountGhs,
});
const fund = (db, escrowId, extra = {}) => escrowService.fundEscrow(db, { escrowId, payerId: BUYER, ...extra });
const user = (db, id) => db.user.rows.find((u) => u.id === id);
const bal = (db, id) => D(user(db, id).nativeGhsBalance).toFixed(2);
const acct = async (db, code) => D((await ledger.accountBalance(db, code)).balance).toFixed(2);
const escrowRow = (db, id) => db.smartEscrow.rows.find((e) => e.id === id);
const flush = () => new Promise((r) => setImmediate(r));

/** Every committed posting balances, in GHS only, and the books reconcile. */
async function expectBooksBalanced(db) {
    for (const t of db.ledgerTransaction.rows) {
        const lines = db.journalEntry.rows.filter((j) => j.ledgerTransactionId === t.id);
        const debit = lines.reduce((a, l) => a.plus(D(l.debit)), D(0));
        const credit = lines.reduce((a, l) => a.plus(D(l.credit)), D(0));
        expect({ key: t.idempotencyKey, balanced: debit.eq(credit) }).toEqual({ key: t.idempotencyKey, balanced: true });
        for (const l of lines) expect(ledger.classifyAccountCode(l.account).spec.asset).toBe('GHS');
    }
    for (const id of [BUYER, MERCHANT]) {
        const r = await ghsWalletReconciliation({ db, userId: id });
        expect({ id, reconciled: r.reconciled, residual: r.residualExact.toFixed(8) }).toEqual({ id, reconciled: true, residual: '0.00000000' });
    }
    const holds = await ghsEscrowHoldReconciliation({ db });
    expect(holds.exceptions).toEqual([]);
    expect(holds.reconciled).toBe(true);
    // Conservation: every cedi that came in is in a wallet, a hold or the fee revenue.
    const custody = D(await acct(db, 'fiat:momo:ghs'));
    const owed = D(bal(db, BUYER)).plus(D(bal(db, MERCHANT))).plus(holds.heldLedgerExact).plus(D(await acct(db, 'revenue:fees:ghs')));
    expect(owed.toFixed(2)).toBe(custody.toFixed(2));
}

beforeEach(() => jest.clearAllMocks());

describe('create', () => {
    test('a cedi escrow carries cedis only: the fee is the USDC percentage, in cedis, to the pesewa', async () => {
        const db = await world();
        const e = await create(db, '40.00');
        expect(e).toEqual(expect.objectContaining({ currency: 'GHS', status: 'DRAFT', amountUsdc: null, feeUsdc: null }));
        expect(D(e.amountGhs).toFixed(2)).toBe('40.00');
        expect(D(e.feeGhs).toFixed(2)).toBe('0.20'); // 0.5% of 40.00
        expect(db.ledgerTransaction.rows).toHaveLength(1); // only the seed deposit
    });

    test('the per-currency fee setting wins; rounding is half up at the pesewa', async () => {
        const db = await world({ feeGhs: '0.0125' });
        const e = await create(db, '33.33'); // 0.416625 → 0.42
        expect(D(e.feeGhs).toFixed(2)).toBe('0.42');
    });

    test('with no fee setting at all the fee falls back to the schema default 0.005', async () => {
        const db = await world({ feeUsdc: null });
        const e = await create(db, '100.00');
        expect(D(e.feeGhs).toFixed(2)).toBe('0.50');
        expect(escrowService.SMART_ESCROW_FEE_PCT_DEFAULT).toBe(0.005);
        expect(escrowService.resolveGhsEscrowFeePct(null).toString()).toBe('0.005');
    });

    test.each([['0'], ['-1'], ['12.345'], ['abc'], [null]])('amount %p is refused', async (amount) => {
        const db = await world();
        await expect(create(db, amount)).rejects.toMatchObject({ code: 'GHS_INVALID_AMOUNT' });
        expect(db.smartEscrow.rows).toHaveLength(0);
    });
});

describe('fund from the cedi wallet', () => {
    test('debits price + fee, holds the price, realizes the fee — one balanced GHS posting', async () => {
        const db = await world({ wallet: '100.00' });
        const e = await create(db, '40.00');
        const out = await fund(db, e.id);
        expect(out.escrow.status).toBe('FUNDED');
        expect(out.escrow.fundingSource).toBe('GHS_WALLET');
        expect(bal(db, BUYER)).toBe('59.80');
        expect(await acct(db, postings.GHS_HOLD_LOCKED(e.id))).toBe('40.00');
        expect(await acct(db, 'revenue:fees:ghs')).toBe('0.20');
        const t = db.ledgerTransaction.rows.find((x) => x.idempotencyKey === `ledger:escrow:fund:${e.id}`);
        expect(db.journalEntry.rows.filter((j) => j.ledgerTransactionId === t.id).map((j) => [j.account, D(j.debit).toFixed(2), D(j.credit).toFixed(2)])).toEqual([
            [GHS_WALLET_CODE(BUYER), '40.20', '0.00'],
            [postings.GHS_HOLD_LOCKED(e.id), '0.00', '40.00'],
            ['revenue:fees:ghs', '0.00', '0.20'],
        ]);
        // No USDC moved anywhere.
        expect(D(user(db, BUYER).availableBalance).toFixed(2)).toBe('0.00');
        expect(D(user(db, BUYER).escrowLockedBalance).toFixed(2)).toBe('0.00');
        expect(db.adminProfitLog.rows).toHaveLength(0);
        expect(runDoubleCheck).not.toHaveBeenCalled();
        const hist = db.transactionHistory.rows.find((h) => h.type === 'TICKET_ESCROW_FUND');
        expect(hist).toEqual(expect.objectContaining({ settlementCurrency: 'GHS', userId: BUYER }));
        expect(D(hist.amountGhs).toFixed(2)).toBe('-40.00');
        expect(D(hist.amountUsdc).toFixed(2)).toBe('0.00');
        await expectBooksBalanced(db);
    });

    test('a replay is a no-op: the second fund is refused and nothing moves again', async () => {
        const db = await world();
        const e = await create(db);
        await fund(db, e.id);
        const before = { buyer: bal(db, BUYER), postings: db.ledgerTransaction.rows.length };
        await expect(fund(db, e.id)).rejects.toThrow(/cannot be funded from status FUNDED/);
        expect({ buyer: bal(db, BUYER), postings: db.ledgerTransaction.rows.length }).toEqual(before);
        await expectBooksBalanced(db);
    });

    test('the funding identity refuses a different posting under the same key', async () => {
        const db = await world();
        const e = await create(db);
        await fund(db, e.id);
        await expect(db.$transaction((tx) => ledger.post(tx, {
            idempotencyKey: `ledger:escrow:fund:${e.id}`,
            entryType: 'ESCROW_LOCK',
            description: 'tampered',
            lines: [{ account: GHS_WALLET_CODE(BUYER), debit: '1.00' }, { account: postings.GHS_HOLD_LOCKED(e.id), credit: '1.00' }],
        }))).rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT' });
        await expectBooksBalanced(db);
    });

    test('a short cedi wallet is refused and nothing moves: the escrow stays DRAFT', async () => {
        const db = await world({ wallet: '40.10' }); // needs 40.20
        const e = await create(db, '40.00');
        await expect(fund(db, e.id)).rejects.toMatchObject({ code: 'GHS_INSUFFICIENT_BALANCE' });
        expect(escrowRow(db, e.id).status).toBe('DRAFT');
        expect(escrowRow(db, e.id).fundingSource == null).toBe(true);
        expect(bal(db, BUYER)).toBe('40.10');
        expect(db.ledgerTransaction.rows).toHaveLength(1);
        expect(db.transactionHistory.rows).toHaveLength(0);
        await expectBooksBalanced(db);
    });

    test('two concurrent funds: exactly one wins, the wallet is debited once', async () => {
        const db = await world({ wallet: '100.00' });
        const e = await create(db, '40.00');
        const results = await Promise.allSettled([fund(db, e.id), fund(db, e.id)]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const lost = results.find((r) => r.status === 'rejected');
        expect(lost.reason.code).toBe('ESCROW_ALREADY_FUNDED');
        expect(bal(db, BUYER)).toBe('59.80');
        await expectBooksBalanced(db);
    });

    test('USDC_CONVERTED is a known source that is not accepted yet; an unknown one is refused too', async () => {
        const db = await world();
        const e = await create(db);
        await expect(fund(db, e.id, { fundingSource: 'USDC_CONVERTED' })).rejects.toMatchObject({ code: 'FUNDING_SOURCE_NOT_AVAILABLE' });
        await expect(fund(db, e.id, { fundingSource: 'CARD' })).rejects.toMatchObject({ code: 'FUNDING_SOURCE_NOT_AVAILABLE' });
        expect(escrowRow(db, e.id).status).toBe('DRAFT');
        expect(bal(db, BUYER)).toBe('100.00');
    });

    test('a cedi wallet whose projection disagrees with its ledger cannot pay', async () => {
        const db = await world();
        const e = await create(db);
        user(db, BUYER).nativeGhsBalance = D('500.00'); // projection drifted from the ledger
        await expect(fund(db, e.id)).rejects.toMatchObject({ code: 'GHS_WALLET_UNRECONCILED' });
        expect(escrowRow(db, e.id).status).toBe('DRAFT');
    });
});

describe('the kill switch', () => {
    test('off: create, fund and the order-level create are all refused, nothing written', async () => {
        const db = await world({ enabled: false });
        await expect(create(db)).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED', status: 503 });
        expect(db.smartEscrow.rows).toHaveLength(0);

        // A DRAFT made while it was on cannot be funded once it is off.
        db.globalSettings.rows[0].nativeGhsPurchaseEnabled = true;
        const e = await create(db);
        db.globalSettings.rows[0].nativeGhsPurchaseEnabled = false;
        await expect(fund(db, e.id)).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
        expect(escrowRow(db, e.id).status).toBe('DRAFT');
        expect(bal(db, BUYER)).toBe('100.00');

        await expect(ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER })).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
        await expect(ghsStore.createGhsStoreOrder(db, { customerId: BUYER })).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
        expect(businessOrderService.createGhsOrder).not.toHaveBeenCalled();
    });

    test('the switch is read inside the funding transaction: turned off between check and commit, nothing moves', async () => {
        const db = await world();
        const e = await create(db);
        let reads = 0;
        const real = db.globalSettings.findUnique;
        db.globalSettings.findUnique = jest.fn(async (args) => {
            const row = await real(args);
            reads += 1;
            // The first read (the fast pre-check) sees it on; later reads see it off.
            return reads === 1 ? row : { ...row, nativeGhsPurchaseEnabled: false };
        });
        await expect(fund(db, e.id)).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
        expect(escrowRow(db, e.id).status).toBe('DRAFT');
        expect(bal(db, BUYER)).toBe('100.00');
    });

    test('a missing settings row counts as off', async () => {
        const db = await world();
        db.globalSettings.rows.splice(0);
        await expect(create(db)).rejects.toMatchObject({ code: 'NATIVE_GHS_PURCHASE_DISABLED' });
    });

    test('off does NOT strand held cedis: release, refund and dispute still work', async () => {
        const db = await world();
        const a = await create(db, '10.00', 'tk-a');
        const b = await create(db, '10.00', 'tk-b');
        const c = await create(db, '10.00', 'tk-c');
        for (const e of [a, b, c]) await fund(db, e.id);
        db.globalSettings.rows[0].nativeGhsPurchaseEnabled = false;
        await escrowService._releaseEscrow(db, a.id, 'SETTLED');
        await escrowService.cancelEscrow(db, { escrowId: b.id, userId: BUYER });
        await escrowService.raiseDispute(db, { escrowId: c.id, raisedById: BUYER, reason: 'not delivered' });
        await escrowService.resolveDispute(db, { escrowId: c.id, adminId: ADMIN, ruling: 'FULL_REFUND' });
        expect([a, b, c].map((e) => escrowRow(db, e.id).status)).toEqual(['SETTLED', 'REFUNDED', 'REFUNDED']);
        await expectBooksBalanced(db);
    });
});

describe('release', () => {
    test('both parties satisfied: the merchant cedi wallet gets the price (the buyer paid the fee on top)', async () => {
        const db = await world();
        const e = await create(db, '40.00');
        await fund(db, e.id);
        await escrowService.markSatisfied(db, { escrowId: e.id, userId: MERCHANT });
        const out = await escrowService.markSatisfied(db, { escrowId: e.id, userId: BUYER });
        expect(out.settled).toBe(true);
        expect(escrowRow(db, e.id).status).toBe('SETTLED');
        expect(bal(db, MERCHANT)).toBe('40.00');
        expect(bal(db, BUYER)).toBe('59.80');
        expect(await acct(db, postings.GHS_HOLD_LOCKED(e.id))).toBe('0.00');
        expect(await acct(db, 'revenue:fees:ghs')).toBe('0.20');
        // The merchant receives no USDC.
        expect(D(user(db, MERCHANT).availableBalance).toFixed(2)).toBe('0.00');
        const hist = db.transactionHistory.rows.find((h) => h.type === 'TICKET_ESCROW_RELEASE');
        expect(hist).toEqual(expect.objectContaining({ userId: MERCHANT, settlementCurrency: 'GHS' }));
        await flush();
        await expectBooksBalanced(db);
    });

    test('a release cannot run twice: the loser moves nothing', async () => {
        const db = await world();
        const e = await create(db);
        await fund(db, e.id);
        await escrowService._releaseEscrow(db, e.id, 'SETTLED');
        await expect(escrowService._releaseEscrow(db, e.id, 'SETTLED')).rejects.toThrow('ESCROW_ALREADY_FINALIZED');
        expect(bal(db, MERCHANT)).toBe('40.00');
        await expectBooksBalanced(db);
    });

    test('a hold that does not equal the escrow amount is never drained', async () => {
        const db = await world();
        const e = await create(db);
        await fund(db, e.id);
        // Tamper: the row claims more than the hold holds.
        escrowRow(db, e.id).amountGhs = D('41.00');
        await expect(escrowService._releaseEscrow(db, e.id, 'SETTLED')).rejects.toMatchObject({ code: 'GHS_ESCROW_HOLD_MISMATCH' });
        expect(escrowRow(db, e.id).status).toBe('FUNDED');
        expect(bal(db, MERCHANT)).toBe('0.00');
    });
});

describe('refund', () => {
    test('the customer cancels: the price comes back, the fee is kept (default rule)', async () => {
        const db = await world();
        const e = await create(db, '40.00');
        await fund(db, e.id);
        await escrowService.cancelEscrow(db, { escrowId: e.id, userId: BUYER });
        expect(escrowRow(db, e.id).status).toBe('REFUNDED');
        expect(bal(db, BUYER)).toBe('99.80');
        expect(await acct(db, 'revenue:fees:ghs')).toBe('0.20');
        await expectBooksBalanced(db);
    });

    test('expired with nothing done: everything comes back, the fee revenue reversed', async () => {
        const db = await world();
        const e = await create(db, '40.00');
        await fund(db, e.id);
        await escrowService._refundEscrow(db, e.id, 'EXPIRED', { feeCause: 'EXPIRED' });
        expect(escrowRow(db, e.id).status).toBe('EXPIRED');
        expect(bal(db, BUYER)).toBe('100.00');
        expect(await acct(db, 'revenue:fees:ghs')).toBe('0.00');
        const hist = db.transactionHistory.rows.find((h) => h.type === 'TICKET_ESCROW_REFUND');
        expect(D(hist.amountGhs).toFixed(2)).toBe('40.20');
        expect(hist.metadata).toEqual(expect.objectContaining({ feeRefundedGhs: '0.20', feeRefundOwedGhs: '0.00', feeCause: 'EXPIRED' }));
        await expectBooksBalanced(db);
    });

    test('a fee the cedi revenue cannot cover is recorded as owed; the refund still goes through', async () => {
        const db = await world();
        const e = await create(db, '40.00');
        await fund(db, e.id);
        // Something else already drew the cedi fee revenue down to zero.
        await db.$transaction((tx) => ledger.post(tx, {
            idempotencyKey: 'test:sweep', entryType: 'ADJUSTMENT', description: 'sweep',
            lines: [{ account: 'revenue:fees:ghs', debit: '0.20' }, { account: 'fiat:momo:ghs', credit: '0.20' }],
        }));
        await escrowService._refundEscrow(db, e.id, 'EXPIRED', { feeCause: 'EXPIRED' });
        expect(bal(db, BUYER)).toBe('99.80');
        expect(recordReconciliationExceptionLoud).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            reason: 'FEE_REFUND_OWED', details: expect.objectContaining({ currency: 'GHS', feeGhs: '0.20' }),
        }));
    });

    test('a refund goes to the funding source; any source but the cedi wallet is refused before anything moves', async () => {
        const db = await world();
        const e = await create(db);
        await fund(db, e.id);
        escrowRow(db, e.id).fundingSource = 'USDC_CONVERTED';
        await expect(escrowService._refundEscrow(db, e.id, 'REFUNDED', {})).rejects.toMatchObject({ code: 'REFUND_FUNDING_SOURCE_UNSUPPORTED' });
        expect(escrowRow(db, e.id).status).toBe('FUNDED');
        expect(bal(db, BUYER)).toBe('59.80');
    });
});

describe('dispute', () => {
    async function disputed(amount = '40.00') {
        const db = await world();
        const e = await create(db, amount);
        await fund(db, e.id);
        await escrowService.raiseDispute(db, { escrowId: e.id, raisedById: BUYER, reason: 'not delivered' });
        return { db, e };
    }

    test('raising it moves the held cedis into the dispute hold', async () => {
        const { db, e } = await disputed();
        expect(escrowRow(db, e.id).status).toBe('DISPUTED');
        expect(await acct(db, postings.GHS_HOLD_LOCKED(e.id))).toBe('0.00');
        expect(await acct(db, postings.GHS_HOLD_DISPUTE(e.id))).toBe('40.00');
        // No USDC dispute bucket is touched.
        expect(D(user(db, BUYER).disputeEscrowBalance).toFixed(2)).toBe('0.00');
        await expectBooksBalanced(db);
    });

    test('FULL_RELEASE: the merchant gets the price in cedis', async () => {
        const { db, e } = await disputed();
        await escrowService.resolveDispute(db, { escrowId: e.id, adminId: ADMIN, ruling: 'FULL_RELEASE' });
        expect(escrowRow(db, e.id).status).toBe('RELEASED');
        expect(bal(db, MERCHANT)).toBe('40.00');
        await flush();
        await expectBooksBalanced(db);
    });

    test('FULL_REFUND: the buyer gets price and fee back (dispute ruled for the payer)', async () => {
        const { db, e } = await disputed();
        await escrowService.resolveDispute(db, { escrowId: e.id, adminId: ADMIN, ruling: 'FULL_REFUND' });
        expect(escrowRow(db, e.id).status).toBe('REFUNDED');
        expect(bal(db, BUYER)).toBe('100.00');
        expect(await acct(db, 'revenue:fees:ghs')).toBe('0.00');
        await expectBooksBalanced(db);
    });

    test('SPLIT: shares to the pesewa, the payee gets the remainder, the fee stays realized', async () => {
        const { db, e } = await disputed('33.33');
        const res = await escrowService.resolveDispute(db, { escrowId: e.id, adminId: ADMIN, ruling: 'SPLIT', payerPct: 33.333, payeePct: 66.667 });
        expect(res.dispute).toEqual(expect.objectContaining({ ruling: 'SPLIT', status: 'RESOLVED' }));
        expect(escrowRow(db, e.id).status).toBe('RELEASED');
        // 33.33 × 33.333% = 11.1099 → 11.11; payee 22.22.
        expect(D(bal(db, BUYER)).minus(D('100.00').minus(D('33.33')).minus(D('0.17'))).toFixed(2)).toBe('11.11');
        expect(bal(db, MERCHANT)).toBe('22.22');
        expect(await acct(db, postings.GHS_HOLD_DISPUTE(e.id))).toBe('0.00');
        expect(await acct(db, 'revenue:fees:ghs')).toBe('0.17');
        await expectBooksBalanced(db);
    });

    test('SPLIT 100/0 posts no zero line', async () => {
        const { db, e } = await disputed('10.00');
        await escrowService.resolveDispute(db, { escrowId: e.id, adminId: ADMIN, ruling: 'SPLIT', payerPct: 100, payeePct: 0 });
        expect(bal(db, MERCHANT)).toBe('0.00');
        await expectBooksBalanced(db);
    });

    test('a resolution retried after it committed converges without moving money', async () => {
        const { db, e } = await disputed();
        await escrowService.resolveDispute(db, { escrowId: e.id, adminId: ADMIN, ruling: 'FULL_RELEASE' });
        const again = await escrowService.resolveDispute(db, { escrowId: e.id, adminId: ADMIN, ruling: 'FULL_RELEASE' });
        expect(again.alreadyResolved).toBe(true);
        expect(bal(db, MERCHANT)).toBe('40.00');
    });

    test('ghsSplitShares always sums to the amount', () => {
        for (const [amt, pct] of [['0.01', 50], ['10.00', 33.3333], ['99.99', 0.5], ['1.00', 99.999]]) {
            const { payerAmount, payeeAmount } = postings.ghsSplitShares(D(amt), pct);
            expect(payerAmount.plus(payeeAmount).toFixed(2)).toBe(D(amt).toFixed(2));
        }
    });
});

describe('order-level creation (service only; checkout routes are phase 2)', () => {
    function orderWorld(db, overrides = {}) {
        db.businessOrder.rows.push({
            id: 'o-1', orderRef: 'ORD-1', title: 'Kente scarf', status: 'AWAITING_PAYMENT', currency: 'GHS',
            amountGhs: D('120.00'), amountUsdc: null, customerId: BUYER, escrowId: null, businessProfileId: 'bp-1', ...overrides,
        });
    }

    test('creates the ticket and cedi escrow and links them to the order', async () => {
        const db = await world({ wallet: '200.00' });
        orderWorld(db);
        const out = await ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER });
        expect(out.escrow).toEqual(expect.objectContaining({ currency: 'GHS', payerId: BUYER, payeeId: MERCHANT, amountUsdc: null }));
        expect(D(out.escrow.amountGhs).toFixed(2)).toBe('120.00');
        expect(db.ticket.rows.find((t) => t.id === out.ticketId)).toEqual(expect.objectContaining({ targetCurrency: 'GHS', type: 'ESCROW' }));
        expect(db.businessOrder.rows[0]).toEqual(expect.objectContaining({ escrowId: out.escrow.id, ticketId: out.ticketId }));
        await fund(db, out.escrow.id);
        expect(bal(db, BUYER)).toBe('79.40');
    });

    test('a second call creates nothing more', async () => {
        const db = await world();
        orderWorld(db);
        await ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER });
        await expect(ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER })).rejects.toMatchObject({ code: 'ORDER_ALREADY_HAS_ESCROW' });
        expect(db.smartEscrow.rows).toHaveLength(1);
    });

    test.each([
        ['a USDC order', { currency: null, amountGhs: null, amountUsdc: D('10') }, 'ORDER_NOT_GHS'],
        ['another customer\'s order', { customerId: 77 }, 'ORDER_NOT_YOURS'],
        ['a paid order', { status: 'PAID' }, 'ORDER_NOT_AWAITING_PAYMENT'],
    ])('%s is refused and nothing is written', async (_l, overrides, code) => {
        const db = await world();
        orderWorld(db, overrides);
        await expect(ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER })).rejects.toMatchObject({ code });
        expect(db.smartEscrow.rows).toHaveLength(0);
        expect(db.ticket.rows).toHaveLength(1);
    });

    test('createGhsStoreOrder reuses createGhsOrder, then attaches the escrow', async () => {
        const db = await world();
        businessOrderService.createGhsOrder.mockImplementation(async () => {
            orderWorld(db);
            return { ...db.businessOrder.rows[0] };
        });
        const out = await ghsStore.createGhsStoreOrder(db, { businessProfileId: 'bp-1', customerId: BUYER, productId: 'p-1', title: 'Kente scarf' });
        expect(businessOrderService.createGhsOrder).toHaveBeenCalledWith(db, expect.objectContaining({ productId: 'p-1' }));
        expect(out.order.escrowId).toBe(out.escrow.id);
    });
});

describe('a USDC escrow is untouched by all of this', () => {
    test('a row with no currency funds from USDC exactly as before (no cedi postings)', async () => {
        const db = await world({ wallet: '50.00' });
        user(db, BUYER).availableBalance = D('100');
        // Paying in USDC needs a verified identity (limit-based KYC opens cedi only).
        user(db, BUYER).kycStatus = 'VERIFIED';
        db.systemProfitFees.rows.push({ id: 1, balance: D(0) });
        db.smartEscrow.rows.push({ id: 'usdc-1', ticketId: 'tk-u', payerId: BUYER, payeeId: MERCHANT, amountUsdc: D('40'), feeUsdc: D('0.2'), status: 'DRAFT', currency: null });
        await fund(db, 'usdc-1');
        expect(runDoubleCheck).toHaveBeenCalled();
        expect(D(user(db, BUYER).availableBalance).toFixed(2)).toBe('59.80');
        expect(D(user(db, BUYER).escrowLockedBalance).toFixed(2)).toBe('40.00');
        expect(bal(db, BUYER)).toBe('50.00');
        expect(escrowRow(db, 'usdc-1').fundingSource).toBeUndefined();
        const t = db.ledgerTransaction.rows.find((x) => x.idempotencyKey === 'ledger:escrow:fund:usdc-1');
        expect(db.journalEntry.rows.filter((j) => j.ledgerTransactionId === t.id).map((j) => j.account)).toEqual([
            `user:${BUYER}:liability`, 'escrow:escrow-usdc-1:locked', 'revenue:fees',
        ]);
    });
});

describe('the ledger chart', () => {
    test('the cedi hold and fee accounts are GHS and never classify as USDC escrow', () => {
        expect(ledger.classifyAccountCode('ghs:escrow:escrow-0b8f8a1e-2c1d-4a9e-9c0e-1f2a3b4c5d6e:locked')).toEqual(expect.objectContaining({ kind: 'GHS_ESCROW_LOCKED', spec: expect.objectContaining({ asset: 'GHS', accountClass: 'LIABILITY' }) }));
        expect(ledger.classifyAccountCode('ghs:escrow:escrow-x:dispute').kind).toBe('GHS_ESCROW_DISPUTE');
        expect(ledger.classifyAccountCode('revenue:fees:ghs').spec).toEqual(expect.objectContaining({ asset: 'GHS', accountClass: 'REVENUE' }));
        expect(ledger.classifyAccountCode('escrow:escrow-x:locked').spec.asset).toBe('USDC');
        expect('ghs:escrow:escrow-0b8f8a1e-2c1d-4a9e-9c0e-1f2a3b4c5d6e:dispute'.length).toBeLessThanOrEqual(80);
    });

    test('a posting mixing a cedi hold with a USDC account is refused', async () => {
        const db = makeDb();
        await expect(db.$transaction((tx) => ledger.post(tx, {
            idempotencyKey: 'mix', entryType: 'ESCROW_LOCK', description: 'mix',
            lines: [{ account: `user:${BUYER}:liability`, debit: '1' }, { account: 'ghs:escrow:escrow-x:locked', credit: '1' }],
        }))).rejects.toMatchObject({ code: 'LEDGER_CROSS_ASSET_BALANCE' });
    });
});

test('Prisma Decimal sanity for the fake', () => {
    expect(new Prisma.Decimal('0.1').plus('0.2').toFixed(2)).toBe('0.30');
});

// =============================================================================
// A voucher (store rewards) reprices an unpaid order, and its DRAFT escrow with
// it. Two interleavings must never leave the order, escrow and ticket at
// different prices, and a payer must never be charged a price they were not shown.
// =============================================================================
describe('the order total moving while its cedi escrow is being made or funded', () => {
    const orderRow = (db, overrides = {}) => db.businessOrder.rows.push({
        id: 'o-1', orderRef: 'ORD-1', title: 'Kente scarf', status: 'AWAITING_PAYMENT', currency: 'GHS',
        amountGhs: D('120.00'), amountUsdc: null, customerId: BUYER, escrowId: null, businessProfileId: 'bp-1', ...overrides,
    });

    test('an escrow built at the old price is never linked to an order whose total changed in between', async () => {
        const db = await world();
        orderRow(db);
        const real = db.businessOrder.findUnique;
        let reads = 0;
        db.businessOrder.findUnique = jest.fn(async (args) => {
            const out = await real(args);
            // after the escrow read the price (120.00) a voucher takes 20.00 off and commits
            if (reads++ === 0) db.businessOrder.rows[0].amountGhs = D('100.00');
            return out;
        });
        await expect(ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER })).rejects.toMatchObject({ code: 'ORDER_PRICE_CHANGED' });
        expect(db.businessOrder.rows[0].escrowId).toBeNull();
        expect(db.smartEscrow.rows).toHaveLength(0);
        // (the voucher's commit was inside the rolled-back transaction in this fake, so make it durable)
        db.businessOrder.rows[0].amountGhs = D('100.00');
        // a fresh attempt now builds the escrow at the new price
        db.businessOrder.findUnique = real;
        const out = await ghsStore.createGhsEscrowForOrder(db, { orderId: 'o-1', customerId: BUYER });
        expect(D(out.escrow.amountGhs).toFixed(2)).toBe('100.00');
    });

    test('a payer who read the old price is not charged: funding misses, says the price changed, and moves nothing', async () => {
        const db = await world({ wallet: '200.00' });
        const esc = await create(db, '120.00');
        const real = db.smartEscrow.findUnique;
        let reads = 0;
        db.smartEscrow.findUnique = jest.fn(async (args) => {
            const out = await real(args);
            if (reads++ === 0) { const r = db.smartEscrow.rows.find((e) => e.id === esc.id); r.amountGhs = D('100.00'); r.feeGhs = D('0.50'); }
            return out;
        });
        const before = bal(db, BUYER);
        await expect(fund(db, esc.id)).rejects.toMatchObject({ code: 'ESCROW_PRICE_CHANGED' });
        expect(bal(db, BUYER)).toBe(before);
        expect(escrowRow(db, esc.id).status).toBe('DRAFT');
    });
});
