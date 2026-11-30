// =============================================================================
// A native cedi payout is sized for approval by its real value.
//
// A native-GHS withdrawal (settlementCurrency GHS_NATIVE) is stored with
// amount 0 and its value in amountGhs. The approval tiers ($10,000+ needs two
// admins, $50,000+ three with Finance/Compliance) were sized from `amount`,
// so every cedi payout, however large, needed one approval. Now the tier is
// sized from amountGhs at the platform transaction rate, both when an
// approval request is created, when it is approved (approveRequest) and when
// the withdrawal is approved.
//
// The rate is read through the fresh-rate gate quotes use
// (getFreshServerRateGhsPerUsdc). Reading the raw liveRetailRate never
// failed closed: the column defaults to 12.50, so a stale or never-synced
// rate still sized the payout. Now a stale, untrusted or missing rate, and a
// missing or zero amountGhs, size the payout as the strictest tier.
// r272-withdrawal-rbac-tier-enforcement.pg.test.js covers the USDC tiers on
// PostgreSQL.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const rbac = require('../controllers/adminRbacController');
const ctrl = require('../controllers/adminController');

// A fresh, provider-observed rate (as the rate sync writes it).
const freshRow = (rate) => ({ liveRetailRate: rate, liveRateSource: 'KOTANI_PAY', lastExternalSync: new Date(), lastAdminSetAt: null });
const settingsRow = (row) => ({ globalSettings: { findUnique: jest.fn(async () => row) } });
const settings = (rate) => settingsRow(rate == null ? null : freshRow(rate));
const CEDI = (amountGhs) => ({ id: 5, userId: 40, amount: 0, amountGhs, settlementCurrency: 'GHS_NATIVE', status: 'PENDING' });
const STRICTEST = 3;

describe('withdrawalApprovalValue', () => {
    test('a USDC withdrawal is sized by its amount', async () => {
        expect(await rbac.withdrawalApprovalValue(settings(12.5), { amount: 15000, settlementCurrency: null })).toBe(15000);
    });

    test('a cedi payout is sized by amountGhs at the transaction rate', async () => {
        // GHS 250,000 at 12.5 cedis per USDC = 20,000: the two-approval tier.
        const value = await rbac.withdrawalApprovalValue(settings(12.5), CEDI(250000));
        expect(value).toBe(20000);
        expect(rbac.getApprovalRequirement('WITHDRAWAL', value).requiredApprovals).toBe(2);
        // GHS 700,000 = 56,000: three approvals.
        expect(rbac.getApprovalRequirement('WITHDRAWAL', await rbac.withdrawalApprovalValue(settings(12.5), CEDI(700000))).requiredApprovals).toBe(3);
    });

    test('with no usable rate a cedi payout takes the top tier', async () => {
        for (const rate of [null, 0]) {
            const value = await rbac.withdrawalApprovalValue(settings(rate), CEDI(100));
            expect(rbac.getApprovalRequirement('WITHDRAWAL', value).requiredApprovals).toBe(STRICTEST);
        }
    });

    test('a stale rate sizes a small cedi payout as the strictest tier, not by the stored 12.50', async () => {
        const stale = { ...freshRow(12.5), lastExternalSync: new Date(Date.now() - 2 * 60 * 60 * 1000) };
        const value = await rbac.withdrawalApprovalValue(settingsRow(stale), CEDI(100));
        expect(value).toBe(Number.POSITIVE_INFINITY);
        expect(rbac.getApprovalRequirement('WITHDRAWAL', value).requiredApprovals).toBe(STRICTEST);
    });

    test('a never-synced column default (12.50, MOCK) or a manually set rate is not a usable rate', async () => {
        const neverSynced = { liveRetailRate: '12.50', liveRateSource: 'MOCK', lastExternalSync: null, lastAdminSetAt: null };
        const manual = { ...freshRow(12.5), liveRateSource: 'AZM_ADMIN_OVERRIDE' };
        for (const row of [neverSynced, manual]) {
            expect(await rbac.withdrawalApprovalValue(settingsRow(row), CEDI(100))).toBe(Number.POSITIVE_INFINITY);
        }
    });

    test('a cedi payout with a null or zero amountGhs is the strictest tier, not 0', async () => {
        for (const amountGhs of [null, undefined, 0, '0.00', -5]) {
            const value = await rbac.withdrawalApprovalValue(settings(12.5), CEDI(amountGhs));
            expect(value).toBe(Number.POSITIVE_INFINITY);
            expect(rbac.getApprovalRequirement('WITHDRAWAL', value).requiredApprovals).toBe(STRICTEST);
        }
    });

    test('a database failure is not mistaken for a missing rate', async () => {
        const db = { globalSettings: { findUnique: jest.fn(async () => { throw new Error('connection reset'); }) } };
        await expect(rbac.withdrawalApprovalValue(db, CEDI(100))).rejects.toThrow('connection reset');
    });
});

describe('approving a large cedi payout', () => {
    function prismaStub(withdrawal) {
        const db = {
            withdrawal: {
                findUnique: jest.fn(async () => ({ ...withdrawal })),
                updateMany: jest.fn(async () => ({ count: 1 })),
            },
            adminRoleAssignment: { findUnique: jest.fn(async () => null) },
            user: { findUnique: jest.fn(async () => ({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date(0) })) },
            adminApprovalRequest: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 0 })) },
            ...settings(12.5),
        };
        db.$transaction = jest.fn(async (fn) => fn(db));
        return db;
    }

    test('one admin cannot approve GHS 250,000 alone: the quorum is required and nothing changes', async () => {
        const prisma = prismaStub(CEDI(250000));
        let status = 200; let body = null;
        await ctrl.approveWithdrawal({
            params: { id: '5' }, body: {}, user: { id: 1, role: 'ADMIN', username: 'ops' },
            app: { get: (k) => (k === 'prisma' ? prisma : (k === 'socketio' ? { to: () => ({ emit: () => {} }) } : undefined)) },
        }, { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
        expect(status).toBe(403);
        expect(body.code).toBe('WITHDRAWAL_APPROVAL_QUORUM_REQUIRED');
        expect(prisma.withdrawal.updateMany).not.toHaveBeenCalled();
    });
});

describe('creating the approval request for a cedi payout', () => {
    test('the request is formed under the tier of the payout\'s real value', async () => {
        const created = [];
        const prisma = {
            adminRoleAssignment: { findUnique: jest.fn(async () => null) },
            user: { findUnique: jest.fn(async () => ({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date(0) })) },
            withdrawal: { findUnique: jest.fn(async () => CEDI(250000)) },
            adminApprovalRequest: { create: jest.fn(async ({ data }) => { created.push(data); return { id: 1, ...data }; }) },
            ...settings(12.5),
        };
        let body = null;
        await rbac.createApprovalRequest({
            body: { type: 'WITHDRAWAL', entityId: '5', description: 'large cedi payout' },
            user: { id: 1, role: 'ADMIN' },
            app: { get: () => prisma },
        }, { status() { return this; }, json(b) { body = b; return this; } });
        expect(created).toHaveLength(1);
        expect(created[0].requiredApprovals).toBe(2);
        expect(created[0].status).toBe('PENDING');
        expect(body.autoApproved).toBe(false);
    });
});

describe('approveRequest on a cedi payout', () => {
    // A SUPER_ADMIN opening the approval chain of a $50,000+ request is
    // refused until a Finance or Compliance admin has approved. The cedi
    // request's stored amount is 0, so this was sized as the auto-approve
    // tier and the check never ran.
    function db({ withdrawal, settingsRow: row }) {
        const requests = new Map([[10, {
            id: 10, type: 'WITHDRAWAL', entityId: '5', amount: '0', requestedBy: 1,
            requiredApprovals: 3, approvals: [], status: 'PENDING',
        }]]);
        const d = {
            adminApprovalRequest: {
                findUnique: jest.fn(async ({ where }) => (requests.has(where.id) ? JSON.parse(JSON.stringify(requests.get(where.id))) : null)),
                updateMany: jest.fn(async ({ where, data }) => {
                    const r = requests.get(where.id);
                    if (!r || r.status !== where.status) return { count: 0 };
                    Object.assign(r, data);
                    return { count: 1 };
                }),
            },
            adminRoleAssignment: { findUnique: jest.fn(async ({ where }) => ({ 2: { userId: 2, role: 'SUPER_ADMIN' }, 3: { userId: 3, role: 'FINANCE_ADMIN' } }[where.userId] || null)) },
            user: { findUnique: jest.fn(async () => ({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date(0) })) },
            withdrawal: { findUnique: jest.fn(async () => withdrawal) },
            globalSettings: { findUnique: jest.fn(async () => row) },
            requests,
        };
        d.$transaction = async (fn) => fn(d);
        return d;
    }
    const approve = async (prisma, userId) => {
        const res = { _status: 200, _body: null, status(s) { this._status = s; return this; }, json(b) { this._body = b; return this; } };
        await rbac.approveRequest({ user: { id: userId, role: 'ADMIN' }, params: { id: '10' }, body: {}, app: { get: (k) => (k === 'prisma' ? prisma : null) } }, res);
        return res;
    };

    test('GHS 700,000 (56,000 at 12.5) needs a Finance or Compliance admin first', async () => {
        const prisma = db({ withdrawal: CEDI(700000), settingsRow: freshRow(12.5) });
        const superFirst = await approve(prisma, 2);
        expect(superFirst._status).toBe(403);
        expect(superFirst._body.message).toContain('Finance or Compliance');
        expect(prisma.requests.get(10).approvals).toEqual([]);
        const financeFirst = await approve(prisma, 3);
        expect(financeFirst._status).toBe(200);
        expect(prisma.requests.get(10).approvals).toEqual([expect.objectContaining({ userId: 3, role: 'FINANCE_ADMIN' })]);
    });

    test('with a stale rate even a small cedi payout is held to the strictest tier', async () => {
        const stale = { ...freshRow(12.5), lastExternalSync: new Date(Date.now() - 2 * 60 * 60 * 1000) };
        const prisma = db({ withdrawal: CEDI(100), settingsRow: stale });
        const r = await approve(prisma, 2);
        expect(r._status).toBe(403);
        expect(prisma.requests.get(10).approvals).toEqual([]);
    });

    test('a small cedi payout at a fresh rate is not held up', async () => {
        const prisma = db({ withdrawal: CEDI(100), settingsRow: freshRow(12.5) });
        const r = await approve(prisma, 2);
        expect(r._status).toBe(200);
    });
});
