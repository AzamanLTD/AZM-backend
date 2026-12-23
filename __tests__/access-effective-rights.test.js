// The effective-rights resolver: pure functions, then the reader on a stub.
const { normalizePermissions, EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');
const { BUILT_IN_ROLE_BY_KEY } = require('../config/builtInRoles');
const {
    assignmentKeys, employeeRights, collaboratorRights, resolveEffectiveAccess, etagOf,
} = require('../services/access/effectiveRights');

const ENUM_ROLES = ['MANAGER', 'SUPERVISOR', 'STAFF', 'DRIVER', 'HOUSEKEEPER', 'WAITER', 'CHEF', 'CASHIER', 'RECEPTIONIST', 'CONCIERGE', 'SECURITY'];
const NOW = new Date('2026-12-13T12:00:00Z');
const role = (key, extra = {}) => ({ id: `role-${key}`, key, label: key, permissions: [...BUILT_IN_ROLE_BY_KEY[key].permissions], limits: {}, archivedAt: null, ...extra });
const employee = (over = {}) => ({ id: 'e1', businessProfileId: 'biz-a', role: 'STAFF', permissions: [], roleAssignments: [], ...over });

describe('a person with no assignments holds exactly their stored set', () => {
    test.each(ENUM_ROLES)('%s seeded from the template: same keys as the old resolver', (r) => {
        const stored = [...EMPLOYEE_ROLE_TEMPLATES[r].permissions];
        const rights = employeeRights(employee({ role: r, permissions: stored }), NOW);
        expect([...rights.base.business].sort()).toEqual([...normalizePermissions(stored)].sort());
        expect(rights.outletIds).toBeNull();
        expect(rights.source).toBe('stored');
    });

    test('legacy snake_case, unknown keys, an empty set and the wildcard behave like the old normalisation', () => {
        const cases = [
            ['manage_employees', 'view_finance'],
            ['shifts.view', 'some_unknown_permission'],
            [],
            ['*'],
            ['team_access.manage', 'manage_operations'],
        ];
        for (const stored of cases) {
            const rights = employeeRights(employee({ permissions: stored }), NOW);
            expect([...rights.base.business].sort()).toEqual([...normalizePermissions(stored)].sort());
        }
    });

    test('random stored sets: the new base set always equals normalizePermissions(stored)', () => {
        const pool = ['shifts.view', 'orders.view', 'finance.view', 'storefront.manage', 'manage_shifts', 'view_ledger', 'made.up', 'hotel.rooms.view', '*'];
        let seed = 7;
        const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
        for (let i = 0; i < 200; i += 1) {
            const stored = pool.filter(() => next() % 3 === 0);
            const rights = employeeRights(employee({ permissions: stored }), NOW);
            expect([...rights.base.business].sort()).toEqual([...normalizePermissions(stored)].sort());
        }
    });

    test('implied keys are added to the expanded set only', () => {
        const rights = employeeRights(employee({ permissions: ['storefront.manage'] }), NOW);
        expect(rights.base.business).toEqual(['storefront.manage']);
        expect(rights.expanded.business).toEqual(expect.arrayContaining(['storefront.manage', 'studio.design.publish']));
    });
});

describe('assignments', () => {
    test('role keys plus grants minus revokes', () => {
        const keys = assignmentKeys({
            role: { permissions: ['shifts.view', 'orders.view'] },
            grants: ['finance.view'],
            revokes: ['orders.view'],
        });
        expect(keys.sort()).toEqual(['finance.view', 'shifts.view']);
    });

    test('a backfilled assignment reproduces the stored set exactly (grants = stored - template, revokes = template - stored)', () => {
        const template = EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions;
        const stored = [...template.filter((k) => k !== 'orders.manage'), 'finance.view'];
        const grants = stored.filter((k) => !template.includes(k));
        const revokes = template.filter((k) => !stored.includes(k));
        const rights = employeeRights(employee({
            role: 'WAITER', permissions: stored,
            roleAssignments: [{ locationId: null, businessProfileId: 'biz-a', role: role('WAITER'), grants, revokes, limits: {} }],
        }), NOW);
        expect([...rights.base.business].sort()).toEqual([...normalizePermissions(stored)].sort());
        expect(rights.source).toBe('assignments');
    });

    test('an outlet assignment limits the person to that outlet and gives nothing business-wide', () => {
        const rights = employeeRights(employee({
            roleAssignments: [{ locationId: 'loc-1', businessProfileId: 'biz-a', role: role('CASHIER'), grants: [], revokes: [], limits: {} }],
        }), NOW);
        expect(rights.outletIds).toEqual(['loc-1']);
        expect(rights.expanded.business).toEqual([]);
        expect(rights.expanded.outlets['loc-1']).toContain('orders.manage');
    });

    test('two outlets with different roles stay separate; whole-business rights add to every outlet', () => {
        const rights = employeeRights(employee({
            roleAssignments: [
                { locationId: 'loc-1', businessProfileId: 'biz-a', role: role('MANAGER'), grants: [], revokes: [], limits: {} },
                { locationId: 'loc-2', businessProfileId: 'biz-a', role: role('CASHIER'), grants: [], revokes: [], limits: {} },
                { locationId: null, businessProfileId: 'biz-a', role: role('STAFF'), grants: [], revokes: [], limits: {} },
            ],
        }), NOW);
        expect(rights.outletIds).toBeNull();
        expect(rights.expanded.outlets['loc-1']).toContain('employees.create');
        expect(rights.expanded.outlets['loc-2']).not.toContain('employees.create');
        expect(rights.expanded.outlets['loc-2']).toContain('shifts.view');
        expect(rights.expanded.business).not.toContain('employees.create');
    });

    test('expired, not-yet-started, archived-role and other-business assignments hold nothing', () => {
        const base = { locationId: null, businessProfileId: 'biz-a', grants: [], revokes: [], limits: {} };
        const rights = employeeRights(employee({
            permissions: ['shifts.view'],
            roleAssignments: [
                { ...base, role: role('MANAGER'), expiresAt: new Date('2026-12-01T00:00:00Z') },
                { ...base, role: role('MANAGER'), startsAt: new Date('2027-01-01T00:00:00Z') },
                { ...base, role: role('MANAGER', { archivedAt: new Date('2026-11-01T00:00:00Z') }) },
                { ...base, role: role('MANAGER'), businessProfileId: 'biz-other' },
            ],
        }), NOW);
        // None is live, so the person falls back to their stored set.
        expect(rights.source).toBe('stored');
        expect(rights.base.business).toEqual(['shifts.view']);
    });

    test('limits: the more generous of two numbers, from role and assignment', () => {
        const rights = employeeRights(employee({
            roleAssignments: [
                { locationId: null, businessProfileId: 'biz-a', role: role('CASHIER', { limits: { 'orders.refund': { maxAmountMinor: 5000, currency: 'GHS' } } }), grants: [], revokes: [], limits: { 'orders.discount': { maxPercent: 10 } } },
                { locationId: 'loc-1', businessProfileId: 'biz-a', role: role('STAFF'), grants: [], revokes: [], limits: { 'orders.refund': { maxAmountMinor: 20000 } } },
            ],
        }), NOW);
        expect(rights.limits['orders.refund']).toEqual({ maxAmountMinor: 20000, currency: 'GHS' });
        expect(rights.limits['orders.discount']).toEqual({ maxPercent: 10 });
    });
});

describe('collaborators', () => {
    test('a designer collaboration holds only the designer keys, business-wide when no outlets are named', () => {
        const rights = collaboratorRights({ role: role('DESIGNER'), locationIds: [] });
        expect(rights.expanded.business.sort()).toEqual([...BUILT_IN_ROLE_BY_KEY.DESIGNER.permissions].sort());
        expect(rights.outletIds).toBeNull();
    });

    test('named outlets limit the collaboration to them', () => {
        const rights = collaboratorRights({ role: role('DESIGNER'), locationIds: ['loc-1'] });
        expect(rights.outletIds).toEqual(['loc-1']);
        expect(rights.expanded.business).toEqual([]);
    });
});

// ── The reader on a stub ────────────────────────────────────────────────────
function stubPrisma({ owned = [], employments = [], collabs = [], profiles = [] } = {}) {
    return {
        businessProfile: {
            findMany: jest.fn(async ({ where }) => (where.userId !== undefined ? owned : profiles.filter((p) => where.id.in.includes(p.id)))),
        },
        businessEmployee: { findMany: jest.fn(async () => employments) },
        businessCollaborator: { findMany: jest.fn(async () => collabs) },
    };
}

describe('resolveEffectiveAccess', () => {
    const bizA = { id: 'biz-a', businessName: 'Alpha', accessEpoch: 3 };
    const bizB = { id: 'biz-b', businessName: 'Beta', accessEpoch: 4 };
    const bizC = { id: 'biz-c', businessName: 'Gamma', accessEpoch: 5 };

    test('owner first, then employment, then collaboration; one entry per business; version sums the epochs', async () => {
        const prisma = stubPrisma({
            owned: [bizA],
            employments: [
                { id: 'e1', role: 'CASHIER', permissions: ['orders.view'], businessProfileId: 'biz-b', businessProfile: bizB, roleAssignments: [] },
                { id: 'e2', role: 'STAFF', permissions: [], businessProfileId: 'biz-a', businessProfile: bizA, roleAssignments: [] },
            ],
            collabs: [{ businessProfileId: 'biz-c', userId: 7, status: 'ACTIVE', locationIds: [], role: role('DESIGNER'), expiresAt: new Date('2027-01-01T00:00:00Z') }],
            profiles: [bizC],
        });
        const out = await resolveEffectiveAccess(prisma, 7, { now: NOW });
        expect(out.businesses.map((b) => [b.businessId, b.kind])).toEqual([['biz-a', 'owner'], ['biz-b', 'employee'], ['biz-c', 'collaborator']]);
        expect(out.businesses[0]).toMatchObject({ isOwner: true, business: ['*'], outletIds: null });
        expect(out.businesses[1]).toMatchObject({ isOwner: false, business: ['orders.view'], name: 'Beta' });
        expect(out.businesses[2].expiresAt).toBe('2027-01-01T00:00:00.000Z');
        expect(out.version).toBe(12);
        expect(out.user).toEqual({ id: 7 });
    });

    test('an expired, revoked-role or archived-role collaboration is not listed', async () => {
        const prisma = stubPrisma({
            collabs: [
                { businessProfileId: 'biz-c', userId: 7, status: 'ACTIVE', locationIds: [], role: role('DESIGNER'), expiresAt: new Date('2026-12-01T00:00:00Z') },
                { businessProfileId: 'biz-b', userId: 7, status: 'ACTIVE', locationIds: [], role: role('DESIGNER', { archivedAt: new Date('2026-11-01T00:00:00Z') }) },
            ],
            profiles: [bizB, bizC],
        });
        const out = await resolveEffectiveAccess(prisma, 7, { now: NOW });
        expect(out.businesses).toEqual([]);
    });

    test('a business filter is passed to every read', async () => {
        const prisma = stubPrisma({ owned: [bizA] });
        await resolveEffectiveAccess(prisma, 7, { businessId: 'biz-a', now: NOW });
        expect(prisma.businessProfile.findMany.mock.calls[0][0].where).toEqual({ userId: 7, id: 'biz-a' });
        expect(prisma.businessEmployee.findMany.mock.calls[0][0].where).toMatchObject({ userId: 7, status: 'ACTIVE', businessProfileId: 'biz-a' });
        expect(prisma.businessCollaborator.findMany.mock.calls[0][0].where).toMatchObject({ userId: 7, businessProfileId: 'biz-a' });
    });

    test('the ETag changes when the access changes and not otherwise', async () => {
        const one = await resolveEffectiveAccess(stubPrisma({ owned: [bizA] }), 7, { now: NOW });
        const same = await resolveEffectiveAccess(stubPrisma({ owned: [bizA] }), 7, { now: NOW });
        const bumped = await resolveEffectiveAccess(stubPrisma({ owned: [{ ...bizA, accessEpoch: 4 }] }), 7, { now: NOW });
        expect(etagOf(one)).toBe(etagOf(same));
        expect(etagOf(one)).not.toBe(etagOf(bumped));
    });
});
