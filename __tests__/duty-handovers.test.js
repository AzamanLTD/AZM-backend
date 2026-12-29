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
        shift: { findMany: async () => shifts },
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
    test('only the intended recipient can decide and only the owner gets a review flag', async () => {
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
