// =============================================================================
// infra/scripts/backfill-customer-messages-right.js — the one-off grant of
// 'customers.messages' to staff who answer customer chats today, so nobody
// loses them when the right starts being checked. Runs once (an AuditLog
// marker); never touches '*' rows or someone who already holds it.
// =============================================================================

const { planBackfill, applyBackfill, RIGHT, MARKER } = require('../infra/scripts/backfill-customer-messages-right');

function fakeDb({ employees, answeredIds = [], marker = null }) {
    const rows = employees.map((e) => ({ ...e, permissions: [...e.permissions] }));
    const audit = marker ? [{ ...MARKER, id: 'a0', createdAt: new Date('2026-11-01T00:00:00Z') }] : [];
    const match = (e, where) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && Array.isArray(v.in)) return v.in.includes(e[k]);
        return e[k] === v;
    });
    const db = {
        rows,
        audit,
        auditLog: {
            findFirst: jest.fn(async ({ where }) => audit.find((a) => Object.entries(where).every(([k, v]) => a[k] === v)) || null),
            create: jest.fn(async ({ data }) => { audit.push({ id: `a${audit.length + 1}`, createdAt: new Date(), ...data }); }),
        },
        businessEmployee: {
            findMany: jest.fn(async ({ where }) => rows.filter((e) => match(e, where))),
            update: jest.fn(async ({ where, data }) => {
                const e = rows.find((r) => r.id === where.id);
                if (data.permissions && data.permissions.push) e.permissions.push(data.permissions.push);
                return e;
            }),
        },
        $queryRaw: jest.fn(async () => answeredIds.map((id) => ({ id }))),
    };
    db.$transaction = jest.fn(async (fn) => fn(db));
    return db;
}

const EMPLOYEES = [
    { id: 'mgr', userId: 1, businessProfileId: 'bp', role: 'MANAGER', status: 'ACTIVE', permissions: ['orders.view'] },
    { id: 'desk', userId: 2, businessProfileId: 'bp', role: 'RECEPTIONIST', status: 'ACTIVE', permissions: [] },
    { id: 'chef', userId: 3, businessProfileId: 'bp', role: 'CHEF', status: 'ACTIVE', permissions: ['restaurant.kitchen.view'] },
    { id: 'waiter-answers', userId: 4, businessProfileId: 'bp', role: 'WAITER', status: 'ACTIVE', permissions: ['orders.view'] },
    { id: 'has-it', userId: 5, businessProfileId: 'bp', role: 'MANAGER', status: 'ACTIVE', permissions: [RIGHT] },
    { id: 'star', userId: 6, businessProfileId: 'bp', role: 'MANAGER', status: 'ACTIVE', permissions: ['*'] },
    { id: 'gone', userId: 7, businessProfileId: 'bp', role: 'MANAGER', status: 'SUSPENDED', permissions: [] },
];

test('the plan: chat roles and anyone who answers chats; not *, not twice, not inactive', async () => {
    const db = fakeDb({ employees: EMPLOYEES, answeredIds: ['waiter-answers'] });
    const plan = await planBackfill(db);
    expect(plan.map((e) => [e.id, e.why]).sort()).toEqual([
        ['desk', 'role'], ['mgr', 'role'], ['waiter-answers', 'answers'],
    ]);
});

test('apply grants once and leaves the marker; a second run does nothing', async () => {
    const db = fakeDb({ employees: EMPLOYEES, answeredIds: ['waiter-answers'] });
    const first = await applyBackfill(db);
    expect(first.applied).toBe(true);
    expect(first.granted.sort()).toEqual(['desk', 'mgr', 'waiter-answers']);
    expect(db.rows.find((e) => e.id === 'mgr').permissions).toEqual(['orders.view', RIGHT]);
    expect(db.rows.find((e) => e.id === 'chef').permissions).toEqual(['restaurant.kitchen.view']);
    expect(db.audit).toHaveLength(1);

    // The owner takes it from the manager afterwards; a re-run must not give it back.
    db.rows.find((e) => e.id === 'mgr').permissions = ['orders.view'];
    const second = await applyBackfill(db);
    expect(second.applied).toBe(false);
    expect(db.rows.find((e) => e.id === 'mgr').permissions).toEqual(['orders.view']);
});

test('the retired Manage portal access key grants nothing and is not a catalog key', () => {
    const { normalizePermissions, ALL_KEYS } = require('../config/permissionTemplates');
    expect(ALL_KEYS).not.toContain('team_access.manage');
    expect(normalizePermissions(['team_access.manage', 'orders.view'])).toEqual(['orders.view']);
});
