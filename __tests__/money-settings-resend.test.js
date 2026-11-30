// =============================================================================
// A resent money-settings change lands once.
//
// PUT /api/admin/money-settings/:key had no idempotency and no check of what
// it replaced: a browser's automatic resend of a dropped request stored one
// save as two revisions. The admin portal sends no idempotency key, so the
// write now states which revision it replaces (expectedRevisionId: the
// setting's headRevisionId from GET /api/admin/money-settings, or the
// revisionId of the last save; null when there is none). Under a per-key
// lock the newest revision must still be that one; otherwise 409
// MONEY_SETTING_CHANGED_MEANWHILE and nothing is stored. A write that does
// not say is refused 428 before anything is stored.
//
// The controller and service run for real; Prisma is a stand-in that keeps
// revisions in memory and makes the advisory lock a real per-key lock, so
// two copies of one request can arrive together.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const controller = require('../controllers/adminMoneySettingsController');

const KEY = 'quoteTtl.payment_topup';

function store() {
    const rows = [];
    const locks = new Map();
    const lockQueries = [];
    let seq = 0;
    let clock = Date.parse('2026-11-30T10:00:00Z');
    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && 'lte' in v) return row[k] <= v.lte;
        return row[k] === v;
    });
    const ordered = (list, orderBy = []) => [...list].sort((a, b) => {
        for (const o of [].concat(orderBy)) {
            const [[k, dir]] = Object.entries(o);
            const c = a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0;
            if (c) return dir === 'desc' ? -c : c;
        }
        return 0;
    });
    const revisions = {
        findFirst: async ({ where, orderBy, select } = {}) => {
            const row = ordered(rows.filter((r) => matches(r, where)), orderBy)[0];
            if (!row) return null;
            return select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row };
        },
        findMany: async ({ where } = {}) => rows.filter((r) => matches(r, where)),
        create: async ({ data }) => {
            // Let a concurrent copy run in between, as a real database would.
            await new Promise((resolve) => setImmediate(resolve));
            clock += 1000;
            const row = { id: `rev-${++seq}`, createdAt: new Date(clock), ...data };
            rows.push(row);
            return { ...row };
        },
    };
    const base = {
        adminMoneySettingRevision: revisions,
        auditLog: { create: async ({ data }) => ({ id: `audit-${++seq}`, ...data }) },
        adminSettingsAuditLog: { create: async ({ data }) => ({ id: `log-${++seq}`, ...data }) },
        globalSettings: { findUnique: async () => null },
    };
    const prisma = {
        ...base,
        $transaction: async (fn) => {
            const held = [];
            const tx = {
                ...base,
                // pg_advisory_xact_lock: held until the transaction ends.
                $queryRawUnsafe: async (sql, name) => {
                    lockQueries.push({ sql, name });
                    while (locks.has(name)) await locks.get(name).promise;
                    let release;
                    const promise = new Promise((resolve) => { release = resolve; });
                    locks.set(name, { promise, release });
                    held.push(name);
                    return [{ locked: 1 }];
                },
            };
            try {
                return await fn(tx);
            } finally {
                for (const name of held) { const l = locks.get(name); locks.delete(name); l.release(); }
            }
        },
    };
    return { prisma, rows, lockQueries };
}

const reqOf = (prisma, body) => ({
    app: { get: (k) => (k === 'prisma' ? prisma : null) },
    user: { id: 42, username: 'finance' },
    ip: '10.0.0.1',
    params: { key: KEY },
    body: { ...body },
});
const resOf = () => ({
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
});
const put = async (prisma, body) => {
    const res = resOf();
    await controller.updateSetting(reqOf(prisma, body), res);
    return res;
};
const change = { value: 120, note: 'Longer quotes for slow networks' };

describe('a resent change', () => {
    test('the second copy of a save is refused and only one revision is stored', async () => {
        const { prisma, rows } = store();
        const first = await put(prisma, { ...change, expectedRevisionId: null });
        expect(first.statusCode).toBe(200);
        const resent = await put(prisma, { ...change, expectedRevisionId: null });
        expect(resent.statusCode).toBe(409);
        expect(resent.body).toEqual(expect.objectContaining({ success: false, code: 'MONEY_SETTING_CHANGED_MEANWHILE' }));
        expect(resent.body.detail).toEqual({ key: KEY, expectedRevisionId: null, currentRevisionId: first.body.data.revision.revisionId });
        expect(rows).toHaveLength(1);
    });

    test('two copies arriving together: one is stored, the other refused', async () => {
        const { prisma, rows, lockQueries } = store();
        const [a, b] = await Promise.all([
            put(prisma, { ...change, expectedRevisionId: null }),
            put(prisma, { ...change, expectedRevisionId: null }),
        ]);
        expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
        expect(rows).toHaveLength(1);
        expect(lockQueries.map((q) => q.name)).toEqual([`money-setting:${KEY}`, `money-setting:${KEY}`]);
    });

    test('the next change names the revision it replaces and is stored', async () => {
        const { prisma, rows } = store();
        const first = await put(prisma, { ...change, expectedRevisionId: null });
        const next = await put(prisma, { value: 150, note: 'Longer still', expectedRevisionId: first.body.data.revision.revisionId });
        expect(next.statusCode).toBe(200);
        expect(rows.map((r) => r.valueInt)).toEqual([120, 150]);
    });

    test('a change made meanwhile by someone else is not overwritten blind', async () => {
        const { prisma, rows } = store();
        const first = await put(prisma, { ...change, expectedRevisionId: null });
        await put(prisma, { value: 200, note: 'Another admin', expectedRevisionId: first.body.data.revision.revisionId });
        const stale = await put(prisma, { value: 90, note: 'Loaded before the other change', expectedRevisionId: first.body.data.revision.revisionId });
        expect(stale.statusCode).toBe(409);
        expect(rows.map((r) => r.valueInt)).toEqual([120, 200]);
    });

    test('a write that does not say what it replaces is refused 428, nothing stored', async () => {
        const { prisma, rows } = store();
        const res = await put(prisma, change);
        expect(res.statusCode).toBe(428);
        expect(res.body.code).toBe('MONEY_SETTING_EXPECTED_REVISION_REQUIRED');
        expect(rows).toHaveLength(0);
    });

    test('the snapshot gives each setting the revision a change replaces', async () => {
        const { prisma } = store();
        const first = await put(prisma, { ...change, expectedRevisionId: null });
        const res = resOf();
        await controller.getSettings(reqOf(prisma, {}), res);
        const byKey = Object.fromEntries(res.body.settings.map((s) => [s.key, s]));
        expect(byKey[KEY].headRevisionId).toBe(first.body.data.revision.revisionId);
        expect(byKey['quoteTtl.bucket_convert'].headRevisionId).toBeNull();
    });
});
