// =============================================================================
// Hiring someone with pay needs the payroll right, as changing pay does.
//
// updateEmployee refuses pay fields (pay type, salary, hourly rate, EWA)
// without payroll.process, but addEmployee took salary, hourly rate and pay
// type from anyone holding employees.create: a manager without the payroll
// right could hire someone at any rate (and have them draw early wages on
// it). Creation now applies the same rule; an employee added without pay
// (no amount, the default SALARY type) needs no payroll right.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { EmployeeService, ROLE_PERMISSIONS } = require('../services/businessOS/employeeService');

const HIRING_MANAGER = { id: 9, permissions: [...new Set([...ROLE_PERMISSIONS.STAFF, 'employees.create'])] };
const PAYROLL_MANAGER = { id: 9, permissions: [...HIRING_MANAGER.permissions, 'payroll.process'] };
const OWNER = { id: 1, permissions: ['*'] };

function service() {
    const created = [];
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ id: 77, username: 'yaw' })) },
        businessProfile: { findUnique: jest.fn(async () => ({ id: 'biz', userId: 1 })) },
        businessEmployee: {
            // The actor holding the hiring right works at this business; nobody else does yet.
            findUnique: jest.fn(async ({ where }) => (where.businessProfileId_userId && where.businessProfileId_userId.userId === 9 ? { status: 'ACTIVE' } : null)),
            findFirst: jest.fn(async () => null),
            create: jest.fn(async ({ data }) => { created.push(data); return { id: 'emp-new', ...data }; }),
        },
    };
    return { svc: new EmployeeService(prisma), created };
}
const hire = (svc, fields, actor) => svc.addEmployee({ businessProfileId: 'biz', userId: 77, role: 'STAFF', ...fields }, { actor });

describe('addEmployee', () => {
    test.each([
        ['a salary', { salaryAmount: '5000' }],
        ['an hourly rate', { hourlyRate: '25.50' }],
        ['an hourly pay type', { payrollType: 'HOURLY' }],
    ])('with %s, needs the payroll right: refused, nobody hired', async (_what, pay) => {
        const { svc, created } = service();
        await expect(hire(svc, pay, HIRING_MANAGER)).rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED', statusCode: 403 });
        expect(created).toEqual([]);
    });

    test('without pay, the hiring right is enough', async () => {
        const { svc, created } = service();
        await hire(svc, { payrollType: 'SALARY', salaryAmount: '', hourlyRate: null }, HIRING_MANAGER);
        expect(created).toHaveLength(1);
        expect(created[0].salaryAmount).toBeNull();
        expect(created[0].hourlyRate).toBeNull();
    });

    test('with the payroll right, pay is set', async () => {
        const { svc, created } = service();
        await hire(svc, { payrollType: 'HOURLY', hourlyRate: '25.50' }, PAYROLL_MANAGER);
        expect(created[0].payrollType).toBe('HOURLY');
        expect(String(created[0].hourlyRate)).toBe('25.5');
    });

    test('the owner sets pay', async () => {
        const { svc, created } = service();
        await hire(svc, { salaryAmount: '5000' }, OWNER);
        expect(String(created[0].salaryAmount)).toBe('5000');
    });
});
