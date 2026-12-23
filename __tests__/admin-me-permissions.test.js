// =============================================================================
// GET /api/admin/me/permissions answers the caller's effective admin role and
// permission list.
//
// The admin session answers carried no permission list and no route returned
// the caller's effective rights, so the admin portal could not tell which
// actions the server would allow. The new route resolves the role exactly as
// requireEffectivePermission does (AdminRoleAssignment + the live User row,
// never the token claim) and lists what that role holds; '*' is every
// permission.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-admin-me-permissions';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => { req.user = { id: Number(req.get('x-user')), role: 'ADMIN' }; next(); },
    adminOnly: (req, res, next) => next(),
}));

const express = require('express');
const request = require('supertest');

const ASSIGNED = { 1: 'READ_ONLY_ADMIN', 2: 'FINANCE_ADMIN', 4: 'SUPER_ADMIN' };
const USERS = {
    1: { role: 'ADMIN' }, 2: { role: 'ADMIN' }, 3: { role: 'ADMIN' }, 4: { role: 'ADMIN' },
    // Assigned FINANCE_ADMIN once, demoted to USER since: no admin rights.
    5: { role: 'USER' },
};
const prisma = {
    adminRoleAssignment: {
        findUnique: jest.fn(async ({ where }) => (ASSIGNED[where.userId] || where.userId === 5
            ? { userId: where.userId, role: ASSIGNED[where.userId] || 'FINANCE_ADMIN', assignedAt: new Date('2026-02-01') }
            : null)),
    },
    user: {
        findUnique: jest.fn(async ({ where }) => (USERS[where.id]
            ? { ...USERS[where.id], isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') }
            : null)),
    },
};

const app = express();
app.set('prisma', prisma);
app.use('/api/admin', require('../routes/adminRoutes'));

const ask = (id) => request(app).get('/api/admin/me/permissions').set('x-user', String(id));

describe('GET /api/admin/me/permissions', () => {
    test('a read-only admin is told its role and only its catalog rights', async () => {
        const res = await ask(1);
        expect(res.status).toBe(200);
        expect(res.body.role).toBe('READ_ONLY_ADMIN');
        expect(res.body.permissions).toEqual(expect.arrayContaining(['users.view', 'reports.view', 'money.settings.view']));
        expect(res.body.permissions).not.toContain('money.settings.write');
        expect(res.body.permissions).not.toContain('fees.manage');
    });

    test('a finance admin holds the money rights', async () => {
        const res = await ask(2);
        expect(res.body.role).toBe('FINANCE_ADMIN');
        expect(res.body.permissions).toEqual(expect.arrayContaining(['fees.manage', 'withdrawals.approve', 'money.settings.write']));
    });

    test('a legacy full admin and a super admin hold every permission', async () => {
        expect((await ask(3)).body).toEqual({ success: true, role: 'ADMIN', permissions: ['*'] });
        expect((await ask(4)).body).toEqual({ success: true, role: 'SUPER_ADMIN', permissions: ['*'] });
    });

    test('an account whose admin role does not verify is refused with no rights', async () => {
        const res = await ask(5);
        expect(res.status).toBe(403);
        expect(res.body.permissions).toEqual([]);
    });

    test('the list matches what requireEffectivePermission allows', async () => {
        const rbac = require('../controllers/adminRbacController');
        for (const role of ['READ_ONLY_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_ADMIN', 'COMPLIANCE_ADMIN']) {
            const listed = rbac.permissionsForAdminRole(role);
            for (const p of ['fees.manage', 'users.view', 'reports.view', 'withdrawals.approve', 'audit.delete', 'platform.settings']) {
                expect([role, p, listed.includes(p)]).toEqual([role, p, rbac.checkAdminPermission({ id: 1, role }, p)]);
            }
        }
    });
});
