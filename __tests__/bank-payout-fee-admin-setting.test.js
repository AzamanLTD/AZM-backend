// =============================================================================
// The BANK payout fee is admin-settable.
//
// It used to be read only from the BANK_PAYOUT_FEE_GHS env var. It is now the
// money setting `bankPayoutFeeGhs` (an exact cedi string, bounded, written with
// a reason, a second factor and both audit records), and the payout reads:
//   the admin setting when one is in effect, else the env var, else the
//   default (no fee agreed: the BANK leg refuses).
// The §P1-3 rule is unchanged whichever source the value came from: a non-zero
// fee keeps the BANK leg closed (BANK_FEE_POLICY_UNAPPROVED) until the refund
// policy for that fee is approved. Nothing here changes what is charged.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/services/totpStepClaimService', () => ({
    verifyAndClaimTotp: jest.fn(async () => ({ ok: true })),
    sendTotpFailure: jest.fn((res) => res.status(401).json({ success: false })),
    sendTotpUnavailable: jest.fn((res) => res.status(503).json({ success: false })),
    TOTP_CODES: { UNAVAILABLE: 'TOTP_UNAVAILABLE' },
}));

const contract = require('../src/lib/moneySettingsContract');
const withdrawals = require('../src/services/nativeGhsWithdrawalService');

const KEY = 'bankPayoutFeeGhs';

function world(role = 'FINANCE_ADMIN') {
    const rows = [];
    let seq = 0;
    const revisions = {
        findFirst: jest.fn(async ({ where = {} } = {}) => {
            const list = rows.filter((r) => r.key === where.key && (!where.effectiveAt || r.effectiveAt <= where.effectiveAt.lte));
            const sorted = [...list].sort((a, b) => (b.effectiveAt - a.effectiveAt) || (b.createdAt - a.createdAt));
            return sorted[0] ? { ...sorted[0] } : null;
        }),
        create: jest.fn(async ({ data }) => { const row = { id: `rev-${++seq}`, createdAt: new Date(Date.now() + seq), ...data }; rows.push(row); return row; }),
    };
    const prisma = {
        adminRoleAssignment: { findUnique: jest.fn(async () => ({ userId: 7, role, assignedAt: new Date('2026-02-01') })) },
        user: {
            findUnique: jest.fn(async ({ select } = {}) => (select && select.isTwoFactorEnabled
                ? { password: 'unused', isTwoFactorEnabled: true, twoFactorSecret: 'JBSWY3DPEHPK3PXP' }
                : { role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') })),
        },
        adminMoneySettingRevision: revisions,
        auditLog: { create: jest.fn(async ({ data }) => ({ id: 'a', ...data })) },
        adminSettingsAuditLog: { create: jest.fn(async ({ data }) => ({ id: 'l', ...data })) },
        globalSettings: { findUnique: jest.fn(async () => null) },
        $queryRawUnsafe: jest.fn(async () => [{ locked: 1 }]),
    };
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
    return { prisma, rows };
}

const router = require('../routes/adminRoutes');
const layer = router.stack.find((l) => l.route && l.route.path === '/money-settings/:key' && l.route.methods.put);

async function put(prisma, key, body) {
    let status = 200; let json = null;
    const req = { app: { get: (k) => (k === 'prisma' ? prisma : null) }, user: { id: 7, role: 'ADMIN', username: 'finance' }, ip: '10.0.0.1', params: { key }, body: { ...body } };
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
    for (const { handle } of layer.route.stack) {
        let advanced = false;
        await handle(req, res, () => { advanced = true; });
        if (!advanced) break;
    }
    return { status, json };
}

const change = (value) => ({ value, note: 'Bank fee agreed with the provider', expectedRevisionId: null, totpToken: '123456' });

const savedEnv = process.env.BANK_PAYOUT_FEE_GHS;
afterEach(() => {
    if (savedEnv === undefined) delete process.env.BANK_PAYOUT_FEE_GHS;
    else process.env.BANK_PAYOUT_FEE_GHS = savedEnv;
});

describe('the bankPayoutFeeGhs money setting', () => {
    test('is a known GHS setting with its own bounds', () => {
        expect(contract.MONEY_SETTING_KEYS).toContain(KEY);
        expect(contract.SETTING_KINDS[KEY]).toBe('ghs');
        expect(contract.BOUNDS[KEY]).toMatchObject({ min: '0.00', max: '1000.00' });
    });

    test.each([
        ['0', '0.00'],
        ['0.00', '0.00'],
        ['2.5', '2.50'],
        ['1000.00', '1000.00'],
    ])('accepts %s as %s', (raw, canonical) => {
        const v = contract.validateValue(KEY, raw);
        expect(v.ok).toBe(true);
        expect(v.valueText).toBe(canonical);
    });

    test.each([
        ['above the ceiling', '1000.01', contract.CODES.OUT_OF_BOUNDS],
        ['negative', '-1.00', contract.CODES.INVALID_VALUE],
        ['an exponent', '1e2', contract.CODES.INVALID_VALUE],
        ['sub-pesewa', '0.001', contract.CODES.INVALID_VALUE],
        ['a JSON number', 0, contract.CODES.INVALID_VALUE],
    ])('refuses a value %s', (_what, raw, code) => {
        const v = contract.validateValue(KEY, raw);
        expect(v.ok).toBe(false);
        expect(v.code).toBe(code);
    });

    test('the step-up threshold keeps its own (much larger) bounds', () => {
        expect(contract.validateValue('stepUpThresholdGhs', '5000.00').ok).toBe(true);
        expect(contract.validateValue('stepUpThresholdGhs', '1000000000.01').code).toBe(contract.CODES.OUT_OF_BOUNDS);
    });

    test('an admin change is stored as a revision and written to both audit trails', async () => {
        const { prisma, rows } = world();
        const out = await put(prisma, KEY, change('0.00'));
        expect(out.status).toBe(200);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ key: KEY, kind: 'ghs', valueText: '0.00', adminId: 7 });
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
        expect(prisma.adminSettingsAuditLog.create).toHaveBeenCalledTimes(1);
    });

    test('an out-of-bounds admin change is refused and nothing is stored', async () => {
        const { prisma, rows } = world();
        const out = await put(prisma, KEY, change('5000.00'));
        expect(out.status).toBe(400);
        expect(out.json.code).toBe(contract.CODES.OUT_OF_BOUNDS);
        expect(rows).toHaveLength(0);
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('the BANK payout fee precedence: admin setting, else env, else default', () => {
    const revisionPrisma = (row) => ({ adminMoneySettingRevision: { findFirst: jest.fn(async () => row) } });
    const adminRow = (valueText) => ({ key: KEY, kind: 'ghs', valueText, effectiveAt: new Date('2026-01-01'), createdAt: new Date('2026-01-01') });

    test('no admin setting and no env: no fee agreed, the BANK leg refuses as unevidenced', async () => {
        delete process.env.BANK_PAYOUT_FEE_GHS;
        const out = await withdrawals.resolveBankPayoutFeePolicy(revisionPrisma(null));
        expect(out).toEqual({ policy: null, unapproved: false, source: 'default' });
    });

    test('no admin setting: the env value is used, as before', async () => {
        process.env.BANK_PAYOUT_FEE_GHS = '0';
        const out = await withdrawals.resolveBankPayoutFeePolicy(revisionPrisma(null));
        expect(out.source).toBe('env');
        expect(out.policy).toMatchObject({ code: 'BANK_FEE_V1', feeGhs: '0.00' });
    });

    test('an admin setting of 0.00 enables the zero-fee rail with no env value', async () => {
        delete process.env.BANK_PAYOUT_FEE_GHS;
        const out = await withdrawals.resolveBankPayoutFeePolicy(revisionPrisma(adminRow('0.00')));
        expect(out.source).toBe('admin');
        expect(out.policy).toMatchObject({ code: 'BANK_FEE_V1', feeGhs: '0.00' });
    });

    test('the admin setting wins over the env value', async () => {
        process.env.BANK_PAYOUT_FEE_GHS = '0';
        const out = await withdrawals.resolveBankPayoutFeePolicy(revisionPrisma(adminRow('3.00')));
        expect(out.source).toBe('admin');
        // §P1-3 still applies: a non-zero fee keeps the rail closed.
        expect(out.policy).toBeNull();
        expect(out.unapproved).toBe(true);
    });

    test('a non-zero env fee is still unapproved when no admin setting exists', async () => {
        process.env.BANK_PAYOUT_FEE_GHS = '2.50';
        const out = await withdrawals.resolveBankPayoutFeePolicy(revisionPrisma(null));
        expect(out).toMatchObject({ policy: null, unapproved: true, source: 'env' });
    });

    test('the revision query asks for this key, in effect now', async () => {
        const prisma = revisionPrisma(null);
        const now = new Date('2026-12-01T00:00:00Z');
        await withdrawals.resolveBankPayoutFeePolicy(prisma, { now });
        const q = prisma.adminMoneySettingRevision.findFirst.mock.calls[0][0];
        expect(q.where).toEqual({ key: KEY, effectiveAt: { lte: now } });
    });

    test('an unreadable setting falls back to the env value, never to a guessed fee', async () => {
        process.env.BANK_PAYOUT_FEE_GHS = '0';
        const prisma = { adminMoneySettingRevision: { findFirst: jest.fn(async () => { throw new Error('relation does not exist'); }) } };
        const out = await withdrawals.resolveBankPayoutFeePolicy(prisma);
        expect(out.source).toBe('env');
        expect(out.policy.feeGhs).toBe('0.00');
    });

    test('a client without the revision table (stubs, old databases) reads the env value', async () => {
        process.env.BANK_PAYOUT_FEE_GHS = '0';
        const out = await withdrawals.resolveBankPayoutFeePolicy({});
        expect(out.source).toBe('env');
        expect(out.policy.feeGhs).toBe('0.00');
    });

    test('a non-ghs or empty revision row is ignored', async () => {
        delete process.env.BANK_PAYOUT_FEE_GHS;
        const out = await withdrawals.resolveBankPayoutFeePolicy(revisionPrisma({ key: KEY, kind: 'bps', valueInt: 0, valueText: null }));
        expect(out.source).toBe('default');
        expect(out.policy).toBeNull();
    });

    test('bankPayoutFeePolicy returns just the policy', async () => {
        delete process.env.BANK_PAYOUT_FEE_GHS;
        expect(await withdrawals.bankPayoutFeePolicy(revisionPrisma(adminRow('0')))).toMatchObject({ feeGhs: '0.00' });
        expect(await withdrawals.bankPayoutFeePolicy(revisionPrisma(null))).toBeNull();
    });
});
