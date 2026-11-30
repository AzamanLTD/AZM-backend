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

test('a title change sent with the current pay goes through without the payroll right', async () => {
    const prisma = prismaFor({ id: 'e-2', userId: 44 });
    await new EmployeeService(prisma).updateEmployee('e-2', 'b1',
        { title: 'Head waiter', payrollType: 'HOURLY', hourlyRate: '12.5', salaryAmount: null, ewaEligible: true }, { actor: manager });
    expect(prisma.businessEmployee.update).toHaveBeenCalledTimes(1);
    expect(prisma.businessEmployee.update.mock.calls[0][0].data).toEqual({ title: 'Head waiter' });
});

test('one\'s own record can be edited when the pay sent is unchanged', async () => {
    const prisma = prismaFor({ id: 'e-self', userId: 31 });
    await new EmployeeService(prisma).updateEmployee('e-self', 'b1', { title: 'Shift lead', hourlyRate: '12.50' }, { actor: manager });
    expect(prisma.businessEmployee.update.mock.calls[0][0].data).toEqual({ title: 'Shift lead' });
});

test('a real pay change still needs the payroll right', async () => {
    const prisma = prismaFor({ id: 'e-2', userId: 44 });
    await expect(new EmployeeService(prisma).updateEmployee('e-2', 'b1', { title: 'x', hourlyRate: '13' }, { actor: manager }))
        .rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED' });
    await expect(new EmployeeService(prisma).updateEmployee('e-2', 'b1', { payrollType: 'SALARY' }, { actor: manager }))
        .rejects.toMatchObject({ code: 'PAY_AUTHORITY_REQUIRED' });
    expect(prisma.businessEmployee.update).not.toHaveBeenCalled();
});
