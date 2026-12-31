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

describe('stock counts after shift handover', () => {
    function retail() {
        const db = fixture('RETAIL', ['retail.view']);
        db.stockCount.findMany = jest.fn().mockResolvedValue([
            { id: 'created', createdById: 7 },
            { id: 'sent', createdById: 7 },
            { id: 'received', createdById: 8 },
            { id: 'passed-on', createdById: 8 },
            { id: 'unrelated', createdById: 9 },
        ]);
        db.dutyHandover = { findMany: jest.fn().mockResolvedValue([
            { jobId: 'sent', toUserId: 8 },
            { jobId: 'received', toUserId: 7 },
            { jobId: 'passed-on', toUserId: 9 },
        ]) };
        return db;
    }

    test('the original worker keeps untransferred counts and gains only the latest accepted assignments', async () => {
        const db = retail();
        const result = await shiftBrief(db, input, now);
        expect(db.stockCount.findMany).toHaveBeenCalledWith({
            where: { businessProfileId: 'east', status: { in: ['OPEN', 'COUNTED'] } },
            select: { id: true, createdById: true },
        });
        expect(db.dutyHandover.findMany).toHaveBeenCalledWith({
            where: {
                businessProfileId: 'east', kind: 'STOCK', status: 'ACCEPTED',
                jobId: { in: ['created', 'sent', 'received', 'passed-on', 'unrelated'] },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            distinct: ['jobId'],
            select: { jobId: true, toUserId: true },
        });
        expect(db.stockCount.count).not.toHaveBeenCalled();
        expect(result.metrics[2]).toEqual({ label: 'Stock counts', value: 2 });
        expect(result.items).toEqual([{ text: 'Stock counts: 2' }]);
    });

    test.each([
        ['sent', 7, 8, 0],
        ['received', 8, 7, 1],
        ['passed-on', 8, 9, 0],
        ['created', 7, null, 1],
    ])('%s changes the personal queue without changing the creator', async (id, createdById, toUserId, value) => {
        const db = retail();
        db.stockCount.findMany.mockResolvedValue([{ id, createdById }]);
        db.dutyHandover.findMany.mockResolvedValue(toUserId ? [{ jobId: id, toUserId }] : []);
        const result = await shiftBrief(db, input, now);
        expect(result.metrics[2]).toEqual({ label: 'Stock counts', value });
        expect(result.items).toEqual(value ? [{ text: 'Stock counts: 1' }] : []);
    });

    test('only an uninstalled handover table falls back to the creator', async () => {
        const db = retail();
        db.stockCount.findMany.mockResolvedValue([{ id: 'only', createdById: 7 }]);
        db.dutyHandover.findMany.mockRejectedValueOnce({ code: 'P2021' });
        expect((await shiftBrief(db, input, now)).metrics[2].value).toBe(1);
        db.dutyHandover.findMany.mockRejectedValueOnce(new Error('handover unavailable'));
        await expect(shiftBrief(db, input, now)).rejects.toThrow('handover unavailable');
        db.stockCount.findMany.mockRejectedValueOnce({ code: 'P2021' });
        await expect(shiftBrief(db, input, now)).rejects.toMatchObject({ code: 'P2021' });
    });

    test('revoked access or an empty queue never reads transfer history', async () => {
        const db = retail();
        db.stockCount.findMany.mockResolvedValue([]);
        expect((await shiftBrief(db, input, now)).metrics[2].value).toBe(0);
        resolvePermissions.mockResolvedValue([]);
        expect((await shiftBrief(db, input, now)).checked).toEqual(['Pending cover requests']);
        expect(db.stockCount.findMany).toHaveBeenCalledTimes(1);
        expect(db.dutyHandover.findMany).not.toHaveBeenCalled();
    });
});

describe('Fuel station activity stays separate from assigned duties', () => {
    const clockInTime = new Date('2026-12-30T22:00:00Z');
    function atStation(assignment = 'east-station') {
        const db = fixture('FUEL', ['fuel.board.manage']);
        db.shift.findFirst.mockResolvedValue({ id: input.shiftId, locationId: 'east-station', clockInTime });
        db.businessEmployee.findUnique = jest.fn().mockResolvedValue({
            id: 'job', businessProfileId: 'east', status: 'ACTIVE', permissions: ['fuel.board.manage'],
            roleAssignments: [{ locationId: assignment, role: { permissions: ['fuel.board.manage'] } }],
        });
        db.businessLocation = { findFirst: jest.fn().mockResolvedValue({ id: 'east-station' }) };
        db.fuelRequest = { count: jest.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(2) };
        return db;
    }

    test('uses the open overnight shift and only this attendant’s responses', async () => {
        const db = atStation();
        const result = await shiftBrief(db, input, now);
        expect(result.metrics.slice(2)).toEqual([
            { label: 'Waiting at station', value: 4 }, { label: 'You acknowledged', value: 2 },
        ]);
        expect(result.items).toEqual([]);
        expect(result.checked).toEqual(['Pending cover requests']);
        expect(db.businessLocation.findFirst.mock.calls[0][0].where).toMatchObject({
            id: 'east-station', businessProfileId: 'east', isActive: true,
        });
        const where = { locationId: 'east-station', cancelledAt: null, userId: { not: 7 } };
        expect(db.fuelRequest.count.mock.calls).toEqual([
            [{ where: { ...where, acknowledgedAt: null, expiresAt: { gt: now } } }],
            [{ where: { ...where, acknowledgedBy: 7, acknowledgedAt: { gte: clockInTime, lte: now } } }],
        ]);
    });

    test.each(['moved', 'inactive', 'no outlet', 'missing clock', 'future clock'])(
        'omits station figures instead of inferring zero for %s', async reason => {
            const db = atStation(reason === 'moved' ? 'different' : 'east-station');
            if (reason === 'inactive') db.businessLocation.findFirst.mockResolvedValue(null);
            if (reason === 'no outlet') db.shift.findFirst.mockResolvedValue({ clockInTime });
            if (reason === 'missing clock') db.shift.findFirst.mockResolvedValue({ locationId: 'east-station' });
            if (reason === 'future clock') db.shift.findFirst.mockResolvedValue({
                locationId: 'east-station', clockInTime: new Date(now.getTime() + 1000),
            });
            const result = await shiftBrief(db, input, now);
            expect(result.metrics).toHaveLength(2);
            expect(db.fuelRequest.count).not.toHaveBeenCalled();
        },
    );
});

describe('outlet-scoped shift evidence', () => {
    function branch(category, rights, locationId = 'north') {
        const db = fixture(category, ['*']);
        db.shift.findFirst.mockResolvedValue({ id: input.shiftId, locationId });
        const job = { id: 'job', businessProfileId: 'east', userId: 7, businessProfile: { category },
            roleAssignments: [{ locationId: 'north', role: { permissions: rights } }] };
        db.businessEmployee.findFirst.mockResolvedValue(job);
        return { db, job };
    }

    test('schedule actions carry intent independently of translated labels and both Eat queues use the active outlet', async () => {
        const { db } = branch('FOOD_BEVERAGE', ['restaurant.dinein.manage']);
        const result = await shiftBrief(db, input, now);
        expect(result.metrics.map(m => m.source)).toEqual(['LATER_TODAY', 'COVER_REQUESTS', undefined, undefined]);
        expect(db.dineInTab.count.mock.calls[0][0].where).toMatchObject({ locationId: 'north', waiterUserId: 7 });
        expect(db.kitchenOrder.count.mock.calls[0][0].where).toMatchObject({ locationId: 'north', employeeId: 'job' });
    });

    test('housekeeping follows the room in the active business and outlet', async () => {
        const { db } = branch('HOSPITALITY', ['hotel.housekeeping.manage']);
        await shiftBrief(db, input, now);
        expect(db.hotelHousekeepingTask.count.mock.calls[0][0].where).toMatchObject({
            employeeId: 'job', room: { is: { businessProfileId: 'east', locationId: 'north' } },
        });
    });

    test.each(['expired', 'other', 'unassigned', 'revoked'])('legacy wildcard cannot revive %s outlet access', async reason => {
        const { db, job } = branch('HOSPITALITY', ['hotel.housekeeping.manage']);
        const grant = job.roleAssignments[0];
        job.permissions = ['*'];
        if (reason === 'expired') grant.expiresAt = now;
        if (reason === 'other') grant.locationId = 'south';
        if (reason === 'unassigned') db.shift.findFirst.mockResolvedValue({ id: input.shiftId, locationId: null });
        if (reason === 'revoked') grant.revokes = ['hotel.housekeeping.manage'];
        const data = await shiftBrief(db, input, now);
        expect(data.metrics).toHaveLength(2);
        expect(db.hotelHousekeepingTask.count).not.toHaveBeenCalled();
        expect(resolvePermissions).not.toHaveBeenCalled();
    });

    test('only complete counts at this outlet participate in the responsibility lookup', async () => {
        const { db } = branch('RETAIL', ['retail.view']);
        const count = (id, ...ids) => ({ id, createdById: 7, items: ids.map(productId => ({ productId })) });
        db.stockCount.findMany = jest.fn().mockResolvedValue([
            count('other', 'b'), count('mixed', 'a', 'b'), count('empty'), count('here', 'a'), count('sent', 'a'),
        ]);
        db.businessProduct = { findMany: jest.fn().mockResolvedValue([{ id: 'a' }]) };
        db.dutyHandover = { findMany: jest.fn().mockResolvedValue([{ jobId: 'sent', toUserId: 12 }]) };
        const result = await shiftBrief(db, input, now);
        expect(db.businessProduct.findMany.mock.calls[0][0].where).toMatchObject({ businessProfileId: 'east', locationId: 'north' });
        expect(db.dutyHandover.findMany.mock.calls[0][0].where.jobId.in).toEqual(['here', 'sent']);
        expect(result.items).toEqual([{ text: 'Stock counts: 1' }]);
    });
});
