// =============================================================================
// A clean that failed its inspection comes back to the housekeeper who has it:
// first in their rooms, marked to do again, with the inspector's reason. Runs
// the real inspectHousekeeping, staff service, routes and permission check
// over an in-memory stand-in for the database.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__HFI_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
    checkBan: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
const staff = require('../services/hotelStaffService');

const BIZ = 'biz-hotel';
const OWNER = 1;
const EFUA = 11;
const YAW = 12;
const WAITER = 13;
const REASON = 'Hair in the shower, bins not emptied';

function hotel(taskRows) {
    const room = { id: 'room-204', businessProfileId: BIZ, roomNumber: '204', floor: 2, status: 'CLEANING', roomType: 'DELUXE', currentReservationId: null, locationId: null };
    const employees = [
        { id: 'emp-efua', userId: EFUA, role: 'HOUSEKEEPER', permissions: ['hotel.housekeeping.manage'] },
        { id: 'emp-yaw', userId: YAW, role: 'HOUSEKEEPER', permissions: ['hotel.housekeeping.manage'] },
        { id: 'emp-waiter', userId: WAITER, role: 'WAITER', permissions: ['restaurant.dinein.manage'] },
    ].map((e) => ({ businessProfileId: BIZ, status: 'ACTIVE', roleAssignments: [], ...e }));
    const profiles = [{ id: BIZ, userId: OWNER }];
    const tasks = taskRows.map((t, i) => ({
        businessProfileId: BIZ, roomId: room.id, taskType: 'CHECKOUT_CLEAN', status: 'PENDING', priority: 5,
        employeeId: null, userId: null, inspectionPassed: null, inspectionNote: null, completedAt: null,
        createdAt: new Date(2026, 0, 1, 8, i), ...t,
    }));
    const is = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (k === 'room') return row.roomId === room.id && matches(room, v);
        if (k === 'OR') return v.some((w) => matches(row, w));
        if (k === 'businessProfileId_userId') return matches(row, v);
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('not' in v) return row[k] !== v.not;
            if ('in' in v) return v.in.includes(row[k]);
            if ('gte' in v) return row[k] != null && row[k] >= v.gte;
        }
        return is(row[k], v);
    });
    // As PostgreSQL sorts ascending: false, true, then null.
    const compare = (a, b, orderBy) => {
        for (const o of [].concat(orderBy || [])) {
            const [[k, dir]] = Object.entries(o);
            if (is(a[k], b[k])) continue;
            const less = b[k] == null || (a[k] != null && a[k] < b[k]);
            return (less ? -1 : 1) * (dir === 'desc' ? -1 : 1);
        }
        return 0;
    };
    // As Prisma: undefined leaves the column as it was.
    const write = (row, data) => Object.entries(data).forEach(([k, v]) => { if (v !== undefined) row[k] = v; });
    const table = (rows, extra = () => ({})) => ({
        findFirst: async ({ where } = {}) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r, ...extra(r) } : null; },
        findUnique: async ({ where } = {}) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r, ...extra(r) } : null; },
        findMany: async ({ where, orderBy, take } = {}) => rows.filter((x) => matches(x, where))
            .sort((a, b) => compare(a, b, orderBy)).slice(0, take).map((r) => ({ ...r, ...extra(r) })),
        update: async ({ where, data }) => { const r = rows.find((x) => matches(x, where)); write(r, data); return { ...r }; },
        updateMany: async ({ where, data }) => { const hit = rows.filter((x) => matches(x, where)); hit.forEach((r) => write(r, data)); return { count: hit.length }; },
    });
    const prisma = {
        hotelRoom: table([room]),
        hotelHousekeepingTask: table(tasks, () => ({ room: { ...room } })),
        businessEmployee: table(employees, () => ({ businessProfile: { id: BIZ } })),
        businessProfile: table(profiles),
    };
    // Keep the real claim, completion and permission checks. This fixture has one room,
    // no concurrent writers and no custom role assignments.
    const forWrites = {
        ...prisma,
        async $queryRaw(parts, ...args) {
            const sql = parts.join('?');
            if (sql.includes('FROM "BusinessProfile"')) return profiles.filter(p => p.id === args[0]);
            if (sql.includes('FROM "BusinessEmployee"')) return employees.filter(e => e.businessProfileId === args[0] && e.userId === args[1] && e.status === 'ACTIVE');
            if (sql.includes('FROM "EmployeeRoleAssignment"')) return [];
            if (sql.includes('FROM "HotelRoom"') && !sql.includes('JOIN')) {
                return room.businessProfileId === args[0] && room.id === args[1] ? [room] : [];
            }
            if (sql.includes('FROM "HotelRoom"') || sql.includes('FROM "HotelHousekeepingTask"')) {
                const t = tasks.find(t => t.businessProfileId === args[0] && t.id === args[1]);
                return t ? [{ id: room.id, updatedAt: t.updatedAt || t.createdAt }] : [];
            }
            throw new Error('Unexpected housekeeping lock');
        },
    };
    return { prisma, forWrites, tasks, ops: new HotelOpsService(prisma) };
}

const roomsOf = (h, userId) => staff.myRooms(h.prisma, { userId, businessProfileId: BIZ });
const EFUAS = { employeeId: 'emp-efua', userId: EFUA };
const cleaned = (o = {}) => ({ id: 'back', status: 'COMPLETED', completedAt: new Date(), ...EFUAS, ...o });

describe('outlet changes while housekeeping waits', () => {
    test.each(['finishTask', 'completeTask'])('%s refuses to finish work after a room moves', async method => {
        const h = hotel([{ id: 'live', ...EFUAS, status: 'IN_PROGRESS' }]);
        await expect(staff[method](h.forWrites, {
            taskId: 'live', businessProfileId: BIZ, userId: EFUA, authority: { locationId: 'previous' },
        })).rejects.toMatchObject({ statusCode: 409, code: 'HOUSEKEEPING_CHANGED' });
        expect(h.tasks[0]).toMatchObject({ status: 'IN_PROGRESS', completedAt: null });
    });

    test('a last checklist tick cannot release a room at a different outlet', async () => {
        const h = hotel([{ id: 'live', ...EFUAS, status: 'IN_PROGRESS', checklistItems: [{ task: 'Beds', done: false }] }]);
        await expect(new HotelOpsService(h.forWrites).updateChecklist('live', 0, true, BIZ, EFUA, { locationId: 'previous' }))
            .rejects.toMatchObject({ statusCode: 409, code: 'HOUSEKEEPING_CHANGED' });
        expect(h.tasks[0]).toMatchObject({ status: 'IN_PROGRESS', checklistItems: [{ done: false }] });
    });

    test('only a committed report wakes the business, without broadcasting the room or guest', async () => {
        const { forWrites: tx } = hotel([]);
        const create = jest.fn(async ({ data }) => ({
            ...data, id: 'repair', status: 'PENDING', room: { id: data.roomId, roomNumber: '204' },
        }));
        tx.hotelHousekeepingTask.create = create;
        let rejectCommit = false;
        const db = { $transaction: async work => {
            const result = await work(tx);
            if (rejectCommit) throw new Error('Rolled back');
            return result;
        } };
        const emit = jest.fn();
        const io = { to: jest.fn(() => ({ emit })) };
        const report = (userId, locationId) => staff.reportProblem(db, {
            businessProfileId: BIZ, userId, roomId: 'room-204', note: 'Tap leaking', io, authority: { locationId },
        });
        await expect(report(EFUA, 'previous')).rejects.toMatchObject({ code: 'HOUSEKEEPING_CHANGED' });
        await expect(report(WAITER, null)).rejects.toMatchObject({ code: 'WORK_ACCESS_CHANGED' });
        expect(create).not.toHaveBeenCalled();
        rejectCommit = true;
        await expect(report(EFUA, null)).rejects.toThrow('Rolled back');
        expect(io.to).not.toHaveBeenCalled();
        rejectCommit = false;
        await expect(report(EFUA, null)).resolves.toMatchObject({
            id: 'repair', room: { id: 'room-204' }, taskType: 'MAINTENANCE', status: 'PENDING', mine: false,
        });
        expect(io.to).toHaveBeenCalledWith(`business:${BIZ}`);
        expect(emit.mock.calls).toEqual([['hotel:room_problem', { refresh: true }]]);
    });
});

test('a busy hotel keeps every inspection reachable and limits only inspected history', async () => {
    const completedAt = new Date('2026-12-01T13:00:00Z');
    const earlier = new Date('2026-12-01T12:00:00Z');
    const ids = Array.from({ length: 25 }, (_, i) => String(10 + i));
    const h = hotel([
        cleaned({ id: 'old', completedAt: earlier }),
        cleaned({ id: 'private', businessProfileId: 'another-hotel', completedAt }),
        ...ids.slice().reverse().flatMap(id => [
            cleaned({ id, completedAt }),
            cleaned({ id: 'done-' + id, status: 'INSPECTED', inspectedAt: completedAt }),
        ]),
        cleaned({ id: 'done-first', status: 'INSPECTED', inspectedAt: earlier }),
    ]);
    const board = await h.ops.getHousekeepingBoard(BIZ);
    expect(board.completed.map(t => t.id)).toEqual([...ids, 'old']);
    expect(board.inspected.map(t => t.id)).toEqual(ids.slice(0, 20).map(id => 'done-' + id));

    h.prisma.$queryRaw = async sql => {
        if (sql.join('?').includes('FROM "BusinessProfile"')) return [{ userId: OWNER }];
        return [{ id: 'room-204', updatedAt: earlier }];
    };
    await h.ops.inspectCompletedTask('old', {
        passed: false, notes: REASON, expectedCompletedAt: earlier.toISOString(),
    }, BIZ, { actor: { id: OWNER } });
    const after = await h.ops.getHousekeepingBoard(BIZ);
    expect(after.completed.map(t => t.id)).toEqual(ids);
    expect(after.inProgress).toMatchObject([{ id: 'old', inspectionNote: REASON }]);
});

describe('a clean that failed its inspection', () => {
    test('a worker who can no longer manage rooms cannot claim a clean', async () => {
        const h = hotel([{ id: 'open' }]);
        await expect(staff.takeTask(h.forWrites, { taskId: 'open', userId: WAITER, businessProfileId: BIZ }))
            .rejects.toMatchObject({ statusCode: 403, code: 'WORK_ACCESS_CHANGED' });
        expect(h.tasks[0]).toMatchObject({ employeeId: null, userId: null, status: 'PENDING' });
    });

    test('unassigned work is claimable once and the inspection note is private until claimed', async () => {
        const h = hotel([cleaned({ employeeId: null, userId: null })]);
        await h.ops.inspectHousekeeping('back', { passed: false, inspectorId: YAW, notes: REASON }, BIZ);
        expect((await roomsOf(h, EFUA)).open[0]).toMatchObject({ id: 'back', inspectionReason: null });
        const taken = await staff.takeTask(h.forWrites, { taskId: 'back', userId: EFUA, businessProfileId: BIZ });
        expect(taken).toMatchObject({ needsRework: true, inspectionReason: REASON });
        await expect(staff.takeTask(h.forWrites, { taskId: 'back', userId: YAW, businessProfileId: BIZ })).rejects.toMatchObject({ code: 'TASK_TAKEN' });
        expect((await roomsOf(h, YAW)).open).toHaveLength(0);
    });

    test('comes back to its housekeeper, before more urgent work, with the reason', async () => {
        const h = hotel([
            { id: 'urgent', ...EFUAS, priority: 1 },
            cleaned(),
        ]);
        await h.ops.inspectHousekeeping('back', { passed: false, notes: `  ${REASON} ` }, BIZ);

        const { mine, doneToday } = await roomsOf(h, EFUA);
        expect(mine.map((t) => t.id)).toEqual(['back', 'urgent']);
        expect(mine[0]).toMatchObject({ status: 'IN_PROGRESS', mine: true, needsRework: true, inspectionReason: REASON });
        expect(mine[1]).toMatchObject({ needsRework: false, inspectionReason: null });
        expect(doneToday).toEqual([]);
    });

    test('is not lost behind a full list', async () => {
        const h = hotel([...Array.from({ length: 55 }, (_, i) => ({ id: `t${i}`, ...EFUAS, priority: 1 })), cleaned()]);
        await h.ops.inspectHousekeeping('back', { passed: false, notes: REASON }, BIZ);
        expect((await roomsOf(h, EFUA)).mine[0].id).toBe('back');
    });

    test('without a written reason still says it must be done again', async () => {
        const h = hotel([cleaned()]);
        await h.ops.inspectHousekeeping('back', { passed: false }, BIZ);
        expect((await roomsOf(h, EFUA)).mine[0]).toMatchObject({ needsRework: true, inspectionReason: null });
    });

    test('is shown to nobody else, the inspector included, and only its housekeeper finishes it', async () => {
        const h = hotel([cleaned()]);
        await h.ops.inspectHousekeeping('back', { passed: false, inspectorId: YAW, notes: REASON }, BIZ);
        for (const other of [YAW, OWNER]) {
            expect(await roomsOf(h, other)).toEqual({ mine: [], open: [], doneToday: [] });
            await expect(staff.takeTask(h.forWrites, { taskId: 'back', userId: other, businessProfileId: BIZ })).rejects.toMatchObject({ code: 'TASK_TAKEN' });
            await expect(staff.finishTask(h.forWrites, { taskId: 'back', userId: other, businessProfileId: BIZ })).rejects.toMatchObject({ code: 'NOT_YOUR_TASK' });
        }
        expect((await roomsOf(h, EFUA)).mine).toHaveLength(1);
    });

    test('given to another housekeeper, the reason goes with it', async () => {
        const h = hotel([cleaned()]);
        await h.ops.inspectHousekeeping('back', { passed: false, notes: REASON }, BIZ);
        await h.ops.assignHousekeepingTask('back', 'emp-yaw', BIZ);
        expect((await roomsOf(h, EFUA)).mine).toEqual([]);
        expect((await roomsOf(h, YAW)).mine[0]).toMatchObject({ needsRework: true, inspectionReason: REASON });
    });

    test('comes back to the owner when the owner cleaned it', async () => {
        const h = hotel([cleaned({ employeeId: null, userId: OWNER })]);
        await h.ops.inspectHousekeeping('back', { passed: false, notes: REASON }, BIZ);
        expect((await roomsOf(h, OWNER)).mine[0]).toMatchObject({ needsRework: true, inspectionReason: REASON });
    });

    test('done again, then passed, stops asking and drops the old reason', async () => {
        const h = hotel([cleaned()]);
        await h.ops.inspectHousekeeping('back', { passed: false, notes: REASON }, BIZ);
        const done = await staff.finishTask(h.forWrites, { taskId: 'back', userId: EFUA, businessProfileId: BIZ });
        expect(done).toMatchObject({ status: 'COMPLETED', needsRework: false, inspectionReason: null });

        await h.ops.inspectHousekeeping('back', { passed: true }, BIZ); // the old note stays on the row
        const { mine, doneToday } = await roomsOf(h, EFUA);
        expect(mine).toEqual([]);
        expect(doneToday[0]).toMatchObject({ status: 'INSPECTED', needsRework: false, inspectionReason: null });
    });
});

describe('GET /hotel/housekeeping/mine', () => {
    const get = (h, userId) => {
        global.__HFI_USER__ = { id: userId, username: `u${userId}` };
        const app = express();
        app.set('prisma', h.prisma);
        app.use('/api/business-os', require('../routes/businessOSHotelStaffRoutes'));
        return request(app).get('/api/business-os/hotel/housekeeping/mine');
    };
    afterAll(() => { delete global.__HFI_USER__; });

    test('gives the housekeeper the reason, and refuses staff without the housekeeping right', async () => {
        const h = hotel([cleaned()]);
        await h.ops.inspectHousekeeping('back', { passed: false, notes: REASON }, BIZ);

        const mine = await get(h, EFUA);
        expect(mine.status).toBe(200);
        expect(mine.body.data.mine[0]).toMatchObject({ needsRework: true, inspectionReason: REASON });

        const refused = await get(h, WAITER);
        expect(refused.status).toBe(403);
        expect(JSON.stringify(refused.body)).not.toContain(REASON);
    });
});
