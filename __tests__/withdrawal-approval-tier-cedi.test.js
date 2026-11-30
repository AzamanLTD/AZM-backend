// =============================================================================
// A native cedi payout is sized for approval by its real value.
//
// A native-GHS withdrawal (settlementCurrency GHS_NATIVE) is stored with
// amount 0 and its value in amountGhs. The approval tiers ($10,000+ needs two
// admins, $50,000+ three with Finance/Compliance) were sized from `amount`,
// so every cedi payout, however large, needed one approval. Now the tier is
// sized from amountGhs at the platform transaction rate
// (GlobalSettings.liveRetailRate, cedis per USDC), both when an approval
// request is created and when the withdrawal is approved; with no usable
// rate the payout is sized as the top tier.
// r272-withdrawal-rbac-tier-enforcement.pg.test.js covers the USDC tiers on
// PostgreSQL.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));

const rbac = require('../controllers/adminRbacController');
const ctrl = require('../controllers/adminController');

const settings = (rate) => ({ globalSettings: { findUnique: jest.fn(async () => (rate == null ? null : { liveRetailRate: rate })) } });
const CEDI = (amountGhs) => ({ id: 5, userId: 40, amount: 0, amountGhs, settlementCurrency: 'GHS_NATIVE', status: 'PENDING' });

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
            expect(rbac.getApprovalRequirement('WITHDRAWAL', value).requiredApprovals).toBe(3);
        }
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
