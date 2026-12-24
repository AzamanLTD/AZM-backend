// __tests__/admin-impersonation-scope.test.js
// =============================================================================
// Acting AS a business through x-admin-business-id is scoped by the acting
// admin's EFFECTIVE role (database state), not by the ADMIN-role JWT claim.
//
//   • In one of Azaman's own testing businesses a holder of business.manage
//     (SUPER_ADMIN, legacy ADMIN) acts fully, as its owner would, and each
//     change leaves an audit row naming who made it.
//   • In every other business every admin only looks: reads, never a change.
//   • Specialised roles (finance, support, compliance, read-only): reads only;
//     every mutation (payroll, EWA, ledger, refunds, payouts) is refused 403.
//   • No resolvable role: refused.
//   • Role resolution failure: 503, never an allow.
// =============================================================================
'use strict';

const rbac = require('../controllers/adminRbacController');
const { requirePermission } = require('../middleware/requirePermission');

function run({ method = 'POST', role, testing = true }) {
    const spy = jest.spyOn(rbac, 'resolveEffectiveAdminRole');
    if (role instanceof Error) spy.mockRejectedValue(role); else spy.mockResolvedValue(role);
    const prisma = {
        businessProfile: { findFirst: jest.fn(async () => ({ id: 'biz-1', userId: 77, isTesting: testing })) },
        auditLog: { create: jest.fn(async () => ({})) },
    };
    const req = {
        method,
        path: '/payroll/disburse',
        originalUrl: '/api/business-os/payroll/disburse',
        ip: '10.0.0.1',
        user: { id: 5, username: 'the-admin', role: 'ADMIN' },
        adminBusinessScope: { businessProfileId: 'biz-1' },
        app: { get: () => prisma },
        params: {},
    };
    const res = {
        statusCode: null, body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
    };
    let passed = false;
    return requirePermission('payroll.manage')(req, res, () => { passed = true; })
        .then(() => ({ req, res, passed, audits: prisma.auditLog.create.mock.calls.map(([{ data }]) => data) }));
}

afterEach(() => jest.restoreAllMocks());

test.each(['SUPER_ADMIN', 'ADMIN'])('%s changes a testing business, and the audit says who did', async (role) => {
    const { req, passed, audits } = await run({ role });
    expect(passed).toBe(true);
    expect(req.resolvedPermissions).toEqual(['*']);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
        actorId: 5, actorName: 'the-admin', action: 'ADMIN_ACTED_IN_TESTING_BUSINESS',
        targetType: 'BUSINESS_PROFILE', targetId: 'biz-1', ipAddress: '10.0.0.1',
        metadata: { method: 'POST', path: '/api/business-os/payroll/disburse', effectiveRole: role },
    });
});

test.each(['SUPER_ADMIN', 'ADMIN'])('%s changes nothing in any other business', async (role) => {
    for (const testing of [false, null]) {
        const { res, passed, audits } = await run({ role, testing });
        expect(passed).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body.code).toBe('ADMIN_IMPERSONATION_FORBIDDEN');
        expect(res.body.message).toMatch(/Nothing was changed/);
        expect(audits).toHaveLength(0);
    }
});

test.each(['SUPER_ADMIN', 'ADMIN'])('%s still reads any business, and looking leaves no act', async (role) => {
    const { req, passed, audits } = await run({ role, testing: false, method: 'GET' });
    expect(passed).toBe(true);
    expect(req.resolvedPermissions).toEqual(['*']);
    expect(audits).toHaveLength(0);
});

test.each(['READ_ONLY_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_ADMIN', 'COMPLIANCE_ADMIN'].flatMap((role) => [[role, true], [role, false]]))(
    '%s cannot mutate a business it impersonates (testing: %s)', async (role, testing) => {
        const { res, passed } = await run({ role, testing });
        expect(passed).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body.code).toBe('ADMIN_IMPERSONATION_FORBIDDEN');
    },
);

test('a specialised role may still read', async () => {
    const { req, passed } = await run({ role: 'READ_ONLY_ADMIN', method: 'GET' });
    expect(passed).toBe(true);
    expect(req.resolvedPermissions).toEqual([]);
});

test('no resolvable admin role is refused, even for reads', async () => {
    const { res, passed } = await run({ role: null, method: 'GET' });
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(403);
});

test('a resolution failure is 503, never an allow', async () => {
    const { res, passed } = await run({ role: new Error('db down') });
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(503);
});
