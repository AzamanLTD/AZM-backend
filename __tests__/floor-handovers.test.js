'use strict';

jest.mock('../src/sockets/liveChannels', () => ({ emitUser: jest.fn(), EVENTS: { FLOOR_TAB_UPDATED: 'floor_tab_updated' } }));
const { emitUser } = require('../src/sockets/liveChannels');
jest.mock('../services/dineInFloorService', () => ({
    ASSIGN_RIGHT: 'restaurant.floor.assign',
    announceFloor: jest.fn(),
    usernames: async (_, ids) => new Map(ids.map(id => [id, 'Person ' + id])),
}));
const { announceFloor } = require('../services/dineInFloorService');
const { offer, decide, list } = require('../services/floorHandover');

function fixture() {
    const shifts = [1, 2, 3, 4].map(userId => ({
        id: 's' + userId, employeeId: 'e' + userId, userId, locationId: userId === 3 ? 'west' : 'east',
        employee: { userId, businessProfileId: 'eat', role: 'WAITER', status: 'ACTIVE',
            permissions: userId === 4 ? [] : ['restaurant.floor.serve'] },
    }));
    const tab = { id: 't', locationId: 'east', waiterUserId: 1, waiterAssignedAt: new Date(1000) };
    let pending;
    const db = {
        businessProfile: { findFirst: jest.fn(async ({ where }) =>
            where.id === 'eat' && where.userId === 7 ? { id: 'eat' } : null) },
        shift: { findMany: jest.fn(async () => shifts) },
        dineInTab: {
            findMany: jest.fn(async () => [tab]),
            findFirst: jest.fn(async () => tab),
            updateMany: jest.fn(async () => ({ count: 1 })),
        },
        floorHandover: {
            findMany: jest.fn(async ({ where }) => {
                if (!pending || (where.status && where.status !== pending.status)) return [];
                if (where.OR && !where.OR.some(part => Object.entries(part).every(([k, v]) => pending[k] === v))) return [];
                return [pending];
            }),
            findFirst: jest.fn(async ({ where }) => {
                if (!pending) return null;
                for (const [key, value] of Object.entries(where)) {
                    if (key === 'expiresAt' ? pending.expiresAt <= value.gt : pending[key] !== value) return null;
                }
                return pending;
            }),
            create: jest.fn(async ({ data }) => {
                pending = { ...data, id: 'h', status: 'PENDING' };
                return { id: 'h', status: 'PENDING' };
            }),
            updateMany: jest.fn(async ({ data }) => { Object.assign(pending, data); return { count: 1 }; }),
        },
        $transaction: jest.fn(fn => fn(db)),
    };
    return { db, tab, shifts, send: (toUserId = 2) => offer(db, 'eat', 1, { tabId: 't', toUserId }),
        act: (decision, who = 2) => decide(db, 'eat', who, { id: 'h', decision }),
        row: () => pending };
}
function addLead(f, role = 'MANAGER') {
    const permissions = ['restaurant.floor.serve', 'restaurant.floor.assign'];
    const assignment = { locationId: 'east', role: { permissions: [...permissions] } };
    const shift = { id: 's8', employeeId: 'e8', userId: 8, locationId: 'east',
        employee: { userId: 8, businessProfileId: 'eat', status: 'ACTIVE', role, permissions,
            roleAssignments: [assignment] } };
    f.shifts.push(shift);
    return { shift, assignment };
}
beforeEach(() => jest.clearAllMocks());
const stale = { code: 'HANDOVER_CHANGED', statusCode: 409 };

test('offers only active same-outlet waiters and keeps the original assignment pending', async () => {
    const { db, send } = fixture();
    expect((await list(db, 'eat', 1)).eligible).toEqual([{ tabId: 't', peers: [{ id: 2, username: 'Person 2' }] }]);
    expect(await send()).toEqual({ id: 'h', status: 'PENDING' });
    await send();
    expect(db.floorHandover.create).toHaveBeenCalledTimes(1);
    expect(emitUser).toHaveBeenCalledTimes(1);
    expect(emitUser).toHaveBeenCalledWith(2, 'floor_tab_updated', { businessProfileId: 'eat' });
    expect(db.dineInTab.updateMany).not.toHaveBeenCalled();
    expect((await list(db, 'eat', 2)).offers).toMatchObject([{ direction: 'IN', peer: { id: 1 } }]);
    expect((await list(db, 'eat', 1)).offers).toMatchObject([{ direction: 'OUT', peer: { id: 2 } }]);
});

test('acceptance matches the original tab version and moves no financial fields', async () => {
    const { db, send, act } = fixture();
    await send();
    expect(await act('ACCEPT')).toEqual({ id: 'h', status: 'ACCEPTED' });
    await expect(act('ACCEPT')).rejects.toMatchObject(stale);
    expect(db.dineInTab.updateMany).toHaveBeenCalledTimes(1);
    expect(db.dineInTab.updateMany).toHaveBeenCalledWith({
        where: { id: 't', businessProfileId: 'eat', status: { in: ['OPEN', 'FINALIZED'] },
            locationId: 'east', waiterUserId: 1, waiterAssignedAt: new Date(1000) },
        data: { waiterUserId: 2, waiterAssignedAt: expect.any(Date) },
    });
    expect(announceFloor).toHaveBeenCalledTimes(1);
});

test.each([1, 3, 4, '2', null])('refuses an ineligible recipient %p', async id => {
    const { send, db } = fixture();
    await expect(send(id)).rejects.toMatchObject(stale);
    expect(db.floorHandover.create).not.toHaveBeenCalled();
});
test.each([['CANCEL', 2], ['ACCEPT', 1], ['DECLINE', 1], ['ACCEPT', 3], ['OTHER', 2]])(
    'does not permit %s by %i', async (action, who) => {
        const { send, act, db } = fixture();
        await send();
        await expect(act(action, who)).rejects.toMatchObject(stale);
        expect(db.floorHandover.updateMany).not.toHaveBeenCalled();
    });
test.each([['CANCEL', 1, 'CANCELLED'], ['DECLINE', 2, 'DECLINED']])(
    '%s leaves work with the source', async (action, who, status) => {
        const { send, act, db } = fixture();
        await send();
        expect(await act(action, who)).toEqual({ id: 'h', status });
        expect(db.dineInTab.updateMany).not.toHaveBeenCalled();
    });
test.each([
    ['clock-out', f => f.shifts.splice(0, 1)],
    ['new shift', f => { f.shifts[1].id = 'other'; }],
    ['permission removed', f => { f.shifts[1].employee.permissions = []; }],
    ['different outlet', f => { f.tab.locationId = 'west'; }],
    ['manager reassigned and returned', f => { f.tab.waiterAssignedAt = new Date(2000); }],
    ['expired', f => { f.row().expiresAt = new Date(0); }],
    ['closed', f => f.db.dineInTab.findFirst.mockResolvedValue(null)],
])('%s invalidates acceptance', async (_, change) => {
    const f = fixture();
    await f.send();
    change(f);
    await expect(f.act('ACCEPT')).rejects.toMatchObject(stale);
    expect(f.db.dineInTab.updateMany).not.toHaveBeenCalled();
});
test('a lost assignment race aborts before broadcasting', async () => {
    const { db, act, send } = fixture();
    await send();
    db.dineInTab.updateMany.mockResolvedValue({ count: 0 });
    await expect(act('ACCEPT')).rejects.toMatchObject(stale);
    expect(announceFloor).not.toHaveBeenCalled();
});
test('missing schema remains unavailable', async () => {
    await expect(list({}, 'eat', 1)).rejects.toMatchObject({ statusCode: 503 });
});

test.each([['expiry', 'EXPIRED'], ['decline', 'DECLINED'], ['clock-out', 'SHIFT_UNAVAILABLE'],
    ['stored expiration', 'EXPIRED'], ['revocation', 'SHIFT_UNAVAILABLE']])(
    'manager sees %s only while the old assignment is current', async (cause, reason) => {
    const f = fixture();
    await f.send();
    addLead(f);
    if (cause === 'expiry') f.row().expiresAt = new Date(0);
    if (cause === 'decline') await f.act('DECLINE');
    if (cause === 'clock-out') f.shifts.splice(0, 1);
    if (cause === 'stored expiration') f.row().status = 'EXPIRED';
    if (cause === 'revocation') {
        f.shifts[1].employee.roleAssignments = [{ expiresAt: new Date(0), role: { permissions: ['restaurant.floor.serve'] } }];
        await expect(f.act('ACCEPT')).rejects.toMatchObject(stale);
    }
    const manager = () => list(f.db, 'eat', 8, { canAssign: true });
    expect((await list(f.db, 'eat', 8)).review).toEqual([]);
    const result = { offers: [], eligible: [], review: [{ tabId: 't', waiterUserId: 1, reason }] };
    expect(await manager()).toEqual(result);
    expect(f.db.dineInTab.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ businessProfileId: 'eat', locationId: { in: ['east'] } }),
    }));
    expect(await list(f.db, 'eat', 7, { canAssign: true })).toEqual(result);
    f.tab.waiterAssignedAt = new Date(3000);
    expect((await manager()).review).toEqual([]);
});
test.each([
    ['off duty', f => { f.shifts.pop(); }],
    ['wrong shift outlet', (f, s) => { s.locationId = 'west'; }],
    ['grant elsewhere', (f, s, a) => { a.locationId = 'west'; }],
    ['revoked assignment right', (f, s, a) => { a.revokes = ['restaurant.floor.assign']; }],
    ['expired grant', (f, s, a) => { a.expiresAt = new Date(0); }],
    ['lacks floor rights', (f, s, a) => { a.revokes = ['restaurant.floor.serve']; }],
    ['missing stored assignment right', (f, s) => { s.employee.permissions = ['restaurant.floor.serve']; }],
    ['no supervisory role', (f, s) => { s.employee.role = 'WAITER'; }],
    ['only a different shift can assign', (f, s, a) => {
        a.revokes = ['restaurant.floor.assign'];
        f.shifts.push({ ...s, id: 's9', employeeId: 'e9', locationId: 'west',
            employee: { ...s.employee, roleAssignments: [] } });
    }],
])('does not show a review to someone with general canAssign but %s', async (_, change) => {
    const f = fixture();
    await f.send();
    await f.act('DECLINE');
    const { shift, assignment } = addLead(f, 'SUPERVISOR');
    const read = () => list(f.db, 'eat', 8, { canAssign: true });
    expect((await read()).review).toEqual([{ tabId: 't', waiterUserId: 1, reason: 'DECLINED' }]);
    change(f, shift, assignment);
    expect(await read()).toEqual({ offers: [], eligible: [], review: [] });
    expect(f.db.dineInTab.updateMany).not.toHaveBeenCalled();
});
test('active and cancelled offers do not need manager intervention', async () => {
    const f = fixture();
    await f.send();
    addLead(f);
    const manager = () => list(f.db, 'eat', 8, { canAssign: true });
    expect((await manager()).review).toEqual([]);
    await f.act('CANCEL', 1);
    expect((await manager()).review).toEqual([]);
});

test('desk handovers identify the branch and table without the guest label', async () => {
    const f = fixture();
    Object.assign(f.tab, { table: { label: 'T7' }, location: { label: 'East' }, guestLabel: 'Hidden guest' });
    expect((await list(f.db, 'eat', 1)).eligible[0].label).toBe('East · T7');
    await f.send();
    const incoming = await list(f.db, 'eat', 2);
    expect(incoming.offers[0].label).toBe('East · T7');
    expect(JSON.stringify(incoming)).not.toContain('Hidden guest');
    await f.act('DECLINE');
    expect((await list(f.db, 'eat', 7, { canAssign: true })).review[0].label).toBe('East · T7');
});
