// =============================================================================
// Customer chats are private (customers.messages).
//
// Every ACTIVE employee could read every customer conversation of the
// business, whatever their job. Now the owner and a scoped admin read them;
// an employee needs "Read and answer customer messages". The database-backed
// suites (r35, r36, r38) cover the full routes; this pins the rule itself.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({ resolveBusinessContext: jest.fn(), resolvePermissions: jest.fn() }));

const { resolveBusinessContext, resolvePermissions } = require('../middleware/requirePermission');
const { BusinessDirectMessageService } = require('../services/businessOS/businessDirectMessageService');
const { EMPLOYEE_ROLE_TEMPLATES, ROLE_TEMPLATES, ALL_KEYS } = require('../config/permissionTemplates');

const prisma = { businessConversation: { findMany: jest.fn(async () => []) }, $queryRaw: jest.fn(async () => []) };
const svc = () => new BusinessDirectMessageService(prisma);
const employeeOf = (bp) => resolveBusinessContext.mockResolvedValue({ businessProfileId: bp, isBusinessOwner: false, isEmployee: true, isAdminImpersonation: false });

beforeEach(() => jest.clearAllMocks());

test('the key is in the catalog', () => {
    expect(ALL_KEYS).toContain('customers.messages');
});

test('an employee without the right is refused the inbox, and nothing is read', async () => {
    employeeOf('bp-1');
    resolvePermissions.mockResolvedValue(['restaurant.kitchen.view']);
    await expect(svc().businessInbox({ user: { id: 31 } })).rejects.toMatchObject({ status: 403, code: 'MESSAGES_PERMISSION_REQUIRED' });
    expect(prisma.businessConversation.findMany).not.toHaveBeenCalled();
});

test('an employee with the right reads the inbox', async () => {
    employeeOf('bp-1');
    resolvePermissions.mockResolvedValue(['customers.messages']);
    await expect(svc().businessInbox({ user: { id: 31 } })).resolves.toMatchObject({ businessProfileId: 'bp-1' });
});

test('the owner and a scoped admin need no right', async () => {
    resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: true, isAdminImpersonation: false });
    await expect(svc().businessInbox({ user: { id: 7 } })).resolves.toBeTruthy();
    resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: false, isAdminImpersonation: true });
    await expect(svc().businessInbox({ user: { id: 1 }, adminScope: { businessProfileId: 'bp-1' } })).resolves.toBeTruthy();
    expect(resolvePermissions).not.toHaveBeenCalled();
});

test('business-side authority on a thread follows the right', async () => {
    employeeOf('bp-1');
    resolvePermissions.mockResolvedValue([]);
    expect(await svc()._isStaffOf({ id: 31 }, 'bp-1')).toBe(false);
    resolvePermissions.mockResolvedValue(['customers.messages']);
    expect(await svc()._isStaffOf({ id: 31 }, 'bp-1')).toBe(true);
    expect(await svc()._isStaffOf({ id: 31 }, 'bp-2')).toBe(false);
});

test('roles that talk to customers get it by default; kitchen and housekeeping do not', () => {
    for (const role of ['MANAGER', 'SUPERVISOR', 'RECEPTIONIST', 'CONCIERGE']) {
        expect(EMPLOYEE_ROLE_TEMPLATES[role].permissions).toContain('customers.messages');
    }
    for (const role of ['CHEF', 'HOUSEKEEPER', 'DRIVER', 'STAFF', 'SECURITY', 'WAITER']) {
        expect(EMPLOYEE_ROLE_TEMPLATES[role].permissions).not.toContain('customers.messages');
    }
    expect(ROLE_TEMPLATES.MARKETER.permissions).toContain('customers.messages');
    expect(ROLE_TEMPLATES.FRONT_DESK.permissions).toContain('customers.messages');
});

test('a colleague answering a product question sees the customer, not the owner who opened the thread', async () => {
    employeeOf('bp-1');
    resolvePermissions.mockResolvedValue(['customers.messages']);
    prisma.businessConversation.findMany.mockResolvedValueOnce([{
        conversationId: 'c', channel: 'CUSTOMER_SUPPORT', participantAId: 7, participantBId: 42,
        participantA: { id: 7, username: 'Owner' }, participantB: { id: 42, username: 'Customer' },
        lastMessagePreview: 'About Tee: Size?',
    }]);
    const inbox = await svc().businessInbox({ user: { id: 31 } });
    expect(inbox.conversations[0].user).toMatchObject({ id: 42, name: 'Customer' });
    expect(prisma.businessConversation.findMany.mock.calls[0][0].where).toEqual({
        businessProfileId: 'bp-1', OR: [{ channel: 'CUSTOMER_SUPPORT' }, { channel: null }],
    });
});

test('older list, read and reply queries exclude support after a permission change', async () => {
    employeeOf('bp-1');
    const where = () => svc().participantFilter({ id: 31 }, 'bp-1');
    resolvePermissions.mockResolvedValue(['customers.messages']);
    expect(await where()).toEqual({ businessProfileId: 'bp-1', OR: [{ participantAId: 31 }, { participantBId: 31 }] });
    resolvePermissions.mockResolvedValue([]);
    expect((await where()).AND).toEqual([{ OR: [{ channel: null }, { channel: 'INTERNAL' }] }]);
});
