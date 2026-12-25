// =============================================================================
// Shift cover: a worker asks for cover, a colleague agrees, a manager decides.
//
// The routes' own handlers and the service run here against a small in-memory
// store behind the schema-checked stub (unknown fields and enum values throw,
// as Prisma does). The store keeps the scheduling lock as PostgreSQL does:
// taken inside a transaction and held until it ends, so two people acting at
// once are served one after the other.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-shift-cover';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const router = require('../routes/businessOSRoutes');
const { ShiftService } = require('../services/businessOS/shiftService');
const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');

const HOUR = 36e5;
const base = Date.now() + 48 * HOUR;
const at = (hours) => new Date(base + hours * HOUR);
const [AMA, KOFI, ESI] = [11, 12, 13];

// where, for the filters these queries use.
function matches(row, where = {}) {
    return Object.entries(where).every(([key, want]) => {
        if (want === undefined) return true;
        if (key === 'OR') return want.some((w) => matches(row, w));
        if (key === 'NOT') return !matches(row, want);
        const value = row[key];
        if (want === null || typeof want !== 'object') return (value ?? null) === want;
        if (want instanceof Date) return +value === +want;
        if (value && typeof value === 'object' && !(value instanceof Date)) return matches(value, want);
        return Object.entries(want).every(([op, v]) => ({
            in: () => v.includes(value), notIn: () => !v.includes(value), not: () => value !== v,
            lt: () => value < v, gt: () => value > v, gte: () => value >= v, lte: () => value <= v,
        }[op])());
    });
}

function store() {
    const employees = [
        { id: 'e-ama', userId: AMA, businessProfileId: 'biz', status: 'ACTIVE' },
        { id: 'e-kofi', userId: KOFI, businessProfileId: 'biz', status: 'ACTIVE' },
        { id: 'e-esi', userId: ESI, businessProfileId: 'biz', status: 'ACTIVE' },
        { id: 'e-kofi-2', userId: KOFI, businessProfileId: 'other', status: 'ACTIVE' },
    ];
    const shift = (id, employeeId, start, end, extra = {}) => {
        const e = employees.find((x) => x.id === employeeId);
        return { id, employeeId, userId: e.userId, businessProfileId: e.businessProfileId, status: 'SCHEDULED', startTime: at(start), endTime: at(end), updatedAt: new Date(0), ...extra };
    };
    const shifts = [shift('s-ama', 'e-ama', 0, 8)];
    const swaps = [];
    const joined = (w) => w && ({
        ...w,
        requestingShift: { ...shifts.find((s) => s.id === w.requestingShiftId) },
        claimingShift: w.claimingShiftId ? { ...shifts.find((s) => s.id === w.claimingShiftId) } : null,
        requestingEmployee: { ...employees.find((e) => e.id === w.requestingEmployeeId) },
        claimingEmployee: w.claimingEmployeeId ? { ...employees.find((e) => e.id === w.claimingEmployeeId) } : null,
    });
    const table = (rows, shape = (r) => r && { ...r }) => ({
        findFirst: async ({ where }) => shape(rows.map((r) => shape(r)).find((r) => matches(r, where))) ?? null,
        findUnique: async ({ where }) => shape(rows.find((r) => r.id === where.id)) ?? null,
        findMany: async ({ where }) => rows.map((r) => shape(r)).filter((r) => matches(r, where)),
        count: async ({ where }) => rows.map((r) => shape(r)).filter((r) => matches(r, where)).length,
        update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data, { updatedAt: new Date() }),
        updateMany: async ({ where, data }) => {
            const hit = rows.filter((r) => matches(shape(r), where));
            hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
            return { count: hit.length };
        },
    });
    const swapTable = table(swaps, joined);
    const handlers = {
        businessEmployee: table(employees),
        shift: table(shifts, (s) => s && { ...s, employee: { ...employees.find((e) => e.id === s.employeeId) } }),
        shiftSwap: {
            ...swapTable,
            create: async ({ data }) => {
                const row = { id: `sw${swaps.length + 1}`, status: 'PENDING', claimingEmployeeId: null, claimingUserId: null, claimingShiftId: null, updatedAt: new Date(), ...data };
                swaps.push(row);
                return joined(row);
            },
        },
    };
    const held = new Map(); // lock key -> promise settled when its transaction ends
    const prisma = schemaCheckedPrisma(handlers, {
        $transaction: async (fn) => {
            const mine = new Set();
            let end;
            const ended = new Promise((resolve) => { end = resolve; });
            const tx = schemaCheckedPrisma(handlers, {
                $queryRawUnsafe: async (sql, key) => {
                    if (sql.includes('pg_try_advisory')) {
                        if (held.has(key) && !mine.has(key)) return [{ locked: false }];
                    } else {
                        while (held.has(key) && !mine.has(key)) await held.get(key);
                    }
                    held.set(key, ended);
                    mine.add(key);
                    return [{ locked: sql.includes('pg_try_advisory') ? true : 1 }];
                },
            });
            try {
                return await fn(tx);
            } finally {
                mine.forEach((key) => held.delete(key));
                end();
            }
        },
    });
    return { prisma, employees, shifts, swaps, shift, held };
}

async function call(db, method, path, userId, { body = {}, params = {}, headers = {} } = {}) {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    let status = 200; let json;
    // The context the middleware gives someone who owns another business: the
    // worker routes must not act on it.
    await runWithBusinessRequestContext({ userId, businessProfileId: 'owned-elsewhere', isBusinessOwner: true, isAdmin: false }, () => (
        layer.route.stack[layer.route.stack.length - 1].handle({
            method: method.toUpperCase(), body, params, headers, query: {}, user: { id: userId, role: 'USER' },
            app: { get: () => db.prisma },
        }, { status(c) { status = c; return this; }, json(b) { json = b; return this; }, set() {}, setHeader() {} })
    ));
    return { status, json };
}
const ask = (db, userId = AMA, shiftId = 's-ama', opts = {}) => call(db, 'post', '/employees/shifts/:shiftId/request-swap', userId, { params: { shiftId }, ...opts });
const claim = (db, userId = KOFI, opts = {}) => call(db, 'post', '/shifts/swaps/:id/claim', userId, { params: { id: 'sw1' }, ...opts });
const open = async (db, userId) => (await call(db, 'get', '/employees/shifts/open', userId)).json.swaps;
const asManager = (fn) => runWithBusinessRequestContext({ userId: 1, businessProfileId: 'biz', isBusinessOwner: true, isAdmin: false }, fn);
const approve = (db) => asManager(() => new ShiftService(db.prisma).approveShiftSwap('sw1', 'Fine'));
const refused = (out, status, code) => {
    expect(out.status).toBe(status);
    expect(out.json).toEqual({ success: false, code, message: expect.any(String) });
};

describe('asking for cover', () => {
    test('opens one pending swap and leaves the shift with its worker', async () => {
        const db = store();
        const out = await ask(db, AMA, 's-ama', { body: { reason: '  Exam  ', requestingEmployeeId: 'e-esi' } });
        expect(out.status).toBe(201);
        expect(out.json.swap).toEqual(expect.objectContaining({ status: 'PENDING', requestingEmployeeId: 'e-ama', reason: 'Exam', claimingEmployeeId: null }));
        expect(db.shifts[0].employeeId).toBe('e-ama');
    });

    test('a second request is refused, also when both arrive at once', async () => {
        const db = store();
        const outs = await Promise.all([ask(db), ask(db)]);
        expect(outs.map((o) => o.status).sort()).toEqual([201, 409]);
        refused(await ask(db), 409, 'SWAP_ALREADY_REQUESTED');
        expect(db.swaps).toHaveLength(1);
    });

    test('a shift that has started, is not scheduled, or is not theirs is refused', async () => {
        const db = store();
        refused(await ask(db, KOFI), 403, 'NOT_YOUR_SHIFT');
        db.shifts[0].startTime = new Date(Date.now() - HOUR);
        refused(await ask(db), 409, 'SHIFT_STARTED');
        db.shifts[0].status = 'CLOCKED_IN';
        refused(await ask(db), 409, 'SHIFT_NOT_SCHEDULED');
        refused(await ask(db, AMA, 'nope'), 404, 'SHIFT_NOT_FOUND');
        refused(await ask(db, AMA, 's-ama', { body: { reason: 'x'.repeat(501) } }), 400, 'INVALID_REASON');
        expect(db.swaps).toHaveLength(0);
    });
});

describe('agreeing to cover', () => {
    const asked = async () => { const db = store(); await ask(db); return db; };

    test('the claimer is the caller, whoever the body names, and the shift waits for the manager', async () => {
        const db = await asked();
        const out = await claim(db, KOFI, { body: { claimingEmployeeId: 'e-esi', swapId: 'other', expectedStartTime: at(0).toISOString(), expectedEndTime: at(8).toISOString() } });
        expect(out.status).toBe(200);
        expect(out.json.swap).toEqual(expect.objectContaining({ id: 'sw1', status: 'PENDING', claimingEmployeeId: 'e-kofi', claimingUserId: KOFI }));
        expect(db.shifts[0].employeeId).toBe('e-ama');
    });

    test('of two colleagues at once one wins; a repeat by the winner says so', async () => {
        const db = await asked();
        const outs = await Promise.all([claim(db, KOFI), claim(db, ESI)]);
        expect(outs.map((o) => o.status).sort()).toEqual([200, 409]);
        const [winner, loser] = db.swaps[0].claimingUserId === KOFI ? [KOFI, ESI] : [ESI, KOFI];
        refused(await claim(db, winner), 409, 'SWAP_CLAIMED_BY_YOU');
        refused(await claim(db, loser), 409, 'SWAP_ALREADY_CLAIMED');
        expect(db.swaps[0].claimingUserId).toBe(winner);
    });

    test('own shift, another workplace, and someone who left are refused', async () => {
        const db = await asked();
        refused(await claim(db, AMA), 409, 'OWN_SWAP');
        refused(await claim(db, KOFI, { headers: { 'x-azaman-business': 'other' } }), 404, 'SWAP_NOT_FOUND');
        db.employees.find((e) => e.id === 'e-esi').status = 'TERMINATED';
        refused(await claim(db, ESI), 403, 'NOT_ACTIVE_EMPLOYEE');
        expect(db.swaps[0].claimingEmployeeId).toBeNull();
    });

    test('a started, moved or reassigned shift is refused', async () => {
        const db = await asked();
        db.shifts[0].startTime = at(1);
        refused(await claim(db, KOFI, { body: { expectedStartTime: at(0).toISOString(), expectedEndTime: at(8).toISOString() } }), 409, 'SHIFT_CHANGED');
        refused(await claim(db, KOFI, { body: { expectedStartTime: 'soon' } }), 400, 'INVALID_TIME');
        db.shifts[0].employeeId = 'e-esi';
        refused(await claim(db), 409, 'SHIFT_CHANGED');
        db.shifts[0].employeeId = 'e-ama';
        db.shifts[0].startTime = new Date(Date.now() - 1000);
        refused(await claim(db), 409, 'SHIFT_STARTED');
    });

    test('a shift at the same time, at any workplace, is refused; back to back is fine', async () => {
        const db = await asked();
        db.shifts.push(db.shift('s-kofi', 'e-kofi-2', 7, 12));
        refused(await claim(db), 409, 'SHIFT_OVERLAP');
        db.shifts[1].startTime = at(8);
        expect((await claim(db)).status).toBe(200);
    });

    test('two overlapping offers by one person are refused, also at once', async () => {
        const db = await asked();
        db.shifts.push(db.shift('s-esi', 'e-esi', 4, 10));
        await ask(db, ESI, 's-esi');
        const outs = await Promise.all([claim(db), claim(db, KOFI, { params: { id: 'sw2' } })]);
        expect(outs.map((o) => o.status).sort()).toEqual([200, 409]);
        refused(outs.find((o) => o.status === 409), 409, 'SHIFT_OVERLAP');
    });
});

describe('what each worker sees', () => {
    test('open swaps say whether this worker may claim; gone ones are left out', async () => {
        const db = store();
        await ask(db);
        expect((await open(db, AMA))[0]).toEqual(expect.objectContaining({ isMine: true, canClaim: false, blockedCode: 'OWN_SWAP' }));
        expect((await open(db, KOFI))[0]).toEqual(expect.objectContaining({ isMine: false, canClaim: true, blockedCode: null }));
        db.shifts.push(db.shift('s-kofi', 'e-kofi', 2, 3));
        expect((await open(db, KOFI))[0]).toEqual(expect.objectContaining({ canClaim: false, blockedCode: 'SHIFT_OVERLAP' }));
        db.shifts[0].startTime = new Date(Date.now() - 1000);
        expect(await open(db, KOFI)).toEqual([]);
    });

    test('my-shift-swaps lists what they asked for and offered, and nothing else', async () => {
        const db = store();
        await ask(db);
        await claim(db);
        const mine = async (userId) => (await call(db, 'get', '/employees/my-shift-swaps', userId)).json.swaps.map((s) => [s.id, s.isMine]);
        expect(await mine(AMA)).toEqual([['sw1', true]]);
        expect(await mine(KOFI)).toEqual([['sw1', false]]);
        expect(await mine(ESI)).toEqual([]);
    });
});

describe('the manager decides', () => {
    const claimed = async () => { const db = store(); await ask(db); await claim(db); return db; };

    test('approval hands the shift over once', async () => {
        const db = await claimed();
        expect((await approve(db)).status).toBe('APPROVED');
        expect(db.shifts[0]).toEqual(expect.objectContaining({ employeeId: 'e-kofi', userId: KOFI }));
        await expect(approve(db)).rejects.toThrow('no longer pending');
    });

    test('an unclaimed swap cannot be approved', async () => {
        const db = store();
        await ask(db);
        await expect(approve(db)).rejects.toThrow('No employee has claimed');
    });

    test.each([
        ['has started', (db) => { db.shifts[0].startTime = new Date(Date.now() - 1000); }, 'SHIFT_STARTED'],
        ['is being worked', (db) => { db.shifts[0].status = 'CLOCKED_IN'; }, 'SHIFT_NOT_SCHEDULED'],
        ['was edited after the claim', (db) => { db.shifts[0].updatedAt = new Date(Date.now() + 1000); }, 'SHIFT_CHANGED'],
        ['now clashes for the colleague', (db) => { db.shifts.push(db.shift('s-new', 'e-kofi', 1, 2)); }, 'SHIFT_OVERLAP'],
    ])('a shift that %s is refused and stays where it was', async (_name, change, code) => {
        const db = await claimed();
        change(db);
        await expect(approve(db)).rejects.toMatchObject({ statusCode: 409, code });
        expect(db.shifts[0].employeeId).toBe('e-ama');
        expect(db.swaps[0].status).toBe('PENDING');
    });

    test('while a schedule is being changed the approval tries again, then says it is busy', async () => {
        const db = await claimed();
        const key = 'business_shift_schedule:e-kofi';
        db.held.set(key, Promise.resolve());
        await expect(approve(db)).rejects.toMatchObject({ statusCode: 409, code: 'SCHEDULE_BUSY' });
        db.held.set(key, Promise.resolve());
        setTimeout(() => db.held.delete(key), 5);
        expect((await approve(db)).status).toBe('APPROVED');
    });
});

test('a shift handed over after it was read cannot be clocked in by its former worker', async () => {
    const db = store();
    const service = new ShiftService(db.prisma);
    const run = db.prisma.$transaction;
    db.prisma.$transaction = (fn) => { db.shifts[0].employeeId = 'e-kofi'; return run(fn); };
    await expect(runWithBusinessRequestContext({ userId: AMA, businessProfileId: 'biz' }, () => service.clockIn('s-ama')))
        .rejects.toThrow('already resolved or clocked in');
    expect(db.shifts[0].status).toBe('SCHEDULED');
});
