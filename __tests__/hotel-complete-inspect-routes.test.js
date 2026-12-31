// =============================================================================
// The portal's POST /hotel/housekeeping/:id/complete and /inspect hold to the
// rules the app's /done does: only the person whose task it is finishes it,
// from IN_PROGRESS; the photo is one of our uploads; a note is added to what
// the task says. Only finished work is inspected, and failing it needs a
// reason. Runs the real routes, permission check and services over an
// in-memory stand-in for the database.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__HCI_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
    checkBan: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');

const BIZ = 'biz-hotel';
const OWNER = 1;
const EFUA = 11;
const YAW = 12;
const INSPECTOR = 13;
const DONE_AT = new Date('2026-06-01T10:00:00Z');
const PHOTO = 'https://api.test/uploads/after.jpg';

function hotel(taskOver = {}, roomOver = {}) {
    const room = { id: 'room-204', businessProfileId: BIZ, status: 'CLEANING', currentReservationId: null, updatedAt: new Date('2026-01-01'), ...roomOver };
    const task = {
        id: 't1', businessProfileId: BIZ, roomId: room.id, taskType: 'CHECKOUT_CLEAN', status: 'IN_PROGRESS', employeeId: 'emp-efua', userId: EFUA,
        description: 'Guest asked for no feathers', afterPhotoUrl: null, completedAt: null, inspectedAt: null, inspectionPassed: null, inspectionNote: null, ...taskOver,
    };
    const employees = [
        { id: 'emp-efua', userId: EFUA, role: 'HOUSEKEEPER', permissions: ['hotel.housekeeping.manage'] },
        { id: 'emp-yaw', userId: YAW, role: 'HOUSEKEEPER', permissions: ['hotel.housekeeping.manage'] },
        { id: 'emp-ins', userId: INSPECTOR, role: 'SUPERVISOR', permissions: ['hotel.housekeeping.manage', 'hotel.housekeeping.inspect'] },
    ].map((e) => ({ businessProfileId: BIZ, status: 'ACTIVE', roleAssignments: [], ...e }));
    const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (k === 'OR') return v.some((w) => matches(row, w));
        if (k === 'businessProfileId_userId') return matches(row, v);
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('equals' in v) return JSON.stringify(row[k]) === JSON.stringify(v.equals);
            if ('not' in v) return row[k] !== v.not;
            if ('in' in v) return v.in.includes(row[k]);
        }
        return same(row[k], v);
    });
    const table = (rows, extra = {}) => ({
        findFirst: jest.fn(async ({ where } = {}) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r, ...extra } : null; }),
        findUnique: jest.fn(async ({ where } = {}) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r, ...extra } : null; }),
        findMany: jest.fn(async ({ where } = {}) => rows.filter((x) => matches(x, where)).map((r) => ({ ...r, ...extra }))),
        updateMany: jest.fn(async ({ where, data }) => {
            const hit = rows.filter((x) => matches(x, where));
            hit.forEach((r) => Object.assign(r, data));
            return { count: hit.length };
        }),
    });
    const prisma = {
        // Mirror the rows selected by the room and authority locks. Actual
        // contention is exercised in housekeeping-inspection-room.pg.test.js.
        $queryRaw: async (sql, business, id) => {
            const query = sql.join('?');
            if (query.includes('FROM "BusinessProfile"')) return business === BIZ ? [{ userId: OWNER }] : [];
            if (query.includes('FROM "BusinessEmployee"')) {
                return employees.filter(e => e.businessProfileId === business && e.userId === id && e.status === 'ACTIVE');
            }
            if (query.includes('FROM "EmployeeRoleAssignment"')) return [];
            if (query.includes('FROM "HotelRoom"') || query.includes('FROM "HotelHousekeepingTask"')) {
                if (task.businessProfileId !== business || task.id !== id || task.roomId !== room.id) return [];
                return [{ id: room.id, updatedAt: DONE_AT }];
            }
            throw new Error('Unexpected housekeeping lock');
        },
        hotelRoom: table([room]),
        hotelHousekeepingTask: table([task]),
        businessEmployee: table(employees, { businessProfile: { id: BIZ } }),
        businessProfile: table([{ id: BIZ, userId: OWNER }]),
    };
    const app = express();
    app.use(express.json());
    app.set('prisma', prisma);
    app.use('/api/business-os', require('../routes/businessOSRoutes'));
    const post = (action) => (userId, body, id = 't1') => {
        global.__HCI_USER__ = { id: userId, username: `u${userId}`, role: 'USER' };
        const req = request(app).post(`/api/business-os/hotel/housekeeping/${id}/${action}`);
        return body === undefined ? req : req.send(body);
    };
    const tick = (id, body) => {
        global.__HCI_USER__ = { id, username: 'worker', role: 'USER' };
        return request(app).patch('/api/business-os/hotel/housekeeping/t1/checklist').send(body);
    };
    return { prisma, room, task, tick, complete: post('complete'), inspect: post('inspect'), assign: post('assign') };
}

test('a late assignment cannot reopen a completed or inspected clean', async () => {
    const h = hotel();
    const assign = () => h.assign(INSPECTOR, { employeeId: 'emp-yaw' });
    await h.complete(EFUA, {}).expect(200);
    expect((await assign()).body.code).toBe('HOUSEKEEPING_CHANGED');
    await h.inspect(INSPECTOR, { passed: true }).expect(200);
    await assign().expect(409);
    expect(h.task).toMatchObject({ status: 'INSPECTED', userId: EFUA, employeeId: 'emp-efua', inspectionPassed: true });
    expect(h.room.status).toBe('AVAILABLE');
});

test('a failed clean can be reassigned without losing the inspection reason or restarting it on retry', async () => {
    const h = hotel({ status: 'COMPLETED', completedAt: DONE_AT });
    await h.inspect(INSPECTOR, { passed: false, notes: 'Change the sheets' }).expect(200);
    const assign = () => h.assign(INSPECTOR, { employeeId: 'emp-yaw' });
    await assign().expect(200);
    const startedAt = h.task.startedAt;
    await assign().expect(200);
    expect(h.task).toMatchObject({
        status: 'IN_PROGRESS', userId: YAW, employeeId: 'emp-yaw', inspectionPassed: false,
        inspectionNote: 'Change the sheets', startedAt,
    });
    expect(h.prisma.hotelHousekeepingTask.updateMany).toHaveBeenCalledTimes(2);
    await h.complete(EFUA, {}).expect(409);
    await h.complete(YAW, {}).expect(200);
});

test('only the assignee may finish by checklist, and only once', async () => {
    const { tick, task } = hotel({ checklistItems: [{ task: 'Beds', done: false }] });
    const body = { itemIndex: 0, done: true };
    await tick(YAW, body).expect(409);
    await tick(EFUA, { ...body, done: 'false' }).expect(400);
    expect(task.status).toBe('IN_PROGRESS');
    await tick(EFUA, body).expect(200);
    expect(task.status).toBe('COMPLETED');
    await tick(EFUA, body).expect(409);
});

test.each([[null], [{ task: 'Bath', done: 'false' }], [{ task: ' ', done: true }], [{ done: true }]])(
    'an invalid sibling %p never allows a final tick to release the room', async row => {
        const h = hotel({ checklistItems: [{ task: 'Beds', done: false }, row] });
        await h.tick(EFUA, { itemIndex: 0, done: true }).expect(200);
        expect(h.task.status).toBe('IN_PROGRESS');
        expect(h.room.status).toBe('CLEANING');
    });

test('portal Mark done commits only the reviewed task and keeps room-only retries compatible', async () => {
    const h = hotel({ updatedAt: DONE_AT, checklistItems: [{ task: ' Beds ', done: false, kind: 'standard' }] });
    const checklistReview = { roomId: h.room.id, version: DONE_AT.toISOString(), items: [{ task: 'Beds', done: true }] };
    await refused(h, () => h.complete(EFUA, { checklistReview: { ...checklistReview, roomId: 'other' } }),
        409, 'HOUSEKEEPING_CHANGED');
    await refused(h, () => h.complete(EFUA, { checklistReview: { ...checklistReview, items: [] } }),
        400, 'INVALID_CHECKLIST_REVIEW');
    await h.complete(EFUA, { checklistReview, notes: 'Checked', photoProofUrl: PHOTO }).expect(200);
    expect(h.task).toMatchObject({ status: 'COMPLETED', description: 'Guest asked for no feathers · Checked',
        afterPhotoUrl: PHOTO, checklistItems: [{ task: ' Beds ', done: true, kind: 'standard' }] });
    expect(h.room.status).toBe('AVAILABLE');
    await refused(h, () => h.complete(YAW, { checklistReview }), 409, 'NOT_YOUR_TASK');
    await h.complete(YAW, {}).expect(200);
    expect(h.prisma.hotelHousekeepingTask.updateMany).toHaveBeenCalledTimes(1);
});

const savedBase = process.env.SERVER_BASE_URL;
beforeAll(() => { process.env.SERVER_BASE_URL = 'https://api.test'; });
afterAll(() => {
    if (savedBase === undefined) delete process.env.SERVER_BASE_URL; else process.env.SERVER_BASE_URL = savedBase;
    delete global.__HCI_USER__;
});

async function refused(h, answer, status, code) {
    const before = JSON.stringify([h.task, h.room]);
    const res = await answer();
    expect([res.status, res.body.code]).toEqual([status, code]);
    expect(res.body.success).toBe(false);
    expect(JSON.stringify([h.task, h.room])).toBe(before);
}

describe('POST /hotel/housekeeping/:id/complete', () => {
    test('finishes my task: the note is added, the photo kept, the room ready', async () => {
        const h = hotel();
        const res = await h.complete(EFUA, { notes: ' Beds  done ', photoProofUrl: PHOTO });
        expect(res.status).toBe(200);
        expect(res.body.task).toMatchObject({ id: 't1', status: 'COMPLETED', employeeId: 'emp-efua', afterPhotoUrl: PHOTO, description: 'Guest asked for no feathers · Beds done' });
        expect(h.room.status).toBe('AVAILABLE');
    });

    test('needs neither a note nor a photo, nor a body, and keeps what was there', async () => {
        const h = hotel({ afterPhotoUrl: PHOTO });
        expect((await h.complete(EFUA)).status).toBe(200);
        expect(h.task).toMatchObject({ status: 'COMPLETED', description: 'Guest asked for no feathers', afterPhotoUrl: PHOTO });
    });

    test.each([['a colleague', YAW], ['a supervisor', INSPECTOR], ['the owner', OWNER]])('%s cannot finish someone else\'s task', async (_who, userId) => {
        const h = hotel();
        await refused(h, () => h.complete(userId, { notes: 'done' }), 409, 'NOT_YOUR_TASK');
    });

    test('the owner finishes a task they took themselves', async () => {
        const h = hotel({ employeeId: null, userId: OWNER });
        expect((await h.complete(OWNER, {})).status).toBe(200);
        expect(h.task.status).toBe('COMPLETED');
    });

    test.each(['PENDING', 'INSPECTED', 'FAILED'])('a task that is %s stays so', async (status) => {
        const h = hotel({ status, completedAt: status === 'PENDING' ? null : DONE_AT });
        await refused(h, () => h.complete(EFUA, {}), 409, 'NOT_YOUR_TASK');
    });

    test.each(['http://api.test.evil.example/uploads/a.jpg', 'ftp://api.test/uploads/a.jpg', 'nope'])('refuses the photo %s', async (photoProofUrl) => {
        const h = hotel();
        await refused(h, () => h.complete(EFUA, { photoProofUrl }), 400, 'INVALID_PHOTO');
    });

    test('refuses too long a note, and a task of another hotel', async () => {
        const h = hotel();
        await refused(h, () => h.complete(EFUA, { notes: 'x'.repeat(301) }), 400, 'NOTE_TOO_LONG');
        const other = hotel({ businessProfileId: 'biz-other' });
        await refused(other, () => other.complete(EFUA, {}), 404, 'TASK_NOT_FOUND');
    });

    test('loses to a change made after the task was read', async () => {
        const h = hotel();
        const find = h.prisma.hotelHousekeepingTask.findFirst;
        const real = find.getMockImplementation();
        // Reassigned right after finishMine reads it (its second read).
        find.mockImplementationOnce(real).mockImplementationOnce(async (args) => {
            const row = await real(args);
            Object.assign(h.task, { employeeId: 'emp-yaw', userId: YAW });
            return row;
        });
        const res = await h.complete(EFUA, {});
        expect([res.status, res.body.code]).toEqual([409, 'NOT_YOUR_TASK']);
        expect(h.task).toMatchObject({ status: 'IN_PROGRESS', employeeId: 'emp-yaw' });
    });

    // The portal's follow-up to the last checklist tick, and its "Mark done"
    // on a finished task whose room still shows as being cleaned.
    test.each([['its housekeeper', EFUA], ['a supervisor', INSPECTOR]])('repeated on a finished task by %s, only makes the room ready', async (_who, userId) => {
        const h = hotel({ status: 'COMPLETED', completedAt: DONE_AT, afterPhotoUrl: PHOTO });
        const before = { ...h.task };
        const res = await h.complete(userId, userId === EFUA ? undefined : { notes: '' });
        expect(res.status).toBe(200);
        expect(res.body.task.status).toBe('COMPLETED');
        expect(h.task).toEqual(before);
        expect(h.room.status).toBe('AVAILABLE');
        // The room still records which clean freed it, so failing takes it back.
        expect((await h.inspect(INSPECTOR, { passed: false, notes: 'Dust' })).status).toBe(200);
        expect(h.room.status).toBe('CLEANING');
    });

    test.each([{ notes: 'other words' }, { photoProofUrl: PHOTO }])('a finished task takes no further %j', async (body) => {
        const h = hotel({ status: 'COMPLETED', completedAt: DONE_AT });
        await refused(h, () => h.complete(EFUA, body), 409, 'NOT_YOUR_TASK');
    });
});

describe('POST /hotel/housekeeping/:id/inspect', () => {
    const finished = { status: 'COMPLETED', completedAt: DONE_AT };

    test.each([true, false])('a review of a previous clean cannot change a newer completion (%j)', async (passed) => {
        const h = hotel(finished);
        await refused(h, () => h.inspect(INSPECTOR, {
            passed, notes: 'Old review', expectedCompletedAt: new Date(DONE_AT.getTime() - 1).toISOString(),
        }), 409, 'NOT_READY_TO_INSPECT');
    });

    test('a review of the current clean can pass', async () => {
        const h = hotel(finished);
        const res = await h.inspect(INSPECTOR, { passed: true, expectedCompletedAt: DONE_AT.toISOString() });
        expect(res.status).toBe(200);
        expect(res.body.task.status).toBe('INSPECTED');
    });

    test('passes finished work, with or without a note', async () => {
        const h = hotel(finished);
        const res = await h.inspect(INSPECTOR, { passed: true });
        expect(res.status).toBe(200);
        expect(res.body.task).toMatchObject({ status: 'INSPECTED', inspectionPassed: true, inspectionNote: null });
        expect(h.room.status).toBe('AVAILABLE');
        const noted = hotel(finished);
        await noted.inspect(INSPECTOR, { passed: true, notes: 'Self-inspected' });
        expect(noted.task.inspectionNote).toBe('Self-inspected');
    });

    test('fails finished work with a reason: back to its housekeeper, room off sale', async () => {
        const h = hotel(finished, { status: 'AVAILABLE', updatedAt: DONE_AT });
        const res = await h.inspect(INSPECTOR, { passed: false, notes: ' Hair in the shower ' });
        expect(res.status).toBe(200);
        expect(res.body.task).toMatchObject({ status: 'IN_PROGRESS', employeeId: 'emp-efua', inspectionPassed: false, inspectionNote: 'Hair in the shower' });
        expect(h.room.status).toBe('CLEANING');
    });

    test.each([undefined, null, '', '   '])('failing without a reason (%j) is refused', async (notes) => {
        const h = hotel(finished);
        await refused(h, () => h.inspect(INSPECTOR, { passed: false, notes }), 400, 'REASON_REQUIRED');
    });

    test.each([undefined, 'false', 0])('a result that is not true or false (%j) is refused', async (passed) => {
        const h = hotel(finished);
        await refused(h, () => h.inspect(INSPECTOR, { passed, notes: 'x' }), 400, 'INSPECTION_RESULT_REQUIRED');
    });

    test('a note the row cannot hold is refused', async () => {
        const h = hotel(finished);
        await refused(h, () => h.inspect(INSPECTOR, { passed: false, notes: 'x'.repeat(501) }), 400, 'NOTE_TOO_LONG');
        await refused(h, () => h.inspect(INSPECTOR, { passed: false, notes: { a: 1 } }), 400, 'INVALID_NOTE');
    });

    test.each(['PENDING', 'IN_PROGRESS', 'INSPECTED', 'FAILED'])('a task that is %s cannot be inspected', async (status) => {
        const h = hotel({ status });
        await refused(h, () => h.inspect(INSPECTOR, { passed: true }), 409, 'NOT_READY_TO_INSPECT');
        await refused(h, () => h.inspect(INSPECTOR, { passed: false, notes: 'Dust' }), 409, 'NOT_READY_TO_INSPECT');
    });

    test('an answer about an earlier clean does not land on a later one', async () => {
        const h = hotel(finished);
        const find = h.prisma.hotelHousekeepingTask.findFirst;
        const real = find.getMockImplementation();
        find.mockImplementationOnce(async (args) => {
            const row = await real(args);
            h.task.completedAt = new Date('2026-06-01T12:00:00Z');
            return row;
        });
        const res = await h.inspect(INSPECTOR, { passed: true });
        expect([res.status, res.body.code]).toEqual([409, 'NOT_READY_TO_INSPECT']);
        expect(h.task.status).toBe('COMPLETED');
        expect(h.room.status).toBe('CLEANING');
    });

    test('still needs the inspect right, and the hotel\'s own task', async () => {
        const h = hotel(finished);
        expect((await h.inspect(EFUA, { passed: true })).status).toBe(403);
        expect(h.task.status).toBe('COMPLETED');
        const other = hotel({ ...finished, businessProfileId: 'biz-other' });
        await refused(other, () => other.inspect(INSPECTOR, { passed: true }), 404, 'TASK_NOT_FOUND');
    });
});
