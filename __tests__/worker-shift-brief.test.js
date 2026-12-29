jest.mock('../middleware/requirePermission', () => ({ resolvePermissions: jest.fn() }));
const { resolvePermissions } = require('../middleware/requirePermission');
const { shiftBrief } = require('../services/businessOS/shiftBrief');

const input = { businessProfileId: 'east', userId: 7, shiftId: 'shift-a' };
const now = new Date('2026-12-31T23:55:00Z');
function fixture(category = 'FUEL', rights = []) {
    resolvePermissions.mockReset().mockResolvedValue(rights);
    const employee = { id: 'job', businessProfileId: 'east', userId: 7, businessProfile: { category } };
    const count = value => ({ count: jest.fn().mockResolvedValue(value) });
    return {
        businessEmployee: { findFirst: jest.fn().mockResolvedValue(employee) },
        shift: { ...count(1), findFirst: jest.fn().mockResolvedValue({ id: input.shiftId }) },
        shiftSwap: count(0),
        kitchenOrder: count(2), stockCount: count(2), dineInTab: count(2), driverAssignment: count(2), hotelHousekeepingTask: count(2),
    };
}

test.each([
    ['FOOD_BEVERAGE', 'restaurant.floor.serve', 'dineInTab', { waiterUserId: 7 }, 'Open tabs'],
    ['FOOD_BEVERAGE', 'restaurant.kitchen.view', 'kitchenOrder', { employeeId: 'job' }, 'Kitchen tickets'],
    ['RETAIL', 'retail.view', 'stockCount', { createdById: 7 }, 'Stock counts'],
    ['HOSPITALITY', 'hotel.housekeeping.manage', 'hotelHousekeepingTask', { employeeId: 'job' }, 'Room tasks'],
    ['LOGISTICS', 'transit.trips.view', 'driverAssignment', { employeeId: 'job', userId: 7 }, 'Active trips'],
])('%s counts only the active worker’s duties and respects revocation', async (category, right, table, scope, label) => {
    const db = fixture(category, [right]);
    const result = await shiftBrief(db, input, now);
    expect(db[table].count).toHaveBeenCalledWith({ where: expect.objectContaining({ businessProfileId: 'east', ...scope }) });
    if (table === 'driverAssignment') {
        expect(db[table].count.mock.calls[0][0].where.trip.is).toEqual({
            businessProfileId: 'east', status: { notIn: ['CANCELLED', 'ARRIVED', 'COMPLETED'] },
        });
    }
    expect(result.items).toEqual([{ text: label + ': 2' }]);
    expect(result.metrics[2]).toEqual({ label, value: 2 });
    resolvePermissions.mockResolvedValue([]);
    expect((await shiftBrief(db, input, now)).checked).toEqual(['Pending cover requests']);
    expect(db[table].count).toHaveBeenCalledTimes(1);
});

test('Fuel reports schedule and cover only, with no inferred pump close', async () => {
    const db = fixture('FUEL', ['*']);
    db.shiftSwap.count.mockResolvedValue(1);
    const result = await shiftBrief(db, input, now);
    expect(result.items).toEqual([{ text: 'Pending cover requests: 1' }]);
    expect(result.checked).toEqual(['Pending cover requests']);
    const identity = { businessProfileId: 'east', userId: 7, employeeId: 'job' };
    expect(db.shift.findFirst.mock.calls[0][0].where).toMatchObject({
        ...identity, id: 'shift-a', clockOutTime: null, status: { in: ['CLOCKED_IN', 'LATE'] },
    });
    expect(db.shift.count.mock.calls[0][0].where).toEqual({
        ...identity, status: 'SCHEDULED', startTime: { gt: now, lt: new Date('2027-01-01T00:00:00Z') },
    });
    expect(db.shiftSwap.count.mock.calls[0][0].where).toMatchObject({
        businessProfileId: 'east', requestingEmployeeId: 'job', requestingUserId: 7, status: 'PENDING',
    });
});

test.each([[{ businessProfileId: null }, 400], [{ shiftId: ['id'] }, 400], [{ userId: null }, 401]])(
    'invalid identity %j never falls back to a default job', async (patch, statusCode) => {
        const db = fixture();
        await expect(shiftBrief(db, { ...input, ...patch })).rejects.toMatchObject({ statusCode });
        expect(db.businessEmployee.findFirst).not.toHaveBeenCalled();
    },
);

test('an inactive employee or closed shift gets no summary', async () => {
    const db = fixture();
    db.businessEmployee.findFirst.mockResolvedValueOnce(null);
    await expect(shiftBrief(db, input)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.businessEmployee.findFirst.mock.calls[0][0].where).toEqual({
        businessProfileId: 'east', userId: 7, status: 'ACTIVE',
    });
    db.shift.findFirst.mockResolvedValueOnce(null);
    await expect(shiftBrief(db, input)).rejects.toMatchObject({ statusCode: 404 });
    expect(resolvePermissions).not.toHaveBeenCalled();
    expect(db.shift.count).not.toHaveBeenCalled();
});

test('a failed count cannot produce an all-clear', async () => {
    const db = fixture();
    db.shiftSwap.count.mockRejectedValue(new Error('offline'));
    await expect(shiftBrief(db, input)).rejects.toThrow('offline');
});

test.each([
    [['restaurant.dinein.manage']],
    [['restaurant.kitchen.view', 'restaurant.floor.serve']],
    [['*']],
])('Eat checks both personal queues for %j and does not count abandoned purchases', async rights => {
    const db = fixture('FOOD_BEVERAGE', rights);
    db.dineInTab.count.mockResolvedValue(0);
    const result = await shiftBrief(db, input, now);
    expect(result.checked).toEqual(['Pending cover requests', 'Open tabs', 'Kitchen tickets']);
    expect(result.metrics.slice(2)).toEqual([{ label: 'Open tabs', value: 0 }, { label: 'Kitchen tickets', value: 2 }]);
    expect(result.items).toEqual([{ text: 'Kitchen tickets: 2' }]);
    expect(db.kitchenOrder.count).toHaveBeenCalledWith({ where: {
        employeeId: 'job', businessProfileId: 'east',
        status: { in: ['NEW', 'PREPARING', 'READY'] },
        NOT: { businessOrder: { is: { status: { in: ['CANCELLED', 'REFUNDED'] } } } },
    } });
});

test('the kitchen read permission and floor assignment permission are independent', async () => {
    const db = fixture('FOOD_BEVERAGE', ['restaurant.floor.serve']);
    await shiftBrief(db, input, now);
    expect(db.kitchenOrder.count).not.toHaveBeenCalled();
    resolvePermissions.mockResolvedValue(['restaurant.kitchen.view']);
    db.kitchenOrder.count.mockRejectedValue(new Error('kitchen unavailable'));
    await expect(shiftBrief(db, input, now)).rejects.toThrow('kitchen unavailable');
    expect(db.dineInTab.count).toHaveBeenCalledTimes(1);
});
