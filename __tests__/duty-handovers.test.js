'use strict';

jest.mock('../src/sockets/liveChannels', () => ({
    emitUser: jest.fn(), EVENTS: { DUTY_HANDOVER_CHANGED: 'duty_handover_changed' },
}));
const { emitUser } = require('../src/sockets/liveChannels');
beforeEach(() => jest.clearAllMocks());
const duties = require('../services/businessOS/dutyHandovers');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

function fixture(kind) {
    const room = kind === 'ROOM';
    const input = { kind, businessProfileId: 'b', userId: 1 };
    const shifts = [1,2,3].map(userId => ({
        userId, id: 's' + userId, employeeId: 'e' + userId, locationId: userId === 3 ? 'west' : 'east',
        employee: { userId, businessProfileId: 'b', role: room ? 'HOUSEKEEPER' : 'STAFF', status: 'ACTIVE',
            permissions: [room ? 'hotel.housekeeping.manage' : 'retail.manage'] },
    }));
    const task = { id: 'j', updatedAt: new Date(100), userId: 1, employeeId: 'e1',
        taskType: 'DAILY_REFRESH', room: { roomNumber: '5', locationId: 'east', businessProfileId: 'b' },
        createdById: 1, countNumber: '5', items: [{ productId: 'p' }] };
    const products = [{ id: 'p', locationId: 'east' }];
    const model = { findMany: jest.fn(async () => [task]), updateMany: jest.fn(async () => ({ count: 1 })) };
    let row;
    const db = {
        $transaction: jest.fn(fn => fn(schemaCheckedPrisma(db))),
        shift: { findMany: jest.fn(async () => shifts) },
        user: { findMany: async () => shifts.map(s => ({ id: s.userId, displayName: 'Person ' + s.userId })) },
        businessProfile: { findFirst: async () => ({ userId: 7 }) },
        stockCount: model, hotelHousekeepingTask: model,
        businessProduct: { findMany: async () => products },
        dutyHandover: {
            findMany: jest.fn(async ({ where }) => row && (!where.status || where.status === row.status) ? [row] : []),
            findFirst: jest.fn(async ({ where }) => {
                if (!row) return null;
                for (const [key, value] of Object.entries(where)) {
                    if (key === 'expiresAt' ? row.expiresAt <= value.gt : row[key] !== value) return null;
                }
                return row;
            }),
            create: jest.fn(async ({ data }) => {
                row = { ...data, id: 'offer', status: 'PENDING' };
                return { id: 'offer', status: 'PENDING' };
            }),
            updateMany: jest.fn(async ({ data }) => { Object.assign(row, data); return { count: 1 }; }),
        },
    };
    return { db, task, shifts, model, products, row: () => row,
        list: userId => duties.list(db, { ...input, userId }),
        send: (toUserId = 2) => duties.offer(db, { ...input, jobId: 'j', toUserId }),
        decide: (decision = 'ACCEPT', userId = 2, extra = {}) => duties.decide(db, {
            ...input, id: 'offer', decision, userId, ...extra,
        }),
    };
}
const stale = { code: 'DUTY_CHANGED' };
describe.each(['ROOM','STOCK'])('%s responsibilities', kind => {
    test('an offer changes no duty and lists only the intended colleague', async () => {
        const f = fixture(kind);
        expect((await f.list(1)).eligible[0].peers).toEqual([{ id: 2, username: 'Person 2' }]);
        await expect(f.send(3)).rejects.toMatchObject(stale);
        await f.send();
        await f.send();
        expect(f.db.dutyHandover.create).toHaveBeenCalledTimes(1);
        expect(emitUser).toHaveBeenCalledTimes(1);
        expect(emitUser).toHaveBeenCalledWith(2, 'duty_handover_changed', { businessProfileId: 'b', kind });
        expect((await f.list(1)).offers[0].direction).toBe('OUT');
        expect((await f.list(2)).offers[0].direction).toBe('IN');
        expect((await f.list(3)).offers).toEqual([]);
        expect(f.model.updateMany).not.toHaveBeenCalled();
    });
    test('acceptance preserves the job and creator and only changes responsibility once', async () => {
        const f = fixture(kind);
        await f.send();
        expect(await f.decide()).toEqual({ id: 'offer', status: 'ACCEPTED' });
        await expect(f.decide()).rejects.toMatchObject(stale);
        expect(f.model.updateMany).toHaveBeenCalledTimes(1);
        expect(emitUser).toHaveBeenCalledTimes(3);
        expect(emitUser).toHaveBeenNthCalledWith(2, 2, 'duty_handover_changed', { businessProfileId: 'b', kind });
        expect(emitUser).toHaveBeenLastCalledWith(1, 'duty_handover_changed', { businessProfileId: 'b', kind });
        const update = f.model.updateMany.mock.calls[0][0];
        expect(update.where).toMatchObject({ businessProfileId: 'b', id: 'j', updatedAt: f.task.updatedAt });
        expect(update.data).toEqual(kind === 'ROOM' ? { userId: 2, employeeId: 'e2' } : { updatedAt: expect.any(Date) });
        if (kind === 'STOCK') {
            expect((await f.list(1)).eligible).toEqual([]);
            expect((await f.list(2)).eligible[0].jobId).toBe('j');
        }
    });
    test.each([
        ['new clock record', f => { f.shifts[1].id = 'other'; }],
        ['role revoked', f => { f.shifts[1].employee.permissions = []; }],
        ['edited work', f => { f.task.updatedAt = new Date(200); }],
        ['expired', f => { f.row().expiresAt = new Date(0); }],
        ['closed', f => f.model.findMany.mockResolvedValue([])],
        ['source left', f => f.shifts.shift()],
    ])('%s cannot change a job', async (_, change) => {
        const f = fixture(kind);
        await f.send();
        change(f);
        await expect(f.decide()).rejects.toMatchObject(stale);
        expect(f.model.updateMany).not.toHaveBeenCalled();
    });
    test('rejects a lost update before commit', async () => {
        const f = fixture(kind);
        await f.send();
        f.model.updateMany.mockResolvedValue({ count: 0 });
        await expect(f.decide()).rejects.toMatchObject(stale);
        expect(emitUser).toHaveBeenCalledTimes(1);
        expect(f.db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
    });
    test('only the intended recipient can decide and the owner can review a decline', async () => {
        const f = fixture(kind);
        await f.send();
        await expect(f.decide('ACCEPT', 1)).rejects.toMatchObject(stale);
        await expect(f.decide('CANCEL', 2)).rejects.toMatchObject(stale);
        await expect(f.decide('ACCEPT', 2, { businessProfileId: 'other' })).rejects.toMatchObject(stale);
        expect((await f.decide('DECLINE')).status).toBe('DECLINED');
        expect((await f.list(7)).review).toHaveLength(1);
        expect((await f.list(3)).review).toEqual([]);
        expect(f.model.updateMany).not.toHaveBeenCalled();
    });
    test.each(['MANAGER', 'SUPERVISOR'])('%s can review only the current branch duty without taking it over', async role => {
        const f = fixture(kind);
        await f.send();
        const reviewer = f.shifts[2];
        reviewer.locationId = 'east';
        reviewer.employee.role = role;
        reviewer.employee.roleAssignments = [{ locationId: 'east', role: { permissions: reviewer.employee.permissions } }];
        const empty = { offers: [], eligible: [], review: [] };
        expect(await f.list(3)).toEqual(empty);
        await expect(f.decide('ACCEPT', 3)).rejects.toMatchObject(stale);
        await f.decide('DECLINE');
        f.row().expiresAt = new Date(0);
        const label = kind === 'ROOM' ? 'Room 5 · daily refresh' : 'Count 5';
        const expected = { ...empty, review: [{ jobId: 'j', label, reason: 'DECLINED' }] };
        expect(await f.list(3)).toEqual(expected);
        expect(await f.list(7)).toEqual(expected);
        expect((await f.list(2)).review).toEqual([]);
        expect(f.db.shift.findMany.mock.calls.at(-1)[0].where).toMatchObject({
            businessProfileId: 'b', clockInTime: { lte: expect.any(Date) }, clockOutTime: null,
            status: { in: ['CLOCKED_IN', 'LATE'] }, employee: { businessProfileId: 'b', status: 'ACTIVE' },
        });
        expect(f.model.updateMany).not.toHaveBeenCalled();
    });
    test.each([
        ['elapsed offer', 'EXPIRED', f => { f.row().expiresAt = new Date(0); }],
        ['recorded timeout', 'EXPIRED', f => { f.row().status = 'EXPIRED'; }],
        ['recipient lost access', 'SHIFT_UNAVAILABLE', f => { f.shifts[1].employee.permissions = []; }],
        ['replacement shift', 'SHIFT_UNAVAILABLE', f => { f.shifts[0].id = 'another'; }],
        ['sender left', 'SHIFT_UNAVAILABLE', f => f.shifts.shift()],
    ])('%s gives the owner and local lead one read-only reason', async (_, reason, change) => {
        const f = fixture(kind);
        await f.send();
        f.shifts[2].employee.role = 'MANAGER';
        f.shifts[2].locationId = 'east';
        change(f);
        for (const id of [3, 7]) {
            expect((await f.list(id)).review).toEqual([{ jobId: 'j', label: expect.any(String), reason }]);
        }
        await expect(f.decide()).rejects.toMatchObject(stale);
        expect(f.model.updateMany).not.toHaveBeenCalled();
    });
    test.each([
        ['different outlet', s => { s.locationId = 'west'; }],
        ['unnamed outlet', s => { s.locationId = null; }],
        ['missing role', s => { s.employee.role = 'STAFF'; }],
        ['missing grant', s => { s.employee.permissions = []; }],
        ['grant elsewhere', (s, a) => { a.locationId = 'west'; }],
        ['expired grant', (s, a) => { a.expiresAt = new Date(0); }],
        ['withdrawn grant', (s, a) => { a.revokes = s.employee.permissions; }],
        ['foreign role', (s, a) => { a.role.businessProfileId = 'other'; }],
        ['archived role', (s, a) => { a.role.archivedAt = new Date(0); }],
        ['off shift', (s, a, f) => { f.shifts.pop(); }],
        ['role on a different shift', (s, a, f) => {
            f.shifts.push({ ...s, id: 'separate', locationId: 'west', employee: { ...s.employee } });
            s.employee.role = 'STAFF';
        }],
    ])('does not reveal a declined job to staff with %s', async (_, change) => {
        const f = fixture(kind);
        await f.send();
        await f.decide('DECLINE');
        const s = f.shifts[2];
        s.locationId = 'east';
        s.employee.role = 'SUPERVISOR';
        const assignment = { locationId: 'east', role: { permissions: s.employee.permissions } };
        s.employee.roleAssignments = [assignment];
        change(s, assignment, f);
        expect(await f.list(3)).toEqual({ offers: [], eligible: [], review: [] });
        expect((await f.list(7)).review).toHaveLength(1);
    });
    test.each([
        ['edited', f => { f.task.updatedAt = new Date(200); }],
        ['reassigned', f => { f.task.userId = 2; f.task.createdById = 2; }],
        ['moved', f => { f.task.room.locationId = 'west'; f.products[0].locationId = 'west'; }],
        ['closed', f => f.model.findMany.mockResolvedValue([])],
        ['accepted', f => { f.row().status = 'ACCEPTED'; }],
        ['cancelled', f => { f.row().status = 'CANCELLED'; }],
        ['superseded', f => { f.row().status = 'SUPERSEDED'; }],
    ])('does not escalate %s work to anyone', async (_, change) => {
        const f = fixture(kind);
        await f.send();
        await f.decide('DECLINE');
        f.shifts[2].employee.role = 'MANAGER';
        f.shifts[2].locationId = 'east';
        change(f);
        for (const id of [3, 7]) expect((await f.list(id)).review).toEqual([]);
    });
    test('cancelling does not transfer a duty', async () => {
        const f = fixture(kind);
        await f.send();
        expect((await f.decide('CANCEL', 1)).status).toBe('CANCELLED');
        await expect(f.decide()).rejects.toMatchObject(stale);
        expect(f.model.updateMany).not.toHaveBeenCalled();
    });
});
test('a missing or mixed product location never becomes a business-wide grant', async () => {
    const f = fixture('STOCK');
    f.task.items.push({ productId: 'q' });
    await expect(f.send()).rejects.toMatchObject(stale);
    f.products.push({ id: 'q', locationId: 'west' });
    await expect(f.send()).rejects.toMatchObject(stale);
});
test('room assignment requires a housekeeping role and matching employee', async () => {
    const f = fixture('ROOM');
    f.shifts[1].employee.role = 'STAFF';
    await expect(f.send()).rejects.toMatchObject(stale);
    f.shifts[1].employee.role = 'SUPERVISOR';
    f.task.employeeId = 'other';
    await expect(f.send()).rejects.toMatchObject(stale);
});
test('a server awaiting schema rollout hides handovers', async () => {
    await expect(duties.list({}, { userId: 1, kind: 'ROOM', businessProfileId: 'b' }))
        .rejects.toMatchObject({ statusCode: 503 });
});

test('fifty newer completed counts cannot displace an open assignment', async () => {
    const recent = Array.from({ length: 50 }, (_, i) => ({ id: 'c' + i, status: 'RECONCILED', items: [] }));
    const findMany = jest.fn().mockResolvedValueOnce([...recent])
        .mockResolvedValueOnce([{ id: 'older', status: 'OPEN', items: [] }]);
    const db = schemaCheckedPrisma({ stockCount: { findMany } });
    const counts = await require('../services/businessOS/stockCountService').listStockCounts(db, 'b');
    expect(counts.at(-1).id).toBe('older');
    expect(findMany.mock.calls[1][0].where).toEqual({
        businessProfileId: 'b', status: { in: ['OPEN', 'COUNTED'] }, id: { notIn: recent.map(c => c.id) },
    });
});
