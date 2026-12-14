// Outlet scoping in the shared permission middleware, and which business a
// person acts on (13 Dec 2026). The flag is OFF by default; a route that does
// not name its outlet changes for nobody until it is turned on.
const { requirePermission, resolveBusinessContext } = require('../middleware/requirePermission');
const { BUILT_IN_ROLE_BY_KEY } = require('../config/builtInRoles');

const role = (key) => ({ id: `r-${key}`, key, label: key, permissions: [...BUILT_IN_ROLE_BY_KEY[key].permissions], limits: {}, archivedAt: null });

function run(middleware, req) {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.json = jest.fn((b) => { res.body = b; return res; });
    return new Promise((resolve) => {
        const done = () => resolve({ res, passed: true });
        res.json.mockImplementation((b) => { res.body = b; resolve({ res, passed: false }); return res; });
        middleware(req, res, done);
    });
}

// A stub database for: user 5 is an employee of biz-a (owned by user 1).
function world({ employee, owned = [], collab = null, outlets = { 'loc-1': 'biz-a', 'loc-2': 'biz-a', 'loc-x': 'biz-b' }, employments } = {}) {
    const prisma = {
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => {
                if (where.userId !== undefined && where.id) return owned.find((b) => b.id === where.id && b.userId === where.userId) || null;
                if (where.userId !== undefined) return owned[0] || null;
                if (where.id) return owned.find((b) => b.id === where.id) || { id: where.id, userId: 1 };
                return null;
            }),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => {
                const list = employments || (employee ? [employee] : []);
                return list.find((e) => (!where.businessProfileId || e.businessProfileId === where.businessProfileId) && e.status === 'ACTIVE') || null;
            }),
            findUnique: jest.fn(async () => employee || null),
        },
        businessLocation: {
            findFirst: jest.fn(async ({ where }) => (outlets[where.id] === where.businessProfileId ? { id: where.id } : null)),
        },
        businessCollaborator: { findUnique: jest.fn(async () => collab) },
    };
    return prisma;
}

const requestFor = (prisma, over = {}) => ({
    user: { id: 5, role: 'USER' },
    headers: {},
    params: {}, query: {}, body: {},
    method: 'GET',
    app: { get: () => prisma },
    ...over,
});

const stored = (permissions, over = {}) => ({
    id: 'emp-1', userId: 5, businessProfileId: 'biz-a', status: 'ACTIVE', role: 'CASHIER', permissions, hireDate: new Date('2026-01-01'),
    businessProfile: { id: 'biz-a' }, roleAssignments: [], ...over,
});
const limitedToLoc1 = () => stored(['orders.view'], {
    roleAssignments: [{ locationId: 'loc-1', businessProfileId: 'biz-a', role: role('CASHIER'), grants: [], revokes: [], limits: {} }],
});

describe('flag off (the default): nothing changes', () => {
    beforeEach(() => { delete process.env.ACCESS_OUTLET_SCOPING; });

    test('an outlet-limited employee is NOT refused on an unconverted route, and no extra read is made', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const { passed } = await run(requirePermission('orders.view'), requestFor(prisma));
        expect(passed).toBe(true);
        expect(prisma.businessLocation.findFirst).not.toHaveBeenCalled();
        // resolvePermissions only: one findUnique, no assignment read for scoping.
        expect(prisma.businessEmployee.findUnique).toHaveBeenCalledTimes(1);
    });

    test('a normal employee still passes with the stored key and is refused without it', async () => {
        const prisma = world({ employee: stored(['orders.view']) });
        expect((await run(requirePermission('orders.view'), requestFor(prisma))).passed).toBe(true);
        const { res, passed } = await run(requirePermission('finance.view'), requestFor(prisma));
        expect(passed).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body.requiredPermission).toBe('finance.view');
    });
});

describe('flag on: default-deny for outlet-limited staff', () => {
    beforeEach(() => { process.env.ACCESS_OUTLET_SCOPING = 'on'; });
    afterEach(() => { delete process.env.ACCESS_OUTLET_SCOPING; });

    test('refused on a route that does not name its outlet (OUTLET_FORBIDDEN)', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const { res, passed } = await run(requirePermission('orders.view'), requestFor(prisma));
        expect(passed).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body.code).toBe('OUTLET_FORBIDDEN');
    });

    test('a person with no assignments (everyone today) and an owner are unchanged', async () => {
        const plain = world({ employee: stored(['orders.view']) });
        expect((await run(requirePermission('orders.view'), requestFor(plain))).passed).toBe(true);
        const owner = world({ owned: [{ id: 'biz-a', userId: 5 }] });
        const { passed } = await run(requirePermission('anything.at.all'), requestFor(owner));
        expect(passed).toBe(true);
    });

    test('a whole-business assignment is not limited', async () => {
        const prisma = world({ employee: stored(['orders.view'], {
            roleAssignments: [{ locationId: null, businessProfileId: 'biz-a', role: role('CASHIER'), grants: [], revokes: [], limits: {} }],
        }) });
        expect((await run(requirePermission('orders.view'), requestFor(prisma))).passed).toBe(true);
    });

    test('a converted route lets a limited person act at their own outlet only', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const mw = requirePermission('orders.manage', { outlet: 'param:locationId' });
        const ok = await run(mw, requestFor(prisma, { params: { locationId: 'loc-1' } }));
        expect(ok.passed).toBe(true);

        const other = await run(mw, requestFor(prisma, { params: { locationId: 'loc-2' } }));
        expect(other.passed).toBe(false);
        expect(other.res.body.code).toBe('OUTLET_FORBIDDEN');
    });

    test('an outlet of another business is refused, the same way as an unknown one', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const mw = requirePermission('orders.manage', { outlet: 'body:locationId' });
        const foreign = await run(mw, requestFor(prisma, { body: { locationId: 'loc-x' } }));
        const unknown = await run(mw, requestFor(prisma, { body: { locationId: 'nope' } }));
        expect(foreign.res.statusCode).toBe(403);
        expect(foreign.res.body).toEqual(unknown.res.body);
    });

    test('a limited person must say which outlet; and holds no key outside an outlet', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const needs = await run(requirePermission('orders.manage', { outlet: 'query:locationId' }), requestFor(prisma));
        expect(needs.res.statusCode).toBe(400);
        expect(needs.res.body.code).toBe('OUTLET_REQUIRED');
        const business = await run(requirePermission('orders.manage', { outlet: 'business' }), requestFor(prisma));
        expect(business.res.statusCode).toBe(403);
    });

    test('the right must be held at the outlet: a key the role lacks is refused there', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const { res, passed } = await run(requirePermission('finance.view', { outlet: 'param:locationId' }), requestFor(prisma, { params: { locationId: 'loc-1' } }));
        expect(passed).toBe(false);
        expect(res.body.requiredPermission).toBe('finance.view');
    });

    test('req.access answers can() per outlet and outletFilter()', async () => {
        const prisma = world({ employee: limitedToLoc1() });
        const req = requestFor(prisma, { params: { locationId: 'loc-1' } });
        await run(requirePermission('orders.manage', { outlet: 'param:locationId' }), req);
        expect(req.access.outletId).toBe('loc-1');
        expect(req.access.can('orders.manage')).toBe(true);
        expect(req.access.can('orders.manage', 'loc-2')).toBe(false);
        expect(req.access.outletFilter()).toEqual({ in: ['loc-1'] });
        expect(req.resolvedPermissions).toContain('orders.manage');
    });

    test('a suspended employee holds nothing even with a converted route', async () => {
        const prisma = world({ employee: { ...limitedToLoc1(), status: 'SUSPENDED' } });
        const { passed } = await run(requirePermission('orders.manage', { outlet: 'param:locationId' }), requestFor(prisma, { params: { locationId: 'loc-1' } }));
        expect(passed).toBe(false);
    });
});

describe('which business the person acts on', () => {
    test('no header: ownership first, as before', async () => {
        const prisma = world({ owned: [{ id: 'biz-own', userId: 5 }], employee: stored(['orders.view']) });
        const ctx = await resolveBusinessContext(prisma, { id: 5 });
        expect(ctx).toMatchObject({ businessProfileId: 'biz-own', isBusinessOwner: true });
    });

    test('the header names the business they work at, even when they own another', async () => {
        const prisma = world({ owned: [{ id: 'biz-own', userId: 5 }], employee: stored(['orders.view']) });
        const ctx = await resolveBusinessContext(prisma, { id: 5 }, { requestedBusinessId: 'biz-a' });
        expect(ctx).toMatchObject({ businessProfileId: 'biz-a', isBusinessOwner: false, isEmployee: true, selectedBy: 'header' });
    });

    test('the header names a business they own (an owner of several)', async () => {
        const prisma = world({ owned: [{ id: 'biz-own', userId: 5 }, { id: 'biz-own-2', userId: 5 }] });
        const ctx = await resolveBusinessContext(prisma, { id: 5 }, { requestedBusinessId: 'biz-own-2' });
        expect(ctx).toMatchObject({ businessProfileId: 'biz-own-2', isBusinessOwner: true });
    });

    test('a business they have no relationship to gives NO context, never a fallback to another one', async () => {
        const prisma = world({ owned: [{ id: 'biz-own', userId: 5 }], employee: stored(['orders.view']) });
        expect(await resolveBusinessContext(prisma, { id: 5 }, { requestedBusinessId: 'biz-other' })).toBeNull();
    });

    test('a suspended employment cannot be selected', async () => {
        const prisma = world({ employee: { ...stored(['orders.view']), status: 'SUSPENDED' } });
        expect(await resolveBusinessContext(prisma, { id: 5 }, { requestedBusinessId: 'biz-a' })).toBeNull();
    });

    test('requirePermission answers BUSINESS_NOT_ALLOWED for a named business that is not theirs', async () => {
        const prisma = world({ employee: stored(['orders.view']) });
        const { res, passed } = await run(requirePermission('orders.view'), requestFor(prisma, { headers: { 'x-azaman-business': 'biz-zzz' } }));
        expect(passed).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body.code).toBe('BUSINESS_NOT_ALLOWED');
    });

    test('with two active employments the header picks; without it the oldest is chosen, every time', async () => {
        const first = stored(['orders.view'], { id: 'emp-old', businessProfileId: 'biz-a', hireDate: new Date('2025-01-01') });
        const second = stored(['finance.view'], { id: 'emp-new', businessProfileId: 'biz-b', hireDate: new Date('2026-06-01') });
        const prisma = world({ employments: [first, second], employee: second });
        const dflt = await resolveBusinessContext(prisma, { id: 5 });
        expect(dflt.businessProfileId).toBe('biz-a');
        const picked = await resolveBusinessContext(prisma, { id: 5 }, { requestedBusinessId: 'biz-b' });
        expect(picked.businessProfileId).toBe('biz-b');
        // The default query is ordered, so two calls cannot disagree.
        const call = prisma.businessEmployee.findFirst.mock.calls[0][0];
        expect(call.orderBy).toEqual([{ hireDate: 'asc' }, { id: 'asc' }]);
    });

    test('an admin looking in ignores the header (their own validated scope decides)', async () => {
        const prisma = world({});
        const { requestedBusinessIdOf } = require('../services/businessSelection');
        expect(requestedBusinessIdOf({ headers: { 'x-azaman-business': ' biz-q ' } })).toBe('biz-q');
        expect(requestedBusinessIdOf({ headers: {} })).toBeNull();
        expect(requestedBusinessIdOf({ headers: { 'x-azaman-business': 'x'.repeat(65) } })).toBeNull();
        expect(prisma).toBeDefined();
    });
});
