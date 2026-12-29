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
    const service = new RestaurantOpsService({ kitchenOrder });
    return { kitchenOrder, save: (body = edit) => service.reviseEstimate('k', 'eat', body) };
}
afterEach(() => jest.restoreAllMocks());

test('the ticket and the open tab must still match the reviewed workplace and outlet at write time', async () => {
    const { kitchenOrder, save } = kitchen();
    jest.spyOn(Date, 'now').mockReturnValue(+sentAt + 20 * 60000 + 1);
    const result = await save();
    expect(result).toMatchObject({ id: 'k', prepTimeMinutes: 31 });
    expect(kitchenOrder.updateMany).toHaveBeenCalledWith({
        where: {
            id: 'k', businessProfileId: 'eat', locationId: 'north', updatedAt, sentAt,
            status: { in: ['NEW', 'PREPARING'] },
            dineInTab: { is: { businessProfileId: 'eat', locationId: 'north', status: 'OPEN' } },
        },
        data: { prepTimeMinutes: 31, updatedAt: new Date(Date.now()) },
    });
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
