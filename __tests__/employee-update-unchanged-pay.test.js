// =============================================================================
// Resending an employee's current pay is not a pay change.
//
// PATCH /api/business-os/employees/:id refused any body that carried a pay
// field (payrollType, salaryAmount, hourlyRate, ewaEligible) without the
// payroll right, even when the value was the one already stored. The edit
// form sends every field, so a manager changing a title was refused
// PAY_AUTHORITY_REQUIRED (and could not edit their own record:
// OWN_PAY_LOCKED). Pay fields equal to the stored value are now dropped; a
// real change still needs the payroll right, and one's own pay stays locked.
//
// Dropping is only for a caller who may read the pay (payroll.view or
// payroll.process, the owner, or the employee on their own record): for
// anyone else 200-on-match / 403-on-mismatch confirmed guesses of pay they
// are not shown, so any pay field from them is a pay change.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');
const { EmployeeService } = require('../services/businessOS/employeeService');

const STORED = { payrollType: 'HOURLY', salaryAmount: null, hourlyRate: new Prisma.Decimal('12.50000000'), ewaEligible: true };
const prismaFor = (employee) => ({
    businessEmployee: {
        findFirst: jest.fn(async () => ({ ...STORED, ...employee })),
        update: jest.fn(async ({ data }) => ({ ...employee, ...data })),
    },
});
const manager = { id: 31, permissions: ['employees.view', 'employees.update'] };
// A payroll viewer may read pay (and so resend it) but not change it.
const payrollViewer = { id: 32, permissions: ['employees.view', 'employees.update', 'payroll.view'] };

test.each([
    ['a payroll viewer', payrollViewer],
    ['the owner', { id: 1, permissions: ['*'] }],
])('a title change sent with the current pay goes through for %s', async (_who, actor) => {
    const prisma = prismaFor({ id: 'e-2', userId: 44 });
    await new EmployeeService(prisma).updateEmployee('e-2', 'b1',
        { title: 'Head waiter', payrollType: 'HOURLY', hourlyRate: '12.5', salaryAmount: null, ewaEligible: true }, { actor });
    expect(prisma.businessEmployee.update).toHaveBeenCalledTimes(1);
    expect(prisma.businessEmployee.update.mock.calls[0][0].data).toEqual({ title: 'Head waiter' });
});

// Someone not shown the pay could confirm a guess of it: a right guess was
// dropped as unchanged (200), a wrong one refused (403). For them any pay
// field is a pay change, whatever its value.
test('a caller who may not read pay cannot confirm a guess of it: right and wrong guesses are refused alike', async () => {
    for (const guess of ['12.5', '13']) {
        const prisma = prismaFor({ id: 'e-2', userId: 44 });
        await expect(new EmployeeService(prisma).updateEmployee('e-2', 'b1', { title: 'x', hourlyRate: guess }, { actor: manager }))
            .rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED' });
        expect(prisma.businessEmployee.update).not.toHaveBeenCalled();
    }
    for (const guess of ['HOURLY', 'SALARY']) {
        const prisma = prismaFor({ id: 'e-2', userId: 44 });
        await expect(new EmployeeService(prisma).updateEmployee('e-2', 'b1', { payrollType: guess }, { actor: manager }))
            .rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED' });
    }
});

test('a caller who may not read pay still edits without sending pay fields', async () => {
    const prisma = prismaFor({ id: 'e-2', userId: 44 });
    await new EmployeeService(prisma).updateEmployee('e-2', 'b1', { title: 'Head waiter' }, { actor: manager });
    expect(prisma.businessEmployee.update.mock.calls[0][0].data).toEqual({ title: 'Head waiter' });
});

test('one\'s own record can be edited when the pay sent is unchanged', async () => {
    const prisma = prismaFor({ id: 'e-self', userId: 31 });
    await new EmployeeService(prisma).updateEmployee('e-self', 'b1', { title: 'Shift lead', hourlyRate: '12.50' }, { actor: manager });
    expect(prisma.businessEmployee.update.mock.calls[0][0].data).toEqual({ title: 'Shift lead' });
});

test('a real pay change still needs the payroll right', async () => {
    const prisma = prismaFor({ id: 'e-2', userId: 44 });
    for (const actor of [manager, payrollViewer]) {
        await expect(new EmployeeService(prisma).updateEmployee('e-2', 'b1', { title: 'x', hourlyRate: '13' }, { actor }))
            .rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED' });
        await expect(new EmployeeService(prisma).updateEmployee('e-2', 'b1', { payrollType: 'SALARY' }, { actor }))
            .rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED' });
    }
    expect(prisma.businessEmployee.update).not.toHaveBeenCalled();
});
