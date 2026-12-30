'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn(), error: jest.fn() }));

const { recipients, notifyStaff, notifyCustomer } = require('../services/fuelRequestNotices');

const station = { businessProfileId: 'station-business', locationId: 'north' };
const right = 'fuel.board.manage';
const user = (id, extra) => ({ id, banStatus: 'ACTIVE', isDeleted: false, ...extra });
const worker = (id, permissions, roleAssignments = []) => ({
    businessProfileId: station.businessProfileId, user: user(id), role: 'STAFF', permissions, roleAssignments,
});
const assignment = (locationId, permissions, extra) => ({
    businessProfileId: station.businessProfileId, locationId, role: { permissions, archivedAt: null }, ...extra,
});
const database = row => ({ businessProfile: { findFirst: jest.fn().mockResolvedValue(row) } });

test('the station owner and active employees with effective rights at this outlet are included once', async () => {
    const db = database({
        user: user(1),
        employees: [
            worker(1, ['*']),
            worker(2, [right]),
            worker(3, [], [assignment('north', [], { grants: [right] })]),
            worker(4, [right], [assignment('south', [right]), assignment(null, ['orders.view'])]),
            worker(5, [right], [assignment('north', [right], { revokes: [right] })]),
            worker(6, [], [assignment(null, [right])]),
            worker(7, [], [assignment('north', ['*'])]),
            worker(8, ['orders.view']),
            worker(9, [], [assignment('north', [right], { expiresAt: new Date(0) })]),
            worker(10, [], [assignment('north', [right], { startsAt: new Date('2100-01-01') })]),
            worker(11, [], [assignment('north', [right], { businessProfileId: 'elsewhere' })]),
            worker(12, [], [assignment('north', [], { role: { permissions: [right], archivedAt: new Date() } })]),
            { ...worker(13, [right]), user: user(13, { isDeleted: true }) },
            { ...worker(14, [right]), user: user(14, { banStatus: 'BANNED' }) },
            { ...worker(15, [right]), businessProfileId: 'elsewhere' },
            worker(16, ['*'], [assignment('north', [right], { expiresAt: new Date(0) })]),
            worker(17, [right], [assignment('north', [], { role: { permissions: [right], businessProfileId: 'elsewhere' } })]),
        ],
    });
    expect(await recipients(db, station)).toEqual([1, 2, 3, 6, 7]);
    expect(db.businessProfile.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: {
            id: station.businessProfileId, category: 'FUEL', isSuspended: false,
            locations: { some: { id: station.locationId, isActive: true } },
        },
        select: expect.objectContaining({
            employees: expect.objectContaining({ where: { status: 'ACTIVE' } }),
        }),
    }));
});

test('missing scope cannot broaden the query and no other business can supply recipients', async () => {
    const db = database(null);
    for (const change of [{ locationId: undefined }, { locationId: ' ' }, { businessProfileId: null }, { businessProfileId: {} }]) {
        expect(await recipients(db, { ...station, ...change })).toEqual([]);
    }
    expect(db.businessProfile.findFirst).not.toHaveBeenCalled();
    expect(await recipients(db, station)).toEqual([]);
});

test('an inactive owner does not receive alerts or prevent an authorized employee from receiving them', async () => {
    const business = { user: user(1, { banStatus: 'BANNED' }), employees: [worker(2, [right])] };
    expect(await recipients(database(business), station)).toEqual([2]);
    expect(await recipients(database({ user: user(1, { isDeleted: true }), employees: [] }), station)).toEqual([]);
});

function fixture() {
    const sendNotification = jest.fn().mockResolvedValue({ id: 'saved' });
    const app = { get: key => key === 'notificationService' ? { sendNotification } : undefined };
    return { app, sendNotification };
}

test('staff and customer notices carry only generic text and the existing signed-in destinations', async () => {
    const { app, sendNotification } = fixture();
    expect(await notifyStaff(app, [1, 1, 2], 'b1')).toBe(2);
    expect(await notifyCustomer(app, 3)).toBe(true);
    expect(sendNotification.mock.calls.map(([notice]) => notice)).toEqual([
        ...[1, 2].map(userId => ({
            userId, category: 'STOREFRONT', title: 'New fuel request',
            body: 'Open the station queue to review the request.',
            actionPayload: { route: '/worker', action: 'OPEN_WORK', side: 'BUSINESS', opens: 'FUEL_REQUESTS', businessId: 'b1' },
        })),
        {
            userId: 3, category: 'STOREFRONT', title: 'Fuel request update',
            body: 'Open Fuel to check your request.',
            actionPayload: { route: '/business-market', action: 'OPEN_MARKETPLACE', category: 'FUEL' },
        },
    ]);
});

test('one failed notice cannot suppress another or cause a retry of committed work', async () => {
    const { app, sendNotification } = fixture();
    sendNotification.mockRejectedValueOnce(new Error('No connection'));
    expect(await notifyStaff(app, [1, 2, 2, '3', 0, null], 'b1')).toBe(1);
    expect(sendNotification.mock.calls.map(([notice]) => notice.userId)).toEqual([1, 2]);
    sendNotification.mockRejectedValueOnce(new Error('Offline'));
    expect(await notifyCustomer(app, 3)).toBe(false);
    expect(await notifyCustomer(app, undefined)).toBe(false);
    expect(await notifyStaff(null, [1])).toBe(0);
    expect(sendNotification).toHaveBeenCalledTimes(3);
});
