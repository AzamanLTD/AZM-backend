// =============================================================================
// Changing someone's role or rights is only for someone the caller may manage.
//
// Editing, suspending, terminating and resetting a PIN all check that the
// caller may manage the person (assertMayManage: never themselves, never
// someone holding a right the caller lacks). updateRole and
// updatePermissions checked only what was granted: a manager holding
// employees.permissions could reseed a superior's rights down to a role
// template, strip a superior's grants, or change their own role. Both now
// apply the same rule first; granting stays limited to what the caller
// holds, and narrowing your own rights stays allowed.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { EmployeeService, ROLE_PERMISSIONS } = require('../services/businessOS/employeeService');

// The manager holds everything the STAFF template grants, so a role change
// to STAFF is within what they may grant: only whose role it is decides.
const MANAGER_RIGHTS = [...new Set([...ROLE_PERMISSIONS.STAFF, 'employees.view', 'employees.update', 'employees.permissions', 'shifts.view'])];
const MANAGER = { id: 10, permissions: MANAGER_RIGHTS };
const OWNER = { id: 1, permissions: ['*'] };

function service(target) {
    const updates = [];
    const prisma = {
        businessEmployee: {
            findFirst: jest.fn(async () => ({ ...target })),
            update: jest.fn(async ({ data }) => { updates.push(data); return { ...target, ...data }; }),
        },
    };
    return { svc: new EmployeeService(prisma), updates };
}

const SUPERIOR = { id: 'emp-sup', userId: 20, permissions: [...MANAGER_RIGHTS, 'finance.view', 'payroll.process'] };
const SUBORDINATE = { id: 'emp-sub', userId: 30, permissions: ['shifts.view'] };
const SELF = { id: 'emp-me', userId: MANAGER.id, permissions: MANAGER_RIGHTS };

describe('a manager changing a superior', () => {
    test('cannot change their role', async () => {
        const { svc, updates } = service(SUPERIOR);
        await expect(svc.updateRole(SUPERIOR.id, 'biz', 'STAFF', { actor: MANAGER }))
            .rejects.toMatchObject({ code: 'ABOVE_YOUR_AUTHORITY', statusCode: 403 });
        expect(updates).toEqual([]);
    });

    test('cannot change their rights, not even keeping the ones above the manager', async () => {
        const { svc, updates } = service(SUPERIOR);
        await expect(svc.updatePermissions(SUPERIOR.id, 'biz', ['shifts.view'], { actor: MANAGER }))
            .rejects.toMatchObject({ code: 'ABOVE_YOUR_AUTHORITY' });
        await expect(svc.updatePermissions(SUPERIOR.id, 'biz', SUPERIOR.permissions, { actor: MANAGER }))
            .rejects.toMatchObject({ code: 'ABOVE_YOUR_AUTHORITY' });
        expect(updates).toEqual([]);
    });
});

describe('a manager changing themselves', () => {
    test('cannot change their own role', async () => {
        const { svc, updates } = service(SELF);
        await expect(svc.updateRole(SELF.id, 'biz', 'STAFF', { actor: MANAGER }))
            .rejects.toMatchObject({ code: 'SELF_ACTION_FORBIDDEN' });
        expect(updates).toEqual([]);
    });

    test('may still narrow their own rights, never add to them', async () => {
        const { svc, updates } = service(SELF);
        await svc.updatePermissions(SELF.id, 'biz', ['employees.view'], { actor: MANAGER });
        expect(updates).toEqual([{ permissions: ['employees.view'] }]);
        const again = service({ ...SELF, permissions: ['employees.view'] });
        await expect(again.svc.updatePermissions(SELF.id, 'biz', ['employees.view', 'shifts.view'], { actor: MANAGER }))
            .rejects.toThrow(/cannot add permissions to your own employee record/);
    });
});

describe('a manager changing someone below them', () => {
    test('may grant what they hold', async () => {
        const { svc, updates } = service(SUBORDINATE);
        await svc.updatePermissions(SUBORDINATE.id, 'biz', ['shifts.view', 'employees.view'], { actor: MANAGER });
        expect(updates).toEqual([{ permissions: ['shifts.view', 'employees.view'] }]);
    });

    test('may not grant what they do not hold', async () => {
        const { svc, updates } = service(SUBORDINATE);
        await expect(svc.updatePermissions(SUBORDINATE.id, 'biz', ['finance.view'], { actor: MANAGER }))
            .rejects.toThrow(/Delegation ceiling exceeded/);
        expect(updates).toEqual([]);
    });
});

describe('the owner', () => {
    test('may change anyone\'s role and rights', async () => {
        const role = service(SUPERIOR);
        await role.svc.updateRole(SUPERIOR.id, 'biz', 'WAITER', { actor: OWNER });
        expect(role.updates[0].role).toBe('WAITER');
        const rights = service(SUPERIOR);
        await rights.svc.updatePermissions(SUPERIOR.id, 'biz', ['shifts.view'], { actor: OWNER });
        expect(rights.updates).toEqual([{ permissions: ['shifts.view'] }]);
    });
});
