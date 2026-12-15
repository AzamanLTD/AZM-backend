// =============================================================================
// LIMIT-BASED KYC (owner decision, 14 Dec 2026) — the cap logic and its
// enforcement inside the money transaction.
//
// Proved here, on the REAL ledger and the REAL escrow funding path over the
// in-memory Prisma the cedi escrow suites use (exact Decimals, a failed
// transaction rolls back, transactions run one at a time as a per-account lock
// would make them):
//   - the decision is exact at the boundary (exactly the cap passes, one
//     pesewa over is refused), for the per-transaction and the rolling cap
//   - the rolling window is 30 days from the server's own journal; a refund or
//     a withdrawal is not counted as paying
//   - a verified account and an admin are never limited, whatever the caps
//   - PENDING is limited, REJECTED stays blocked, and USDC is never opened
//   - two payments racing for the last room: one wins, one is refused, and the
//     wallet is debited once
//   - the admin setting changes the caps; the documented defaults are
//     conservative; an unreadable cap fails closed
// The real-PostgreSQL concurrency proof is kyc-limit-concurrency.pg.test.js.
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
const kyc = require('../services/kycLimitService');
const contract = require('../src/lib/moneySettingsContract');
const { GHS_WALLET_CODE } = require('../src/services/nativeGhsWalletService');

afterEach(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); });

const BUYER = 10;
const MERCHANT = 20;
const ADMIN = 99;
const DAY = 24 * 60 * 60 * 1000;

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

function setting(db, key, value, at = new Date(Date.now() - 1000)) {
    db.adminMoneySettingRevision.rows.push({
        id: `rev-${key}-${db.adminMoneySettingRevision.rows.length}`, key, kind: 'ghs', valueText: value,
        effectiveAt: at, createdAt: at, adminId: 1, adminName: 'owner', reason: 'test',
    });
}

async function world({ kycStatus = 'UNVERIFIED', wallet = '5000.00', perTx = null, rolling = null, role = undefined } = {}) {
    const db = makeDb({
        user: [
            { id: BUYER, kycStatus, ...(role ? { role } : {}), availableBalance: D(0), escrowLockedBalance: D(0), disputeEscrowBalance: D(0), nativeGhsBalance: D(0), banStatus: 'ACTIVE' },
            { id: MERCHANT, availableBalance: D(0), escrowLockedBalance: D(0), disputeEscrowBalance: D(0), nativeGhsBalance: D(0), banStatus: 'ACTIVE' },
            { id: ADMIN, role: 'ADMIN', availableBalance: D(0), nativeGhsBalance: D(0) },
        ],
        globalSettings: [{
            id: 1, nativeGhsPurchaseEnabled: true, smartEscrowFeePct: D('0.005'), smartEscrowFeePctGhs: null,
            escrowDraftExpiryHours: 24, escrowFundedExpiryDays: 30,
        }],
        ticket: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `tk-${n}`, creatorId: BUYER, counterpartyId: MERCHANT })),
        businessProfile: [{ id: 'bp-1', userId: MERCHANT, isSuspended: false }],
    });
    if (perTx) setting(db, kyc.KEY_PER_TX, perTx);
    if (rolling) setting(db, kyc.KEY_ROLLING, rolling);
    await seedWallet(db, BUYER, wallet);
    return db;
}

let ticketSeq = 0;
const create = (db, amountGhs) => {
    ticketSeq = (ticketSeq % 6) + 1;
    return escrowService.createGhsEscrow(db, { ticketId: `tk-${ticketSeq}`, payerId: BUYER, payeeId: MERCHANT, amountGhs });
};
const fund = (db, escrowId) => escrowService.fundEscrow(db, { escrowId, payerId: BUYER });
const wallet = (db) => D(db.user.rows.find((u) => u.id === BUYER).nativeGhsBalance).toFixed(2);

// A past payment, written the way the ledger writes one.
function spent(db, amount, { daysAgo = 1, entryType = 'ESCROW_LOCK', userId = BUYER } = {}) {
    db.journalEntry.rows.push({
        id: `je-${db.journalEntry.rows.length}`, transactionId: 't', entryType, account: GHS_WALLET_CODE(userId),
        debit: D(amount), credit: D(0), description: 'x', userId, createdAt: new Date(Date.now() - daysAgo * DAY),
    });
}

describe('the decision (pure)', () => {
    const limits = { perTransaction: D('200.00'), rolling30Day: D('1000.00') };

    test('exactly the per-transaction cap passes; one pesewa over is refused', () => {
        expect(kyc.evaluate({ limits, used: D(0), amount: D('200.00') }).ok).toBe(true);
        const over = kyc.evaluate({ limits, used: D(0), amount: D('200.01') });
        expect(over).toMatchObject({ ok: false, reason: 'PER_TRANSACTION', cap: '200.00' });
    });

    test('exactly the rolling cap passes; one pesewa over is refused', () => {
        expect(kyc.evaluate({ limits, used: D('800.00'), amount: D('200.00') }).ok).toBe(true);
        const over = kyc.evaluate({ limits, used: D('800.01'), amount: D('200.00') });
        expect(over).toMatchObject({ ok: false, reason: 'ROLLING_30_DAY', cap: '1000.00', used: '800.01', remaining: '199.99' });
    });

    test('remaining is the most the account can pay now: the smaller of the two caps', () => {
        expect(kyc.evaluate({ limits, used: D(0), amount: null })).toMatchObject({ ok: true, remaining: '200.00' });
        expect(kyc.evaluate({ limits, used: D('950.00'), amount: null })).toMatchObject({ ok: true, remaining: '50.00' });
    });

    test('an unknown amount only needs some room; a full or negative-room account has none', () => {
        expect(kyc.evaluate({ limits, used: D('1000.00'), amount: null })).toMatchObject({ ok: false, reason: 'ROLLING_30_DAY', remaining: '0.00' });
        expect(kyc.evaluate({ limits, used: D('1200.00'), amount: null }).remaining).toBe('0.00');
        expect(kyc.evaluate({ limits: { perTransaction: D(0), rolling30Day: D('1000.00') }, used: D(0), amount: null })).toMatchObject({ ok: false, reason: 'PER_TRANSACTION' });
    });

    test('a cap of 0.00 means an unverified account may not pay at all', () => {
        const zero = { perTransaction: D(0), rolling30Day: D(0) };
        expect(kyc.evaluate({ limits: zero, used: D(0), amount: D('0.01') }).ok).toBe(false);
    });

    test('a sub-pesewa amount is rounded UP so it cannot slip under a cap', () => {
        expect(kyc.toPesewaCeil('200.001').toFixed(2)).toBe('200.01');
        expect(kyc.evaluate({ limits, used: D(0), amount: kyc.toPesewaCeil('200.001') }).ok).toBe(false);
        expect(kyc.toPesewaCeil('abc')).toBeNull();
        expect(kyc.toPesewaCeil('-1')).toBeNull();
        expect(kyc.toPesewaCeil(null)).toBeNull();
    });
});

describe('the caps are admin settings with conservative documented defaults', () => {
    test('both keys exist in the money-settings contract, as cedi decimals with a 0.00 floor', () => {
        expect(contract.MONEY_SETTING_KEYS).toEqual(expect.arrayContaining([kyc.KEY_PER_TX, kyc.KEY_ROLLING]));
        for (const key of [kyc.KEY_PER_TX, kyc.KEY_ROLLING]) {
            expect(contract.SETTING_KINDS[key]).toBe('ghs');
            expect(contract.validateValue(key, '0.00')).toMatchObject({ ok: true, valueText: '0.00' });
            expect(contract.validateValue(key, '350.50')).toMatchObject({ ok: true, valueText: '350.50' });
            expect(contract.validateValue(key, 350.5).ok).toBe(false);
            expect(contract.validateValue(key, '-1').ok).toBe(false);
            expect(contract.validateValue(key, '1000000.01').ok).toBe(false);
        }
    });

    test('with nothing set the defaults apply: 200.00 a payment, 1000.00 in 30 days', async () => {
        const db = await world();
        const limits = await kyc.readLimits(db);
        expect(limits.perTransaction.toFixed(2)).toBe('200.00');
        expect(limits.rolling30Day.toFixed(2)).toBe('1000.00');
    });

    test('an admin value replaces the default, and a scheduled one is not yet in force', async () => {
        const db = await world({ perTx: '50.00', rolling: '75.50' });
        setting(db, kyc.KEY_PER_TX, '999.00', new Date(Date.now() + DAY));
        const limits = await kyc.readLimits(db);
        expect(limits.perTransaction.toFixed(2)).toBe('50.00');
        expect(limits.rolling30Day.toFixed(2)).toBe('75.50');
    });

    test('a cap that cannot be read fails closed (503), never to a guessed number', async () => {
        const db = await world();
        db.adminMoneySettingRevision.findFirst = jest.fn(async () => { throw new Error('relation does not exist'); });
        await expect(kyc.readLimits(db)).rejects.toThrow('relation does not exist');
        await expect(kyc.checkLimit(db, { userId: BUYER, kind: 'pay', amountGhs: '1.00' })).rejects.toThrow();
    });
});

describe('what counts as used comes from the server journal, over a rolling 30 days', () => {
    test('debits inside 30 days count; older ones do not; the day boundary rolls', async () => {
        const db = await world();
        spent(db, '100.00', { daysAgo: 1 });
        spent(db, '50.00', { daysAgo: 29.9 });
        spent(db, '400.00', { daysAgo: 30.1 });
        expect((await kyc.usedPayGhs(db, BUYER)).toFixed(2)).toBe('150.00');
        // 30.1 days ago has left the window; one hour earlier than now it is back in.
        expect((await kyc.usedPayGhs(db, BUYER, new Date(Date.now() - 0.2 * DAY))).toFixed(2)).toBe('550.00');
    });

    test('withdrawals, deposits and adjustments are not paying; another account is never counted', async () => {
        const db = await world();
        spent(db, '100.00');
        spent(db, '300.00', { entryType: 'WITHDRAWAL' });
        spent(db, '300.00', { entryType: 'DEPOSIT' });
        spent(db, '300.00', { entryType: 'ADJUSTMENT' });
        spent(db, '300.00', { userId: MERCHANT });
        expect((await kyc.usedPayGhs(db, BUYER)).toFixed(2)).toBe('100.00');
    });

    test('credits (a refund) are not netted off: a cancelled order keeps using the cap', async () => {
        const db = await world();
        spent(db, '100.00');
        db.journalEntry.rows.push({ id: 'je-refund', transactionId: 't', entryType: 'ESCROW_REFUND', account: GHS_WALLET_CODE(BUYER), debit: D(0), credit: D('100.00'), description: 'refund', userId: BUYER, createdAt: new Date() });
        expect((await kyc.usedPayGhs(db, BUYER)).toFixed(2)).toBe('100.00');
    });

    test('a deposit counts when completed in 30 days or still pending within a day; a failed one never', async () => {
        const db = await world();
        const row = (status, ageDays, meta) => db.transactionHistory.rows.push({ id: `th-${db.transactionHistory.rows.length}`, userId: BUYER, type: 'DEPOSIT_FIAT', status, amountGhs: null, metadata: meta, createdAt: new Date(Date.now() - ageDays * DAY) });
        row('COMPLETED', 5, { amountGhs: 100 });
        row('COMPLETED', 40, { amountGhs: 900 });
        row('PENDING', 0.5, { amountGhsExact: '25.50' });
        row('PENDING', 3, { amountGhs: 700 });
        row('FAILED', 1, { amountGhs: 800 });
        expect((await kyc.usedDepositGhs(db, BUYER)).toFixed(2)).toBe('125.50');
    });

    test('a deposit row whose cedi figure cannot be read makes the total unknown (refused, not guessed)', async () => {
        const db = await world();
        db.transactionHistory.rows.push({ id: 'th-x', userId: BUYER, type: 'DEPOSIT_FIAT', status: 'COMPLETED', amountGhs: null, metadata: {}, createdAt: new Date() });
        expect(await kyc.usedDepositGhs(db, BUYER)).toBeNull();
        await expect(kyc.checkLimit(db, { userId: BUYER, kind: 'deposit', amountGhs: '1.00' })).rejects.toMatchObject({ code: 'KYC_LIMIT_UNAVAILABLE', httpStatus: 503 });
    });
});

describe('enforced inside the cedi funding transaction', () => {
    test('an unverified account pays inside the cap; exactly at the per-transaction cap passes', async () => {
        // 40.00 + 0.5% fee = 40.20 debited. Cap set to exactly that.
        const db = await world({ perTx: '40.20', rolling: '40.20' });
        const e = await create(db, '40.00');
        const out = await fund(db, e.id);
        expect(out.escrow.status).toBe('FUNDED');
        expect(wallet(db)).toBe('4959.80');
    });

    test('one pesewa over the per-transaction cap is refused with the structured error and nothing moves', async () => {
        const db = await world({ perTx: '40.19', rolling: '1000.00' });
        const e = await create(db, '40.00');
        await expect(fund(db, e.id)).rejects.toMatchObject({
            name: 'KycLimitError', code: 'KYC_LIMIT_EXCEEDED', httpStatus: 403,
            kycLimit: expect.objectContaining({ reason: 'PER_TRANSACTION', cap: '40.19', used: '0.00', remaining: '40.19', currency: 'GHS', windowDays: 30, kycUrl: expect.any(String) }),
        });
        expect(wallet(db)).toBe('5000.00');
        expect(db.smartEscrow.rows.find((r) => r.id === e.id).status).toBe('DRAFT');
    });

    test('the rolling cap counts what was already paid, and a payment that does not fit is refused', async () => {
        const db = await world({ perTx: '500.00', rolling: '100.00' });
        spent(db, '60.00');
        const e = await create(db, '40.00'); // 40.20 > 40.00 left
        const err = await fund(db, e.id).catch((x) => x);
        expect(err).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', kycLimit: expect.objectContaining({ reason: 'ROLLING_30_DAY', cap: '100.00', used: '60.00', remaining: '40.00' }) });
        expect(wallet(db)).toBe('5000.00');
    });

    test('the cap frees up as payments leave the 30-day window', async () => {
        const db = await world({ perTx: '500.00', rolling: '100.00' });
        spent(db, '99.00', { daysAgo: 31 });
        const e = await create(db, '40.00');
        expect((await fund(db, e.id)).escrow.status).toBe('FUNDED');
    });

    test('two payments racing for the last room: exactly one wins and the wallet is debited once', async () => {
        const db = await world({ perTx: '500.00', rolling: '60.00' }); // room for one 40.20, not two
        const a = await create(db, '40.00');
        const b = await create(db, '40.00');
        const results = await Promise.allSettled([fund(db, a.id), fund(db, b.id)]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const lost = results.find((r) => r.status === 'rejected');
        expect(lost.reason).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED' });
        expect(wallet(db)).toBe('4959.80');
        expect(db.smartEscrow.rows.filter((r) => r.status === 'FUNDED')).toHaveLength(1);
    });

    test('a verified account is not limited, whatever the caps', async () => {
        const db = await world({ kycStatus: 'VERIFIED', perTx: '0.00', rolling: '0.00' });
        const e = await create(db, '40.00');
        expect((await fund(db, e.id)).escrow.status).toBe('FUNDED');
    });

    test('an admin account is not limited', async () => {
        const db = await world({ kycStatus: 'UNVERIFIED', role: 'ADMIN', perTx: '0.00', rolling: '0.00' });
        const e = await create(db, '40.00');
        expect((await fund(db, e.id)).escrow.status).toBe('FUNDED');
    });

    test('PENDING is limited like UNVERIFIED', async () => {
        const db = await world({ kycStatus: 'PENDING', perTx: '10.00', rolling: '1000.00' });
        const e = await create(db, '40.00');
        await expect(fund(db, e.id)).rejects.toMatchObject({ code: 'KYC_LIMIT_EXCEEDED' });
        const within = await world({ kycStatus: 'PENDING' });
        expect((await fund(within, (await create(within, '40.00')).id)).escrow.status).toBe('FUNDED');
    });

    test('REJECTED stays refused outright, whatever the caps', async () => {
        const db = await world({ kycStatus: 'REJECTED', perTx: '1000.00', rolling: '1000.00' });
        const e = await create(db, '40.00');
        await expect(fund(db, e.id)).rejects.toMatchObject({ code: 'KYC_REJECTED', httpStatus: 403 });
        expect(wallet(db)).toBe('5000.00');
    });

    test('a deleted or missing account is refused, never let through', async () => {
        const db = await world();
        await expect(db.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: 4242, currency: 'GHS', amountGhs: '1.00' })))
            .rejects.toMatchObject({ code: 'USER_GONE', httpStatus: 401 });
    });

    test('USDC is never opened by a cap: a limited account is refused, a verified one is not', async () => {
        const db = await world();
        await expect(db.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: BUYER, currency: 'USDC' })))
            .rejects.toMatchObject({ code: 'KYC_REQUIRED', httpStatus: 403 });
        const verified = await world({ kycStatus: 'VERIFIED' });
        await expect(verified.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: BUYER, currency: 'USDC' })))
            .resolves.toEqual({ limited: false });
    });

    test('the lock is taken for a limited account before the used total is read', async () => {
        const db = await world();
        const calls = [];
        db.$queryRawUnsafe.mockImplementation(async (sql, key) => { calls.push('lock'); calls.push(sql, key); return []; });
        const aggregate = db.journalEntry.aggregate;
        db.journalEntry.aggregate = jest.fn(async (...a) => { calls.push('read'); return aggregate(...a); });
        await db.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: BUYER, currency: 'GHS', amountGhs: '1.00' }));
        expect(calls[0]).toBe('lock');
        // The lock is selected FROM, so Prisma gets a real column back (void cannot be deserialized).
        expect(calls[1]).toBe('SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))');
        expect(calls[2]).toBe(`kyc-limit:${BUYER}`);
        expect(calls[3]).toBe('read');
    });
});

describe('deposits are checked and recorded under the same per-account lock', () => {
    const initiate = (db, n, amount = '200.00') => db.$transaction(async (tx) => {
        await kyc.assertDepositAllowedTx(tx, { userId: BUYER, amountGhs: amount });
        await tx.transactionHistory.create({ data: { userId: BUYER, type: 'DEPOSIT_FIAT', status: 'PENDING', amountUsdc: D('10'), txHash: `DEP_${n}_${Math.random()}`, metadata: { amountGhsExact: amount } } });
    });

    test('six parallel initiations of 200.00 against a 1000.00 cap: five pass, one is refused', async () => {
        const db = await world();
        const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => initiate(db, n)));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
        const lost = results.find((r) => r.status === 'rejected');
        expect(lost.reason).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', kycLimit: expect.objectContaining({ requiredFor: 'deposit', reason: 'ROLLING_30_DAY' }) });
        expect(db.transactionHistory.rows.filter((r) => r.type === 'DEPOSIT_FIAT')).toHaveLength(5);
    });

    test('the lock is taken before the pending deposits are totalled', async () => {
        const db = await world();
        const calls = [];
        db.$queryRawUnsafe.mockImplementation(async () => { calls.push('lock'); return []; });
        const findMany = db.transactionHistory.findMany;
        db.transactionHistory.findMany = jest.fn(async (...a) => { calls.push('read'); return findMany(...a); });
        await initiate(db, 1, '10.00');
        expect(calls).toEqual(['lock', 'read']);
    });

    test('a verified account and an admin are not limited; a rejected one is refused; one pesewa over the per-deposit cap is refused', async () => {
        const verified = await world({ kycStatus: 'VERIFIED' });
        await expect(initiate(verified, 1, '999999.00')).resolves.toBeUndefined();
        const rejected = await world({ kycStatus: 'REJECTED' });
        await expect(initiate(rejected, 1, '1.00')).rejects.toMatchObject({ code: 'KYC_REJECTED' });
        const db = await world();
        await expect(initiate(db, 1, '200.00')).resolves.toBeUndefined();
        await expect(initiate(db, 2, '200.01')).rejects.toMatchObject({ kycLimit: expect.objectContaining({ reason: 'PER_TRANSACTION' }) });
    });

    test('both deposit controllers run the check inside the transaction that records the pending row', () => {
        const fs = require('fs');
        for (const f of ['quoteFiatDepositController', 'moolreQuoteDepositController']) {
            const src = fs.readFileSync(require('path').join(__dirname, '..', 'controllers', `${f}.js`), 'utf-8');
            const check = src.indexOf('assertDepositAllowedTx');
            const create = src.indexOf('transactionHistory.create', check);
            expect(check).toBeGreaterThan(-1);
            expect(create).toBeGreaterThan(check);
            expect(src).toMatch(/KycLimitError[\s\S]{0,200}refusalBody/);
        }
    });
});

describe('pay-the-rest is one payment: the per-transaction cap applies to the whole request', () => {
    test('the request-level check sits before the shares settle, on the total still owed', () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'sharedBillService.js'), 'utf-8');
        const rest = src.slice(src.indexOf('settleShare(tx, { tab, bill: current, share, payerId, business, pct })') - 1500);
        const at = rest.indexOf("assertFundingAllowedTx(tx, { userId: payerId, currency: 'GHS', amountGhs: owed.toFixed(2) })");
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThan(rest.indexOf('settleShare(tx, { tab, bill: current'));
    });

    test('three shares of 150.00 each (450.00 to pay in one request) are refused by a 200.00 per-payment cap, though each share fits', async () => {
        const db = await world();
        await expect(db.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: BUYER, currency: 'GHS', amountGhs: '450.00' })))
            .rejects.toMatchObject({ kycLimit: expect.objectContaining({ reason: 'PER_TRANSACTION', cap: '200.00' }) });
        await expect(db.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: BUYER, currency: 'GHS', amountGhs: '150.00' }))).resolves.toMatchObject({ limited: true });
    });
});

describe('the limit state for the status read', () => {
    test('an unverified account sees its caps, what it used, and what is left', async () => {
        const db = await world({ perTx: '200.00', rolling: '1000.00' });
        spent(db, '850.00');
        expect(await kyc.describeForUser(db, BUYER)).toEqual({
            applies: true, limit: '1000.00', used: '850.00', remaining: '150.00',
            perTransactionLimit: '200.00', rolling30DayLimit: '1000.00', windowDays: 30, currency: 'GHS',
        });
    });

    test('a verified account has no cap; every figure is null, never 0', async () => {
        const db = await world({ kycStatus: 'VERIFIED' });
        expect(await kyc.describeForUser(db, BUYER)).toMatchObject({ applies: false, limit: null, used: null, remaining: null, perTransactionLimit: null });
    });

    test('a blocked (rejected) account has no cap that applies', async () => {
        const db = await world({ kycStatus: 'REJECTED' });
        expect(await kyc.describeForUser(db, BUYER)).toMatchObject({ applies: false, limit: null, remaining: null });
    });

    test('when the state cannot be read, everything is null (unknown), never 0', async () => {
        const db = await world();
        db.journalEntry.aggregate = jest.fn(async () => { throw new Error('db down'); });
        expect(await kyc.describeForUser(db, BUYER)).toMatchObject({ applies: null, limit: null, used: null, remaining: null });
        expect(await kyc.describeForUser(db, 4242)).toMatchObject({ applies: null, limit: null });
    });

    test('a full account reports 0.00 remaining as a known figure, not as unknown', async () => {
        const db = await world({ perTx: '200.00', rolling: '100.00' });
        spent(db, '100.00');
        expect(await kyc.describeForUser(db, BUYER)).toMatchObject({ applies: true, used: '100.00', remaining: '0.00' });
    });
});

test('Prisma.Decimal is the arithmetic used (no float drift at the cap)', () => {
    const limits = { perTransaction: D('0.30'), rolling30Day: D('0.30') };
    // 0.1 + 0.2 in floats is 0.30000000000000004: exactly the cap must still pass.
    expect(kyc.evaluate({ limits, used: new Prisma.Decimal('0.1'), amount: new Prisma.Decimal('0.2') }).ok).toBe(true);
});
