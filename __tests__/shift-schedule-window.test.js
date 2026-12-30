'use strict';

const { ShiftService } = require('../services/businessOS/shiftService');
const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');

const businessProfileId = 'hotel';
const employeeId = 'cleaner';
const owner = fn => runWithBusinessRequestContext({ userId: 3, businessProfileId, isBusinessOwner: true }, fn);
const sunday = new Date('2031-08-31T23:30:00Z');
const monday = new Date('2031-09-01T07:00:00Z');
const base = {
    id: 'cover', employeeId, businessProfileId, userId: 2, status: 'SCHEDULED',
    shiftDate: new Date('2031-08-31'), startTime: sunday, endTime: monday,
};

function fixture() {
    const db = {
        $transaction: fn => fn(db),
        $queryRawUnsafe: jest.fn(),
        businessEmployee: { findUnique: jest.fn().mockResolvedValue({ businessProfileId, userId: 2, status: 'ACTIVE' }) },
        timeOffRequest: { findFirst: jest.fn().mockResolvedValue(null) },
        shift: {
            findMany: jest.fn().mockResolvedValue([]),
            findFirst: jest.fn().mockResolvedValue(null),
            create: jest.fn(async ({ data }) => data),
            update: jest.fn(async ({ data }) => ({ ...base, ...data })),
        },
    };
    return { db, service: new ShiftService(db) };
}

test('the next team is selected by scheduled start even after midnight on the same day', async () => {
    const { db, service } = fixture();
    const now = new Date('2031-08-31T16:00:00Z');
    jest.useFakeTimers().setSystemTime(now);
    try {
        await service.getUpcomingTeam(businessProfileId);
        expect(db.shift.findMany.mock.calls[0][0].where).toEqual({
            businessProfileId, status: 'SCHEDULED', employee: { status: { not: 'TERMINATED' } },
            startTime: { gte: now },
        });
    } finally {
        jest.useRealTimers();
    }
});

test('all three calendars include the final evening and exclude overnight starts from the next day', async () => {
    const { db, service } = fixture();
    const dates = { startDate: '2031-08-25', endDate: '2031-08-31' };
    await service.getShifts(businessProfileId, { ...dates, locationId: 'east' });
    await service.getEmployeeSchedule(employeeId, dates);
    await service.getUserSchedule(2, { ...dates, businessProfileId });
    const startTime = { gte: new Date('2031-08-25'), lt: new Date('2031-09-01') };
    expect(db.shift.findMany.mock.calls.map(([q]) => q.where)).toEqual([
        { businessProfileId, locationId: 'east', startTime },
        { employeeId, startTime },
        { userId: 2, businessProfileId, startTime, NOT: { status: 'SCHEDULED', employee: { status: 'TERMINATED' } } },
    ]);
});

test('one-sided ranges and explicit timestamps retain their exact bounds', async () => {
    const { db, service } = fixture();
    await service.getEmployeeSchedule(employeeId, { startDate: sunday });
    await service.getUserSchedule(2, { endDate: '2031-09-01T00:00:00Z' });
    expect(db.shift.findMany.mock.calls.map(([q]) => q.where.startTime)).toEqual([
        { gte: sunday }, { lte: new Date('2031-09-01') },
    ]);
    await expect(service.getShifts(businessProfileId, { startDate: 'tomorrow' }))
        .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_TIME' });
    expect(db.shift.findMany).toHaveBeenCalledTimes(2);
});

test('a repeated overnight shift belongs to its start, including at month end', async () => {
    const { service } = fixture();
    const result = await service.createShiftRotation({
        businessProfileId, rotationPattern: [{ employeeId, date: '2031-08-31', startTime: sunday, endTime: monday }],
    });
    expect(result.shifts).toMatchObject([{ employeeId, shiftDate: sunday, startTime: sunday, endTime: monday }]);
});

test('moving the start across weeks moves the payroll date in the same guarded write', async () => {
    const { db, service } = fixture();
    db.shift.findFirst.mockResolvedValueOnce(base).mockResolvedValueOnce(base);
    const startTime = new Date('2031-09-01T00:15:00Z');
    const result = await owner(() => service.updateShift(base.id, {
        startTime: startTime.toISOString(), shiftDate: '2031-08-31',
    }, { detail: true }));
    expect(result.before.startTime).toEqual(sunday);
    expect(db.shift.update).toHaveBeenCalledWith({
        where: { id: base.id, businessProfileId, status: 'SCHEDULED' },
        data: { startTime, shiftDate: startTime },
    });
    expect(result.shift.endTime).toEqual(monday);
});

test('an end-only edit uses the start read under lock without rewriting the payroll day', async () => {
    const { db, service } = fixture();
    const current = { ...base, startTime: new Date('2031-09-01T00:10:00Z') };
    db.shift.findFirst.mockResolvedValueOnce(base).mockResolvedValueOnce(current);
    const endTime = new Date('2031-09-01T08:00:00Z');
    const result = await owner(() => service.updateShift(base.id, { endTime }, { detail: true }));
    expect(result.before.startTime).toEqual(current.startTime);
    expect(db.shift.findFirst.mock.calls[2][0].where.endTime.gt).toEqual(current.startTime);
    expect(db.shift.update.mock.calls[0][0].data).toEqual({ endTime });
});

test.each(['CLOCKED_IN', 'LATE', 'CLOCKED_OUT', 'NO_SHOW'])('a %s shift cannot be moved into another payroll period', async status => {
    const { db, service } = fixture();
    db.shift.findFirst.mockResolvedValueOnce(base).mockResolvedValueOnce({ ...base, status });
    await expect(owner(() => service.updateShift(base.id, { startTime: '2031-09-01T00:01:00Z' })))
        .rejects.toMatchObject({ statusCode: 409, code: 'SHIFT_NOT_SCHEDULED' });
    expect(db.shift.update).not.toHaveBeenCalled();
});

test('a clock-in that wins after review prevents a stale save', async () => {
    const { db, service } = fixture();
    db.shift.findFirst.mockResolvedValueOnce(base).mockResolvedValueOnce(base);
    db.shift.update.mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'P2025' }));
    await expect(owner(() => service.updateShift(base.id, { endTime: '2031-09-01T08:00:00Z' })))
        .rejects.toMatchObject({ statusCode: 409, code: 'SHIFT_CHANGED' });
});

test.each(['clockIn', 'markNoShow'])('a changed plan stops %s before attendance totals change', async action => {
    const { db, service } = fixture();
    const startTime = new Date(Date.now() - 7200000);
    const endTime = new Date(Date.now() - 3600000);
    db.shift.findFirst.mockResolvedValueOnce({ ...base, startTime, endTime, employee: { userId: 2, status: 'ACTIVE' } });
    if (action === 'clockIn') db.shift.findFirst.mockResolvedValueOnce({ id: base.id });
    db.shift.updateMany = jest.fn().mockResolvedValue({ count: 0 });
    db.businessEmployee.update = jest.fn();
    await expect(owner(() => service[action](base.id)))
        .rejects.toMatchObject({ statusCode: 409, code: 'SHIFT_CHANGED' });
    expect(db.shift.updateMany.mock.calls[0][0].where).toEqual({
        id: base.id, businessProfileId, employeeId, startTime, endTime, status: 'SCHEDULED',
    });
    expect(db.businessEmployee.update).not.toHaveBeenCalled();
});

test('a deletion between the initial read and the clock-in write reports a missing shift', async () => {
    const { db, service } = fixture();
    db.shift.findFirst.mockResolvedValueOnce({ ...base, employee: { userId: 2, status: 'ACTIVE' } });
    db.shift.updateMany = jest.fn().mockResolvedValue({ count: 0 });
    db.businessEmployee.update = jest.fn();
    await expect(owner(() => service.clockIn(base.id))).rejects.toMatchObject({
        statusCode: 404, code: 'SHIFT_NOT_FOUND', message: 'Shift not found.',
    });
    expect(db.shift.findFirst).toHaveBeenLastCalledWith({
        where: { id: base.id, businessProfileId }, select: { id: true },
    });
    expect(db.businessEmployee.update).not.toHaveBeenCalled();
});
