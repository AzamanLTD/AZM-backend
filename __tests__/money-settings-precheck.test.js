// =============================================================================
// A money-settings change that will be refused does not use up the admin's
// one-time code.
//
// PUT /api/admin/money-settings/:key ran require2FA before the value was
// checked: an out-of-bounds value (or an unknown key, a missing reason, a
// stale revision) claimed the authenticator code, then was refused, and the
// admin had to wait for the next code. Every check the write makes now runs
// first (precheckWrite), as the Fee Lab publish checks before its second
// factor; the second factor runs only for a change that would be stored.
// The precheck sits after the money.settings.write check, so a caller
// without that right is refused before any of it.
//
// The route's real middleware chain runs here (permission, precheck, second
// factor, controller); the authenticator check is a recorded stand-in, so
// the tests see whether a code was claimed.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/services/totpStepClaimService', () => ({
    verifyAndClaimTotp: jest.fn(async () => ({ ok: true })),
    sendTotpFailure: jest.fn((res) => res.status(401).json({ success: false })),
    sendTotpUnavailable: jest.fn((res) => res.status(503).json({ success: false })),
    TOTP_CODES: { UNAVAILABLE: 'TOTP_UNAVAILABLE' },
}));

const totp = require('../src/services/totpStepClaimService');
const contract = require('../src/lib/moneySettingsContract');

const KEY = 'quoteTtl.payment_topup';

function world(role = 'FINANCE_ADMIN') {
    const rows = [];
    let seq = 0;
    const revisions = {
        findFirst: jest.fn(async ({ where = {}, orderBy } = {}) => {
            const list = rows.filter((r) => r.key === where.key && (!where.effectiveAt || r.effectiveAt <= where.effectiveAt.lte));
            const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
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

// The route's own middleware chain, as Express runs it.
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

const ok = { value: 120, note: 'Longer quotes', expectedRevisionId: null, totpToken: '123456' };

beforeEach(() => totp.verifyAndClaimTotp.mockClear());

describe('a change that will be refused', () => {
    test.each([
        ['a value out of bounds', KEY, { ...ok, value: 5000 }, 400, contract.CODES.OUT_OF_BOUNDS],
        ['an unknown setting', 'quoteTtl.nope', ok, 400, contract.CODES.UNKNOWN_KEY],
        ['no reason', KEY, { ...ok, note: '  ' }, 400, contract.CODES.REASON_REQUIRED],
        ['the owner\'s protected decision', 'balanceHeadlineMode', { ...ok, value: 'NATIVE_ONLY' }, 409, contract.CODES.OWNER_RESOLVED],
        ['no stated revision', KEY, { value: 120, note: 'x', totpToken: '123456' }, 428, 'MONEY_SETTING_EXPECTED_REVISION_REQUIRED'],
    ])('%s is refused before the second factor: the code is not used', async (_what, key, body, status, code) => {
        const { prisma, rows } = world();
        const out = await put(prisma, key, body);
        expect(out.status).toBe(status);
        expect(out.json.code).toBe(code);
        expect(totp.verifyAndClaimTotp).not.toHaveBeenCalled();
        expect(rows).toHaveLength(0);
    });

    test('a stale revision is refused before the second factor too', async () => {
        const { prisma, rows } = world();
        const first = await put(prisma, KEY, ok);
        expect(first.status).toBe(200);
        totp.verifyAndClaimTotp.mockClear();
        const resent = await put(prisma, KEY, ok);
        expect(resent.status).toBe(409);
        expect(resent.json.code).toBe('MONEY_SETTING_CHANGED_MEANWHILE');
        expect(totp.verifyAndClaimTotp).not.toHaveBeenCalled();
        expect(rows).toHaveLength(1);
    });
});

describe('a change that will be stored', () => {
    test('needs the second factor, and is stored once it is given', async () => {
        const { prisma, rows } = world();
        const out = await put(prisma, KEY, ok);
        expect(out.status).toBe(200);
        expect(totp.verifyAndClaimTotp).toHaveBeenCalledTimes(1);
        expect(rows).toHaveLength(1);
    });

    test('without the code it is still refused', async () => {
        const { prisma, rows } = world();
        const { totpToken, ...noCode } = ok;
        const out = await put(prisma, KEY, noCode);
        expect(out.status).toBe(401);
        expect(out.json.code).toBe('2FA_REQUIRED');
        expect(rows).toHaveLength(0);
    });
});

describe('someone without money.settings.write', () => {
    test('is refused before any check of the value', async () => {
        const { prisma } = world('READ_ONLY_ADMIN');
        const out = await put(prisma, KEY, { ...ok, value: 5000 });
        expect(out.status).toBe(403);
        expect(out.json.code).not.toBe(contract.CODES.OUT_OF_BOUNDS);
        expect(prisma.adminMoneySettingRevision.findFirst).not.toHaveBeenCalled();
    });
});
