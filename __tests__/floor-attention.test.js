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
