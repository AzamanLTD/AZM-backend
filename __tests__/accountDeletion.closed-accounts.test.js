/**
 * Everything that can happen AFTER an account is closed: a credit refused by the database guard is held
 * for a person rather than retried for ever; a hold is settled once; a fresh agreement is needed when
 * points were earned; a frozen dispute blocks; and the report of already-closed accounts that still hold
 * something.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { person, createStore, NOW } = require('../test-support/accountDeletionFixtures');
const { isClosedAccountRefusal, flagClosedAccount, isFlagged } = require('../services/accountDeletion/lateMoney');
const { resolveFund } = require('../services/accountDeletion/inboundFunds');
const { acknowledgeForfeit } = require('../services/accountDeletion/requestService');
const { computeBlockers, forfeitsIncreased } = require('../services/accountDeletion/blockers');
const { CLASSIFICATION, SCRUB_COLUMNS } = require('../services/accountDeletion/erasurePlan');
const { buildReport, parseArgs } = require('../scripts/closed-accounts-report');

const refusal = () => Object.assign(new Error('Invalid `prisma.user.update()` invocation: ACCOUNT_ERASED: a closed account cannot be credited'), { code: 'P2010', meta: { code: 'P0001' } });

describe('recognising the database guard', () => {
    test('the refusal is recognised under each shape Prisma gives it; other errors are not', () => {
        expect(isClosedAccountRefusal(refusal())).toBe(true);
        expect(isClosedAccountRefusal({ message: 'x', meta: { message: 'ERROR: ACCOUNT_ERASED: a closed account' } })).toBe(true);
        expect(isClosedAccountRefusal({ message: 'x', cause: { message: 'ACCOUNT_ERASED' } })).toBe(true);
        expect(isClosedAccountRefusal(new Error('connection reset'))).toBe(false);
        expect(isClosedAccountRefusal(null)).toBe(false);
    });
});

describe('flagging a refused credit', () => {
    test('is recorded once per item, never throws, and a second call finds the same row', async () => {
        const prisma = createStore({});
        expect(await flagClosedAccount(prisma, { userId: 10, source: 'ESCROW_EXPIRY', ref: 'e1', amount: '5', currency: 'USDC' })).toBe(true);
        expect(await flagClosedAccount(prisma, { userId: 10, source: 'ESCROW_EXPIRY', ref: 'e1', amount: '5', currency: 'USDC' })).toBe(true);
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(1);
        expect(prisma.tables.unresolvedInboundFund[0]).toMatchObject({ source: 'ESCROW_EXPIRY', providerRef: 'e1', outputRef: '', status: 'OPEN' });
        expect(await isFlagged(prisma, 'ESCROW_EXPIRY', 'e1')).toBe(true);
        expect(await isFlagged(prisma, 'ESCROW_EXPIRY', 'e2')).toBe(false);
    });

    test('a failure to record is reported as false, not thrown; a missing table or stub means nothing is flagged', async () => {
        const broken = createStore({});
        broken.unresolvedInboundFund.create = async () => { throw new Error('db down'); };
        expect(await flagClosedAccount(broken, { userId: 1, source: 'X', ref: 'r' })).toBe(false);
        expect(await isFlagged({}, 'X', 'r')).toBe(false);
        const noTable = { unresolvedInboundFund: { findFirst: async () => { throw Object.assign(new Error('missing'), { code: 'P2021' }); } } };
        expect(await isFlagged(noTable, 'X', 'r')).toBe(false);
    });
});

describe('workers skip and flag a closed account instead of looping', () => {
    const EscrowExpiryWorker = require('../workers/escrowExpiryWorker');
    jest.mock('../services/escrowService', () => ({ _refundEscrow: jest.fn() }));
    const escrowService = require('../services/escrowService');
    beforeEach(() => escrowService._refundEscrow.mockReset());

    test('an escrow refund the guard refuses is flagged once and not tried again on the next pass', async () => {
        const escrow = { id: 'esc-1', payerId: 10, payeeId: 11, amountUsdc: '50', ticket: null };
        const prisma = createStore({});
        prisma.smartEscrow = { findMany: jest.fn().mockResolvedValue([escrow]) };
        prisma.transitBooking = { findFirst: jest.fn().mockResolvedValue(null) };
        escrowService._refundEscrow.mockRejectedValue(refusal());
        const worker = new EscrowExpiryWorker(prisma, null, null, { emitBalanceUpdate: jest.fn() });

        await worker._expireInactiveFunded(NOW);
        expect(escrowService._refundEscrow).toHaveBeenCalledTimes(1);
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(1);
        expect(prisma.tables.unresolvedInboundFund[0]).toMatchObject({ userId: 10, source: 'ESCROW_EXPIRY', providerRef: 'esc-1', status: 'OPEN' });

        await worker._expireInactiveFunded(NOW); // the next pass: skipped
        expect(escrowService._refundEscrow).toHaveBeenCalledTimes(1);
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(1);
    });

    test('an ordinary failure is not flagged: it is retried as before', async () => {
        const escrow = { id: 'esc-2', payerId: 10, payeeId: 11, ticket: null };
        const prisma = createStore({});
        prisma.smartEscrow = { findMany: jest.fn().mockResolvedValue([escrow]) };
        prisma.transitBooking = { findFirst: jest.fn().mockResolvedValue(null) };
        escrowService._refundEscrow.mockRejectedValue(new Error('network'));
        const worker = new EscrowExpiryWorker(prisma, null, null, { emitBalanceUpdate: jest.fn() });
        await worker._expireInactiveFunded(NOW);
        await worker._expireInactiveFunded(NOW);
        expect(escrowService._refundEscrow).toHaveBeenCalledTimes(2);
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(0);
    });
});

describe('a provider callback for a closed account is held and answered 200', () => {
    jest.mock('../services/fiatSettlementService', () => ({ settleFiatWithdrawal: jest.fn() }));
    const { settleFiatWithdrawal } = require('../services/fiatSettlementService');
    const settlementWebhook = require('../controllers/fiatSettlementWebhook.controller');
    const call = async (prisma, body) => {
        const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b2) { this.body = b2; return this; } };
        await settlementWebhook.mtnDisbursementWebhook({ body, headers: { 'x-mtn-webhook-secret': 'mtn-test-secret' }, app: { get: (k) => ({ prisma, socketio: null }[k]) } }, res);
        return res;
    };
    const savedSecret = process.env.MTN_WEBHOOK_SECRET;
    beforeAll(() => { process.env.MTN_WEBHOOK_SECRET = 'mtn-test-secret'; });
    afterAll(() => { if (savedSecret === undefined) delete process.env.MTN_WEBHOOK_SECRET; else process.env.MTN_WEBHOOK_SECRET = savedSecret; });
    beforeEach(() => settleFiatWithdrawal.mockReset());

    test('a failed payout returned to a closed account is flagged once and the provider is told 200', async () => {
        const prisma = createStore({ user: [person(10, { isDeleted: true })], transactionHistory: [{ id: 'th1', userId: 10, txHash: 'WD-REF-1', type: 'WITHDRAWAL', status: 'PENDING', amountUsdc: 5, createdAt: NOW }] });
        settleFiatWithdrawal.mockRejectedValue(refusal());
        const res = await call(prisma, { reference: 'WD-REF-1', status: 'FAILED', amount: 40 });
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ success: true, data: { held: true, reference: 'WD-REF-1' } });
        expect(prisma.tables.unresolvedInboundFund).toEqual([expect.objectContaining({ userId: 10, source: 'PAYOUT_RETURN', providerRef: 'WD-REF-1', currency: 'GHS', status: 'OPEN' })]);
        await call(prisma, { reference: 'WD-REF-1', status: 'FAILED', amount: 40 });
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(1);
    });

    test('any other failure is still answered as a failure, so the provider retries', async () => {
        const prisma = createStore({ user: [person(10)], transactionHistory: [] });
        settleFiatWithdrawal.mockRejectedValue(new Error('db down'));
        const res = await call(prisma, { reference: 'WD-REF-2', status: 'FAILED' });
        expect(res.statusCode).toBe(500);
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(0);
    });
});

describe('settling a hold, once', () => {
    const hold = (extra = {}) => ({ id: 'f1', userId: 10, source: 'TATUM_CRYPTO', providerRef: '0xh', outputRef: '', amount: '12.5', currency: 'USDC', status: 'OPEN', note: null, resolvedAt: null, resolvedById: null, resolutionNote: null, refundReference: null, createdAt: NOW, updatedAt: NOW, ...extra });
    const go = (prisma, body, id = 'f1', adminId = 1) => resolveFund(prisma, { id, adminId, adminName: 'root', body, ipAddress: '10.0.0.1', now: NOW });

    test('a refund is recorded with its reference, audited, and the hold is closed', async () => {
        const prisma = createStore({ unresolvedInboundFund: [hold()] });
        const out = await go(prisma, { resolution: 'refunded', refundReference: 'MOOLRE-998' });
        expect(out.replayed).toBe(false);
        expect(prisma.tables.unresolvedInboundFund[0]).toMatchObject({ status: 'REFUNDED', refundReference: 'MOOLRE-998', resolvedById: 1, resolvedAt: NOW });
        expect(prisma.tables.auditLog).toEqual([expect.objectContaining({ action: 'ACCOUNT_DELETION_FUND_RESOLVED', actorId: 1, targetId: 'f1', metadata: expect.objectContaining({ resolution: 'REFUNDED', refundReference: 'MOOLRE-998', amount: '12.5' }) })]);
    });

    test('one hold cannot pay twice: a second admin, or a different decision, is refused and changes nothing', async () => {
        const prisma = createStore({ unresolvedInboundFund: [hold()] });
        await go(prisma, { resolution: 'REFUNDED', refundReference: 'A' });
        const before = JSON.stringify(prisma.tables);
        await expect(go(prisma, { resolution: 'REFUNDED', refundReference: 'B' }, 'f1', 2)).rejects.toMatchObject({ code: 'ALREADY_RESOLVED', status: 409 });
        await expect(go(prisma, { resolution: 'DISMISSED', note: 'oops' }, 'f1', 2)).rejects.toMatchObject({ code: 'ALREADY_RESOLVED' });
        expect(JSON.stringify(prisma.tables)).toBe(before);
    });

    test('the identical request again returns the record and writes no second audit row', async () => {
        const prisma = createStore({ unresolvedInboundFund: [hold()] });
        await go(prisma, { resolution: 'REFUNDED', refundReference: 'A' });
        const again = await go(prisma, { resolution: 'REFUNDED', refundReference: 'A' });
        expect(again.replayed).toBe(true);
        expect(prisma.tables.auditLog).toHaveLength(1);
    });

    test('two calls that both saw it OPEN: only one wins the conditional write', async () => {
        const prisma = createStore({ unresolvedInboundFund: [hold()] });
        const realFind = prisma.unresolvedInboundFund.findUnique;
        let stale = 0;
        prisma.unresolvedInboundFund.findUnique = async (q) => (stale++ < 2 ? hold() : realFind(q));
        const results = await Promise.allSettled([go(prisma, { resolution: 'REFUNDED', refundReference: 'A' }), go(prisma, { resolution: 'REFUNDED', refundReference: 'B' }, 'f1', 2)]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(prisma.tables.auditLog).toHaveLength(1);
    });

    test('a refund needs its reference, a dismissal needs a reason, an unknown hold is 404', async () => {
        const prisma = createStore({ unresolvedInboundFund: [hold()] });
        await expect(go(prisma, { resolution: 'REFUNDED' })).rejects.toMatchObject({ code: 'REFUND_REFERENCE_REQUIRED' });
        await expect(go(prisma, { resolution: 'DISMISSED' })).rejects.toMatchObject({ code: 'NOTE_REQUIRED' });
        await expect(go(prisma, { resolution: 'PAID' })).rejects.toMatchObject({ code: 'INVALID_RESOLUTION' });
        await expect(go(prisma, { resolution: 'DISMISSED', note: 'duplicate' }, 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
        expect(prisma.tables.unresolvedInboundFund[0].status).toBe('OPEN');
    });
});

describe('points earned after the agreement', () => {
    test('forfeitsIncreased compares what is held now with what was agreed', () => {
        expect(forfeitsIncreased(null, { azmPoints: '5' })).toBe(false);
        expect(forfeitsIncreased({ azmPoints: '12' }, { azmPoints: '12' })).toBe(false);
        expect(forfeitsIncreased({ azmPoints: '5' }, { azmPoints: '12' })).toBe(false);
        expect(forfeitsIncreased({ azmPoints: '12.5' }, { azmPoints: '12' })).toBe(true);
        expect(forfeitsIncreased({ discountCredit: '1' }, { azmPoints: '12' })).toBe(true);
        expect(forfeitsIncreased({ azmPoints: '1' }, null)).toBe(true);
    });

    test('agreeing again stores the new amounts and is audited; it needs an open request', async () => {
        const req = { id: 'r1', userId: 10, activeKey: '10', erasureRef: 'ER-x', status: 'PENDING', requestedAt: NOW, scheduledFor: NOW, forfeitAcknowledgedAt: null, forfeitSnapshot: { azmPoints: '2' }, createdAt: NOW, updatedAt: NOW };
        const prisma = createStore({ user: [person(10, { activeDiscountCredit: '4.5' })], accountDeletionRequest: [req] });
        const out = await acknowledgeForfeit(prisma, { userId: 10, now: NOW });
        expect(out.forfeits).toEqual({ azmPoints: '12', discountCredit: '4.5' });
        expect(prisma.tables.accountDeletionRequest[0]).toMatchObject({ forfeitAcknowledgedAt: NOW, forfeitSnapshot: { azmPoints: '12', discountCredit: '4.5' } });
        expect(prisma.tables.auditLog[0]).toMatchObject({ action: 'ACCOUNT_DELETION_FORFEIT_ACKNOWLEDGED', actorId: 10 });
        const none = createStore({ user: [person(10)] });
        await expect(acknowledgeForfeit(none, { userId: 10 })).rejects.toMatchObject({ code: 'NO_OPEN_REQUEST' });
    });
});

describe('a transaction frozen for a dispute blocks, however old', () => {
    test('FROZEN_DISPUTE blocks; a completed or failed one does not', async () => {
        const row = (status, days) => ({ id: `t-${status}`, userId: 10, status, createdAt: new Date(NOW.getTime() - days * 86400000) });
        const codes = async (rows) => (await computeBlockers(createStore({ user: [person(10), person(11)], transactionHistory: rows }), 10, { now: NOW })).map((b) => b.code);
        expect(await codes([row('FROZEN_DISPUTE', 400)])).toEqual(['DISPUTED_TRANSACTIONS']);
        expect(await codes([row('COMPLETED', 1), row('FAILED', 1)])).toEqual([]);
    });
});

describe('the trade proof picture is scrubbed on purpose', () => {
    test('it is on the retain-and-scrub list for trades, and the reason says why and who should confirm', () => {
        expect(SCRUB_COLUMNS.trade).toContain('proofUrl');
        expect(CLASSIFICATION.Trade.why).toMatch(/deliberate/);
        expect(CLASSIFICATION.Trade.why).toMatch(/Compliance should confirm/);
    });
});

describe('the report of closed accounts that still hold something', () => {
    test('lists a closed account with a balance or an open item, and leaves clean and live accounts out', async () => {
        const prisma = createStore({
            user: [
                person(20, { isDeleted: true, availableBalance: '3.5', azmBalance: 0 }),
                person(21, { isDeleted: true, azmBalance: 0 }),
                person(22, { isDeleted: false, availableBalance: '9' }),
                person(23, { isDeleted: true, azmBalance: 0 }),
            ],
            businessOrder: [{ id: 'o1', customerId: 23, status: 'PENDING', createdAt: NOW }],
        });
        const { summary, rows } = await buildReport(prisma, { now: NOW });
        expect(summary).toMatchObject({ scanned: 3, holding: 2, truncated: false });
        expect(rows.map((r) => r.userId)).toEqual([20, 23]);
        expect(rows[0].balances).toEqual({ availableBalance: '3.5' });
        expect(rows[1].blockers.map((b) => b.code)).toContain('OPEN_ORDERS');
    });

    test('it stops at the limit, and never reads DATABASE_URL', () => {
        expect(parseArgs([], { DATABASE_URL: 'postgres://prod' }).url).toBeNull();
        expect(parseArgs(['--url', 'postgres://ro', '--limit', '2'], {})).toMatchObject({ url: 'postgres://ro', limit: 2 });
        expect(() => parseArgs(['--write'], {})).toThrow(/Unknown argument/);
    });

    test('it issues no write: the script has no create, update, delete or raw execute', () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'scripts', 'closed-accounts-report.js'), 'utf8');
        expect(src.replace(/\/\/.*$/gm, '')).not.toMatch(/\.(create|update|upsert|delete|deleteMany|updateMany|createMany|\$executeRaw\w*)\s*\(/);
    });
});

describe('every file that uses the closed-account helpers imports them at the top level', () => {
    // The helpers are used inside error handlers that tests rarely reach, so an import placed inside a
    // function (or missing) would only show up as a ReferenceError in production. Check the source.
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..');
    const files = [
        'controllers/quoteFiatDepositController.js', 'controllers/moolreQuoteDepositController.js', 'controllers/fiatSettlementWebhook.controller.js',
        'controllers/depositController.js', 'workers/escrowExpiryWorker.js', 'workers/tradeWorker.js', 'workers/vaultWorker.js', 'workers/susuWorker.js',
        'workers/depositReconciliationWorker.js',
    ];
    test.each(files)('%s', (file) => {
        const src = fs.readFileSync(path.join(root, file), 'utf8');
        const used = ['isClosedAccountRefusal', 'flagClosedAccount', 'isFlagged', 'parkIfErased'].filter((n) => new RegExp(`\\b${n}\\(`).test(src));
        expect(used.length).toBeGreaterThan(0);
        const top = src.split(/\r?\n/).filter((l) => /^const \{[^}]*\} = require\('\.\.\/services\/accountDeletion\/lateMoney'\);/.test(l)).join(' ');
        for (const n of used) expect(top).toMatch(new RegExp(`\\b${n}\\b`));
        // and before the first function or export, so it is not inside a function body
        const lines = src.split(/\r?\n/);
        const at = lines.findIndex((l) => /lateMoney'\);/.test(l) && /^const \{/.test(l));
        const firstBody = lines.findIndex((l) => /^(async )?function |^exports\.|^module\.exports|^class /.test(l));
        expect(at).toBeGreaterThan(-1);
        if (firstBody > -1 && file !== 'controllers/depositController.js') expect(at).toBeLessThan(firstBody); // that file has helpers above its imports
    });
});
