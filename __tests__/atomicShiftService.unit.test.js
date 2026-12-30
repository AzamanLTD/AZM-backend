const { ShiftService } = require('../services/businessOS/shiftService');
const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');

const context = {
    userId: 101,
    businessProfileId: 'biz-1',
    isBusinessOwner: true,
    isAdmin: false,
};

// The shift a swap offers: tomorrow, still with the worker who asked.
const openSwap = {
    id: 'swap-1', businessProfileId: 'biz-1', status: 'PENDING', claimingEmployeeId: null,
    requestingEmployeeId: 'emp-1', requestingEmployee: { id: 'emp-1', status: 'ACTIVE' },
    requestingShift: { id: 'shift-1', employeeId: 'emp-1', ...{ status: 'SCHEDULED', startTime: new Date(Date.now() + 864e5), endTime: new Date(Date.now() + 864e5 + 288e5) } },
};

const withContext = (fn, overrides = {}) => runWithBusinessRequestContext({ ...context, ...overrides }, fn);

describe('ShiftService atomic state transitions', () => {
    // Six minutes: the phone now counts as the tablet does, late after five.
    test('clock-in accepts only SCHEDULED and increments lateness once', async () => {
        const tx = {
            shift: {
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                findUnique: jest.fn().mockResolvedValue({ id: 'shift-1', status: 'LATE' }),
            },
            businessEmployee: { update: jest.fn().mockResolvedValue({}) },
        };
        const prisma = {
            shift: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 'shift-1', businessProfileId: 'biz-1', status: 'SCHEDULED',
                    startTime: new Date(Date.now() - 6 * 60_000), employeeId: 'emp-1',
                    employee: { userId: 101 },
                }),
            },
            $transaction: jest.fn(async callback => callback(tx)),
        };
        const result = await withContext(() => new ShiftService(prisma).clockIn('shift-1'));

        expect(result.status).toBe('LATE');
        expect(tx.shift.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ status: 'SCHEDULED', businessProfileId: 'biz-1' }),
        }));
        expect(tx.businessEmployee.update).toHaveBeenCalledTimes(1);
    });

    test('clock-in race loss does not increment lateCount', async () => {
        const tx = {
            shift: {
                findFirst: jest.fn().mockResolvedValue({ id: 'shift-race' }),
                updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                findUnique: jest.fn(),
            },
            businessEmployee: { update: jest.fn() },
        };
        const prisma = {
            shift: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 'shift-race', businessProfileId: 'biz-1', status: 'SCHEDULED',
                    startTime: new Date(Date.now() - 60_000), employeeId: 'emp-1',
                    employee: { userId: 101 },
                }),
            },
            $transaction: jest.fn(async callback => callback(tx)),
        };

        await expect(withContext(() => new ShiftService(prisma).clockIn('shift-race')))
            .rejects.toThrow(/already resolved|clocked in/i);
        expect(tx.shift.findFirst).toHaveBeenCalledWith({
            where: { id: 'shift-race', businessProfileId: 'biz-1' }, select: { id: true },
        });
        expect(tx.businessEmployee.update).not.toHaveBeenCalled();
    });

    test('clock-out conditionally closes the shift before applying employee totals', async () => {
        const tx = {
            shift: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 'shift-2', businessProfileId: 'biz-1', status: 'CLOCKED_IN',
                    clockInTime: new Date(Date.now() - 3_600_000), breakMinutes: 0,
                    employee: { userId: 101, payrollType: 'HOURLY', hourlyRate: 20 },
                }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                findUnique: jest.fn().mockResolvedValue({ id: 'shift-2', status: 'CLOCKED_OUT' }),
            },
            businessEmployee: { update: jest.fn().mockResolvedValue({}) },
        };
        const prisma = { $transaction: jest.fn(async callback => callback(tx)) };

        const result = await withContext(() => new ShiftService(prisma).clockOut('shift-2'));

        expect(result.shift.status).toBe('CLOCKED_OUT');
        expect(tx.shift.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ status: { in: ['CLOCKED_IN', 'LATE'] } }),
        }));
        expect(tx.businessEmployee.update).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ totalShifts: { increment: 1 } }),
        }));
    });

    test('clock-out race loss prevents duplicate employee totals', async () => {
        const tx = {
            shift: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 'shift-race-out', businessProfileId: 'biz-1', status: 'CLOCKED_IN',
                    clockInTime: new Date(Date.now() - 3_600_000), breakMinutes: 0,
                    employee: { userId: 101, payrollType: 'HOURLY', hourlyRate: 20 },
                }),
                updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                findUnique: jest.fn(),
            },
            businessEmployee: { update: jest.fn() },
        };
        const prisma = { $transaction: jest.fn(async callback => callback(tx)) };

        await expect(withContext(() => new ShiftService(prisma).clockOut('shift-race-out')))
            .rejects.toThrow(/already clocked out/i);
        expect(tx.businessEmployee.update).not.toHaveBeenCalled();
    });

    test('losing the conditional transition prevents duplicate no-show accounting', async () => {
        const tx = {
            shift: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 'shift-3', businessProfileId: 'biz-1', status: 'SCHEDULED',
                    endTime: new Date(Date.now() - 60_000), employeeId: 'emp-1',
                }),
                updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                findUnique: jest.fn(),
            },
            businessEmployee: { update: jest.fn() },
        };
        const prisma = { $transaction: jest.fn(async callback => callback(tx)) };

        await expect(withContext(() => new ShiftService(prisma).markNoShow('shift-3')))
            .rejects.toThrow(/already resolved/i);
        expect(tx.businessEmployee.update).not.toHaveBeenCalled();
    });

    test('swap claim is a conditional write in the same transaction as its validation', async () => {
        // A swap waiting to be claimed is PENDING: ShiftSwapStatus
        // (prisma/schema.prisma) has no OPEN.
        const tx = {
            shiftSwap: {
                findFirst: jest.fn().mockResolvedValue(openSwap),
                count: jest.fn().mockResolvedValue(0),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                findUnique: jest.fn().mockResolvedValue({ id: 'swap-1', claimingEmployeeId: 'emp-2' }),
            },
            businessEmployee: {
                findFirst: jest.fn().mockResolvedValue({ id: 'emp-2', userId: 101, businessProfileId: 'biz-1' }),
            },
            shift: { findFirst: jest.fn().mockResolvedValue(null) },
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ locked: 1 }]),
        };
        const prisma = { $transaction: jest.fn(async callback => callback(tx)) };

        const result = await withContext(() => new ShiftService(prisma).claimShiftSwap({
            swapId: 'swap-1',
            claimingEmployeeId: 'emp-2',
        }));

        expect(result.claimingEmployeeId).toBe('emp-2');
        expect(tx.shiftSwap.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ id: 'swap-1', status: 'PENDING', businessProfileId: 'biz-1' }),
        }));
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    test('a swap claim that loses the conditional write is refused', async () => {
        const tx = {
            shiftSwap: {
                findFirst: jest.fn().mockResolvedValue(openSwap),
                count: jest.fn().mockResolvedValue(0),
                updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                findUnique: jest.fn(),
            },
            businessEmployee: {
                findFirst: jest.fn().mockResolvedValue({ id: 'emp-2', userId: 101, businessProfileId: 'biz-1' }),
            },
            shift: { findFirst: jest.fn().mockResolvedValue(null) },
            $queryRawUnsafe: jest.fn().mockResolvedValue([{ locked: 1 }]),
        };
        const prisma = { $transaction: jest.fn(async callback => callback(tx)) };
        await expect(withContext(() => new ShiftService(prisma).claimShiftSwap({ swapId: 'swap-1', claimingEmployeeId: 'emp-2' })))
            .rejects.toThrow(/no longer pending/i);
        expect(tx.shiftSwap.findUnique).not.toHaveBeenCalled();
    });

    test('generic shift updates reject lifecycle status mutation before touching the database', async () => {
        const prisma = {
            shift: {
                findFirst: jest.fn(),
                update: jest.fn(),
            },
        };

        await expect(withContext(() => new ShiftService(prisma).updateShift('shift-1', {
            status: 'CLOCKED_OUT',
        }))).rejects.toThrow('Shift status must be changed through the clock-in, clock-out, or no-show actions.');
        expect(prisma.shift.findFirst).not.toHaveBeenCalled();
        expect(prisma.shift.update).not.toHaveBeenCalled();
    });
});
