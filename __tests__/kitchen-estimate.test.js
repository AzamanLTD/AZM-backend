'use strict';

jest.mock('../src/config/logger', () => ({}));
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');

const sentAt = new Date('2026-12-22T12:00:00Z');
const updatedAt = new Date(+sentAt + 30000);
const edit = { locationId: 'north', expectedUpdatedAt: updatedAt.toISOString(), minutesFromNow: 10 };
function kitchen() {
    const kitchenOrder = {
        findFirst: jest.fn(async () => ({ sentAt })),
        updateMany: jest.fn(async () => ({ count: 1 })),
    };
    const db = {
        kitchenOrder, $transaction: fn => fn(db),
        $queryRaw: jest.fn(async ([sql]) => {
            if (sql.includes('FROM "KitchenOrder"')) return [{ id: 'k' }];
            if (sql.includes('FROM "BusinessProfile"')) return [{ userId: 7, isSuspended: false }];
            if (sql.includes('FROM "BusinessEmployee"')) return [{ id: 'chef' }];
            if (sql.includes('FROM "EmployeeRoleAssignment"')) return [{ id: 'assignment' }];
            throw new Error('Unexpected lock');
        }),
        businessEmployee: { findUnique: jest.fn() },
    };
    const service = new RestaurantOpsService(db);
    return {
        db, kitchenOrder,
        save: (body = edit, actor = { id: 7 }) =>
            service.reviseEstimate('k', 'eat', body, { actor, context: { businessProfileId: 'eat' } }),
    };
}
afterEach(() => jest.restoreAllMocks());

test('the ticket and the open tab must still match the reviewed workplace and outlet at write time', async () => {
    const { kitchenOrder, save } = kitchen();
    jest.spyOn(Date, 'now').mockReturnValue(+sentAt + 20 * 60000 + 1);
    const result = await save();
    expect(result).toMatchObject({ id: 'k', prepTimeMinutes: 31 });
    expect(kitchenOrder.updateMany).toHaveBeenCalledWith({
        where: {
            id: 'k', businessProfileId: 'eat', locationId: 'north', updatedAt, sentAt, needsInstructionReview: false,
            status: { in: ['NEW', 'PREPARING'] },
            dineInTab: { is: { businessProfileId: 'eat', locationId: 'north', status: 'OPEN' } },
        },
        data: { prepTimeMinutes: 31, updatedAt: new Date(Date.now()) },
    });
});

test.each([
    ['expired', { expiresAt: new Date(0) }],
    ['moved', { locationId: 'south' }],
    ['revoked', { revokes: ['restaurant.kitchen.manage'] }],
    ['another employer', { businessProfileId: 'other' }],
])('a grant that is %s cannot be replaced by an older stored right', async (_, change) => {
    const { db, kitchenOrder, save } = kitchen();
    const permissions = ['restaurant.kitchen.manage'];
    db.businessEmployee.findUnique.mockResolvedValue({
        id: 'chef', businessProfileId: 'eat', status: 'ACTIVE', permissions,
        roleAssignments: [{
            businessProfileId: 'eat', locationId: 'north',
            role: { businessProfileId: 'eat', permissions }, ...change,
        }],
    });
    await expect(save({ ...edit, actor: { id: 7 } }, { id: 9 }))
        .rejects.toMatchObject({ statusCode: 403, code: 'WORK_ACCESS_CHANGED' });
    expect(kitchenOrder.updateMany).not.toHaveBeenCalled();
});

test('only the server can supply the actor and an absent ticket is never written', async () => {
    const { db, kitchenOrder, save } = kitchen();
    await expect(save({ ...edit, actor: { id: 7 } }, null)).rejects.toMatchObject({ statusCode: 403 });
    db.$queryRaw.mockResolvedValueOnce([]);
    await expect(save()).rejects.toMatchObject({ statusCode: 409, code: 'TICKET_CHANGED' });
    expect(kitchenOrder.updateMany).not.toHaveBeenCalled();
});

test('an obsolete board cannot confirm a change even if another edit wins during the write', async () => {
    const { kitchenOrder, save } = kitchen();
    kitchenOrder.findFirst.mockResolvedValueOnce(null);
    await expect(save()).rejects.toMatchObject({ statusCode: 409 });
    expect(kitchenOrder.updateMany).not.toHaveBeenCalled();
    kitchenOrder.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(save()).rejects.toMatchObject({ statusCode: 409 });
});

test('invalid times and unscoped requests fail before reading any ticket', async () => {
    const { kitchenOrder, save } = kitchen();
    for (const change of [
        { locationId: undefined }, { locationId: {} }, { expectedUpdatedAt: null }, { expectedUpdatedAt: 'today' },
        ...[null, '10', 0, -1, 1.5, 181].map(minutesFromNow => ({ minutesFromNow })),
    ]) {
        await expect(save({ ...edit, ...change })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(kitchenOrder.findFirst).not.toHaveBeenCalled();
});
