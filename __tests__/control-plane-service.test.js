const { hasPermission } = require('../services/controlPlaneService');

function adminDb(role, state = {}) {
  return {
    adminRoleAssignment: { findUnique: jest.fn().mockResolvedValue(role ? { role } : null) },
    user: { findUnique: jest.fn().mockResolvedValue({ role: 'ADMIN', ...state }) },
    $queryRawUnsafe: jest.fn(),
  };
}

describe('controlPlaneService authorization', () => {
  const actor = { id: 1, role: 'ADMIN' };
  test.each(['UNKNOWN_ADMIN', 'READ_ONLY_ADMIN', 'FINANCE_ADMIN', 'COMPLIANCE_ADMIN', 'DEVELOPER_ADMIN', 'SUPPORT_ADMIN'])(
    '%s cannot administer staff or change grants', async role => {
      const db = adminDb(role);
      for (const right of ['staff.manage', 'staff.permissions.manage', 'departments.manage']) {
        await expect(hasPermission(db, actor, right)).resolves.toBe(false);
      }
      expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
    });

  test('the current role governs dispute decisions on every request', async () => {
    const db = adminDb('READ_ONLY_ADMIN');
    db.adminRoleAssignment.findUnique.mockResolvedValueOnce({role: 'SUPPORT_ADMIN'});
    await expect(hasPermission(db, actor, 'staff.dispute.resolve')).resolves.toBe(true);
    await expect(hasPermission(db, actor, 'staff.dispute.resolve')).resolves.toBe(false);
    await expect(hasPermission(db, actor, 'staff.dispute.view')).resolves.toBe(true);
    await expect(hasPermission(db, actor, 'staff.dispute.assign')).resolves.toBe(false);
  });

  test.each([{role:'USER'}, {banStatus:'BANNED'}, {isDeleted:true}])(
    'a stale token cannot restore an unavailable administrator %j', async state => {
      await expect(hasPermission(adminDb('SUPER_ADMIN', state), actor, 'staff.manage')).resolves.toBe(false);
    });

  test('a current super administrator retains access only through the proper door', async () => {
    const db = adminDb('SUPER_ADMIN');
    await expect(hasPermission(db, actor, 'staff.manage')).resolves.toBe(true);
    await expect(hasPermission(db, {...actor, adminDoorClosed:true}, 'staff.manage')).resolves.toBe(false);
  });

  test('legacy ADMIN keeps full compatibility access', async () => {
    const prisma = adminDb(null);
    await expect(hasPermission(prisma, { id: 1, role: 'ADMIN' }, 'anything.manage')).resolves.toBe(true);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  test('missing staff profile is denied for non-admin users', async () => {
    const prisma = { $queryRawUnsafe: jest.fn().mockResolvedValueOnce([]) };
    await expect(hasPermission(prisma, { id: 2, role: 'USER' }, 'staff.view')).resolves.toBe(false);
  });

  test('inactive staff profile is denied', async () => {
    const prisma = { $queryRawUnsafe: jest.fn().mockResolvedValueOnce([{ id: 10, status: 'INACTIVE', authorityClass: 'EMPLOYEE' }]) };
    await expect(hasPermission(prisma, { id: 2, role: 'USER' }, 'staff.view')).resolves.toBe(false);
  });

  test('suspended staff profile is denied', async () => {
    const prisma = { $queryRawUnsafe: jest.fn().mockResolvedValueOnce([{ id: 10, status: 'SUSPENDED', authorityClass: 'EMPLOYEE' }]) };
    await expect(hasPermission(prisma, { id: 2, role: 'USER' }, 'staff.view')).resolves.toBe(false);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  test('global super admin is granted any permission', async () => {
    const prisma = { $queryRawUnsafe: jest.fn().mockResolvedValueOnce([{ id: 10, status: 'ACTIVE', authorityClass: 'ADMIN', isGlobalSuperAdmin: true, adminType: 'SUPER_ADMIN' }]) };
    await expect(hasPermission(prisma, { id: 2, role: 'USER' }, 'funds.move')).resolves.toBe(true);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  test('non-global SUPER_ADMIN staff profile is not granted implicit global access', async () => {
    const prisma = { $queryRawUnsafe: jest.fn()
      .mockResolvedValueOnce([{ id: 10, status: 'ACTIVE', authorityClass: 'ADMIN', isGlobalSuperAdmin: false, adminType: 'SUPER_ADMIN' }])
      .mockResolvedValueOnce([{ key: 'staff.view' }]) };
    await expect(hasPermission(prisma, { id: 2, role: 'USER' }, 'funds.move')).resolves.toBe(false);
  });

  test('active staff receives explicitly granted permission', async () => {
    const prisma = { $queryRawUnsafe: jest.fn()
      .mockResolvedValueOnce([{ id: 11, status: 'ACTIVE', authorityClass: 'EMPLOYEE', isGlobalSuperAdmin: false, adminType: null }])
      .mockResolvedValueOnce([{ key: 'disputes.investigate' }]) };
    await expect(hasPermission(prisma, { id: 3, role: 'USER' }, 'disputes.investigate')).resolves.toBe(true);
  });

  test('active staff is denied an ungranted permission', async () => {
    const prisma = { $queryRawUnsafe: jest.fn()
      .mockResolvedValueOnce([{ id: 12, status: 'ACTIVE', authorityClass: 'EMPLOYEE', isGlobalSuperAdmin: false, adminType: null }])
      .mockResolvedValueOnce([{ key: 'disputes.view' }]) };
    await expect(hasPermission(prisma, { id: 4, role: 'USER' }, 'withdrawals.approve')).resolves.toBe(false);
  });
});
