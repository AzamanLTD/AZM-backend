// =============================================================================
// Who a manager may act on.
//
// Suspending, terminating, editing someone and resetting their kiosk PIN
// checked only the actor's own right. A manager could suspend another
// manager, or reset a superior's PIN and clock in as them. Now, unless the
// actor is the owner: never yourself, and only someone whose every right the
// actor also holds.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { EmployeeService, assertMayManage } = require('../services/businessOS/employeeService');

const MANAGER = { id: 20, permissions: ['employees.view', 'employees.update', 'employees.terminate', 'shifts.view', 'orders.view'] };
const OWNER = { id: 1, permissions: ['*'] };

const rows = {
    peer: { id: 'e-peer', businessProfileId: 'bp-1', userId: 21, status: 'ACTIVE', permissions: ['employees.view', 'employees.update', 'employees.terminate', 'payroll.process'] },
    cashier: { id: 'e-cash', businessProfileId: 'bp-1', userId: 30, status: 'ACTIVE', permissions: ['orders.view', 'shifts.view'] },
    self: { id: 'e-self', businessProfileId: 'bp-1', userId: 20, status: 'ACTIVE', permissions: MANAGER.permissions },
    wildcard: { id: 'e-star', businessProfileId: 'bp-1', userId: 22, status: 'ACTIVE', permissions: ['*'] },
};

const fakePrisma = () => ({
    businessEmployee: {
        findFirst: jest.fn(async ({ where }) => Object.values(rows).find((r) => r.id === where.id && r.businessProfileId === where.businessProfileId) || null),
        update: jest.fn(async ({ where, data }) => ({ ...Object.values(rows).find((r) => r.id === where.id), ...data })),
    },
});

test('a manager cannot suspend a peer who holds a right they lack', async () => {
    const prisma = fakePrisma();
    const svc = new EmployeeService(prisma);
    await expect(svc.updateStatus('e-peer', 'bp-1', 'SUSPENDED', { actor: MANAGER }))
        .rejects.toMatchObject({ code: 'ABOVE_YOUR_AUTHORITY', statusCode: 403 });
    expect(prisma.businessEmployee.update).not.toHaveBeenCalled();
});

test('a manager can suspend and terminate someone within their rights', async () => {
    const prisma = fakePrisma();
    const svc = new EmployeeService(prisma);
    await expect(svc.updateStatus('e-cash', 'bp-1', 'SUSPENDED', { actor: MANAGER })).resolves.toMatchObject({ status: 'SUSPENDED' });
    await expect(svc.removeEmployee('e-cash', 'bp-1', undefined, { actor: MANAGER })).resolves.toMatchObject({ status: 'TERMINATED' });
});

test('nobody but the owner suspends or terminates themselves', async () => {
    const svc = new EmployeeService(fakePrisma());
    await expect(svc.updateStatus('e-self', 'bp-1', 'SUSPENDED', { actor: MANAGER })).rejects.toMatchObject({ code: 'SELF_ACTION_FORBIDDEN' });
    await expect(svc.removeEmployee('e-self', 'bp-1', undefined, { actor: MANAGER })).rejects.toMatchObject({ code: 'SELF_ACTION_FORBIDDEN' });
});

test('an employee holding every right (*) is beyond any manager', () => {
    expect(() => assertMayManage(rows.wildcard, MANAGER, 'x')).toThrow(/holds rights you don't/);
});

test('the owner acts on anyone', async () => {
    const svc = new EmployeeService(fakePrisma());
    await expect(svc.updateStatus('e-peer', 'bp-1', 'SUSPENDED', { actor: OWNER })).resolves.toMatchObject({ status: 'SUSPENDED' });
    expect(() => assertMayManage(rows.wildcard, OWNER, 'x')).not.toThrow();
});

test('editing a superior is refused; editing yourself (not pay) is allowed', async () => {
    const prisma = fakePrisma();
    const svc = new EmployeeService(prisma);
    await expect(svc.updateEmployee('e-peer', 'bp-1', { title: 'Junior' }, { actor: MANAGER }))
        .rejects.toMatchObject({ code: 'ABOVE_YOUR_AUTHORITY' });
    await expect(svc.updateEmployee('e-self', 'bp-1', { title: 'Shift lead' }, { actor: MANAGER }))
        .resolves.toMatchObject({ title: 'Shift lead' });
});

test('legacy snake_case rights on the target count as their dotted keys', () => {
    // manage_shifts expands to shifts.view, shifts.create, shifts.update.
    const legacyScheduler = { userId: 31, permissions: ['manage_shifts'] };
    expect(() => assertMayManage(legacyScheduler, { id: 20, permissions: ['shifts.view', 'shifts.create', 'shifts.update'] }, 'x')).not.toThrow();
    expect(() => assertMayManage(legacyScheduler, { id: 20, permissions: ['shifts.view'] }, 'x')).toThrow(/shifts.create, shifts.update/);
});
