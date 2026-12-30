'use strict';
const { attention } = require('../services/floorAttention');

const start = new Date('2026-12-22T12:00:00Z');
const shift = userId => ({ userId, locationId: 'north', employee: {
    userId, businessProfileId: 'eat', role: 'WAITER', status: 'ACTIVE', permissions: ['restaurant.floor.serve'],
} });
const tab = id => ({ id, status: 'OPEN', businessProfileId: 'eat', openedAt: start, openedVia: 'TABLE_QR',
    table: { label: 'Table ' + id }, locationId: 'north', kitchenOrders: [], waiterUserId: null });
function fixture(tabs, shifts = [1, 2, 3].map(shift), bills = []) {
    return {
        shift: { findMany: jest.fn(async () => shifts) },
        dineInTab: { findMany: jest.fn(async () => tabs) },
        kitchenOrderItem: { findMany: jest.fn(async () => []) },
        businessNotification: { findMany: jest.fn(async () => bills) },
    };
}
const read = (db, id, minutes = 0) => attention(db, 'eat', id, new Date(+start + minutes * 60000));
test('two arrivals go to two different people, skipping a busy colleague', async () => {
    const db = fixture([{ ...tab('a'), waiterUserId: 1 }, tab('b'), tab('c')]);
    expect((await read(db, 1)).alerts).toEqual([]);
    expect((await read(db, 2)).alerts.map(a => a.tabId)).toEqual(['b']);
    expect((await read(db, 3)).alerts.map(a => a.tabId)).toEqual(['c']);
    expect(db.shift.findMany.mock.calls[0][0].where).toMatchObject({ businessProfileId: 'eat',
        status: { in: ['CLOCKED_IN', 'LATE'] }, clockOutTime: null, clockInTime: { not: null } });
});
test('rotate unanswered tables every two minutes without claiming or disclosing the customer', async () => {
    const db = fixture([{ ...tab('a'), guestLabel: 'Private' }]);
    for (const [minute, recipient] of [[0, 1], [1, 1], [2, 2], [4, 3], [6, 1]]) {
        for (const id of [1, 2, 3]) expect((await read(db, id, minute)).alerts).toEqual(id === recipient
            ? [{ tabId: 'a', tableName: 'Table a', kind: 'ARRIVAL', mine: false }] : []);
    }
});
test.each(['READY', 'PENDING', 'BILL'])('only the assigned waiter sees %s', async kind => {
    const db = fixture([{ ...tab('a'), waiterUserId: 3, kitchenOrders: [{ status: kind }] }], undefined,
        kind === 'BILL' ? [{ metadata: { tabId: 'a' }, createdAt: start }] : []);
    expect((await read(db, 1)).alerts).toEqual([]);
    expect((await read(db, 3)).alerts).toMatchObject([{ mine: true, kind: kind === 'PENDING' ? 'ORDER' : kind }]);
});
test('off duty, unrelated workplace, suspended and revoked staff never load the floor', async () => {
    for (const change of [{ businessProfileId: 'other' }, { status: 'SUSPENDED' }, { permissions: [] }, { userId: 2 }]) {
        const s = shift(1);
        Object.assign(s.employee, change);
        const db = fixture([tab('a')], [s]);
        expect(await read(db, 1)).toEqual({ onDuty: false, alerts: [] });
        expect(db.dineInTab.findMany).not.toHaveBeenCalled();
    }
});
test('no invented arrivals for another branch or a tab entered by staff', async () => {
    const db = fixture([{ ...tab('a'), locationId: 'south' }, { ...tab('b'), openedVia: 'STAFF' }]);
    expect((await read(db, 1)).alerts).toEqual([]);
});
test('only the assigned waiter on this shift sees kitchen estimates alongside urgent alerts', async () => {
    const ticket = { id: 'k', ticketNumber: 4, status: 'NEW', locationId: 'north', sentAt: start, prepTimeMinutes: 14 };
    const kitchenOrders = [
        ticket, { ...ticket, id: 'unknown', prepTimeMinutes: null }, { ...ticket, id: 'held', status: 'HELD' },
        { ...ticket, id: 'other', locationId: 'south' }, { ...ticket, id: 'pass', status: 'READY' },
    ];
    const db = fixture([{ ...tab('a'), kitchenOrders, waiterUserId: 1 }]);
    expect(await read(db, 1)).toEqual({
        onDuty: true, alerts: [{ tabId: 'a', tableName: 'Table a', mine: true, kind: 'READY', ticketId: 'pass' }],
        estimates: [{ tabId: 'a', tableName: 'Table a', ticketId: 'k', ticketNumber: 4, readyBy: new Date(+start + 840000) }],
    });
    expect((await read(db, 2)).estimates).toBeUndefined();
    expect(db.kitchenOrderItem.findMany).toHaveBeenCalledTimes(1);
    for (const change of [{ waiterUserId: null }, { waiterUserId: 1, locationId: 'south' }]) {
        const other = fixture([{ ...tab('b'), kitchenOrders: [{ ...ticket, locationId: change.locationId || 'north' }], ...change }]);
        expect((await read(other, 1)).estimates).toBeUndefined();
        expect(other.kitchenOrderItem.findMany).not.toHaveBeenCalled();
    }
});

test('one scoped dish read separates estimates at the same table and leaves out private ticket fields', async () => {
    const ticket = { status: 'PREPARING', locationId: 'north', sentAt: start, prepTimeMinutes: 12 };
    const kitchenOrders = [{ ...ticket, id: 'k1' }, { ...ticket, id: 'k2' }];
    const db = fixture([{ ...tab('a'), kitchenOrders, waiterUserId: 1 },
        { ...tab('b'), kitchenOrders: [{ ...ticket, id: 'elsewhere' }], waiterUserId: 2 }]);
    db.kitchenOrderItem.findMany.mockResolvedValue([
        { kitchenOrderId: 'k1', name: ' Jollof ', quantity: 2, modifiers: ['Private'] },
        { kitchenOrderId: 'k2', name: 'Suya', quantity: 1 },
        { kitchenOrderId: 'k1', name: 'Kelewele', quantity: 1 },
        { kitchenOrderId: 'k2', name: '  ', quantity: 2 },
        { kitchenOrderId: 'k2', name: 'Invalid', quantity: 0 },
    ]);
    const result = await read(db, 1);
    expect(db.kitchenOrderItem.findMany).toHaveBeenCalledTimes(1);
    expect(db.kitchenOrderItem.findMany.mock.calls[0][0].where).toMatchObject({
        kitchenOrderId: { in: ['k1', 'k2'] },
        kitchenOrder: { is: { businessProfileId: 'eat', dineInTab: { is: { waiterUserId: 1, status: 'OPEN' } } } },
    });
    expect(result.estimates.map(e => e.dishes)).toEqual([
        [{ name: 'Jollof', quantity: 2 }, { name: 'Kelewele', quantity: 1 }],
        [{ name: 'Suya', quantity: 1 }],
    ]);
});
