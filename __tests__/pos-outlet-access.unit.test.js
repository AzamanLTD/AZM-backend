'use strict';

const till = require('../services/businessOS/tillAccess');
const { resolveBusinessActor } = require('../services/businessActor');
const { resolveOutletScope } = require('../services/access/outletScope');

const shop = { id: 'shop', userId: 12, category: 'RETAIL' };
const user = { id: 20 };
const grant = (locationId, permission) => ({
    locationId, businessProfileId: shop.id, role: { businessProfileId: shop.id, permissions: [permission] },
});

function fixture() {
    const employee = {
        id: 'employee', status: 'ACTIVE', businessProfileId: shop.id, businessProfile: shop, permissions: [],
        roleAssignments: [grant('one', 'orders.manage'), grant('two', 'orders.refund')],
    };
    const active = [{ id: 'one', label: 'Accra' }, { id: 'two', label: 'Tema' }];
    const db = {
        businessProfile: { findUnique: async () => shop, findFirst: async ({ where }) => where.id === shop.id ? shop : null },
        businessEmployee: { findFirst: async () => employee, findUnique: async () => employee },
        businessLocation: {
            findMany: async () => active,
            findFirst: async ({ where }) => active.find(row => where.id === row.id || where.id.in?.includes(row.id)),
        },
    };
    const scope = () => resolveOutletScope(db, { businessProfileId: shop.id, userId: user.id, strictAssignments: true });
    return { db, employee, active, scope };
}

test('a branch assignment opens the staff profile and till without granting general order access', async () => {
    const { db } = fixture();
    const profile = await resolveBusinessActor(db, user, { forStaffProfile: true });
    expect(profile).toMatchObject({ canUseTill: true, permissions: [], isOwner: false });
    expect(await resolveBusinessActor(db, user)).toBeNull();
    expect(await resolveBusinessActor(db, user, { forStaffProfile: true, anyOf: ['orders.manage'] })).toBeNull();
});

test('an unrelated whole-business role never broadens the branch picker', async () => {
    const { db, employee, scope } = fixture();
    employee.roleAssignments.push(grant(null, 'shifts.view'));
    const access = await scope();
    expect(access.limited).toBe(false);
    expect(await till.listBranches({ access }, db, shop.id)).toEqual({
        branchRequired: true, branches: [{ id: 'one', label: 'Accra' }],
    });
    expect(await till.sale.outlet({ body: { locationId: 'one' } }, access)).toBe('one');
    expect(access.can('orders.manage', null)).toBe(false);
});

test('a revoked shift cannot use a stale middleware grant or fall back to stored access', async () => {
    const { db, employee, scope } = fixture();
    employee.permissions = ['orders.manage'];
    const req = { user, businessProfileId: shop.id, businessContext: { isEmployee: true }, access: await scope() };
    const check = till.guard(req, 'orders.manage');
    await expect(check(db, 'one')).resolves.toBeUndefined();
    await expect(check(db, 'two')).rejects.toMatchObject({ code: 'OUTLET_FORBIDDEN' });
    await expect(check(db, null)).rejects.toMatchObject({ code: 'OUTLET_FORBIDDEN' });
    employee.roleAssignments[0].expiresAt = new Date(0);
    await expect(check(db, 'one')).rejects.toMatchObject({ code: 'OUTLET_FORBIDDEN' });
    expect(await till.canUseTill(db, user.id, shop.id)).toBe(false);
});

test('a sale locks the employee and outlet grants before writing and refuses a changed shift', async () => {
    const { db, employee, scope } = fixture();
    const req = {
        user, businessProfileId: shop.id, businessContext: { businessProfileId: shop.id, isEmployee: true },
        access: await scope(), method: 'POST',
    };
    const check = till.guard(req, 'orders.manage');
    const queries = [];
    db.$queryRaw = async strings => {
        const sql = strings.join('?');
        queries.push(sql);
        if (sql.includes('FROM "BusinessProfile"')) return [shop];
        if (sql.includes('FROM "BusinessEmployee"')) return [employee];
        if (sql.includes('FROM "BusinessLocation"')) return [{ id: 'one' }];
        if (sql.includes('FROM "EmployeeRoleAssignment"')) return [];
        throw new Error('Unexpected query');
    };
    await expect(check(db, 'one', true)).resolves.toBeUndefined();
    expect(queries.map(sql => /FROM "([^"]+)"/.exec(sql)[1])).toEqual([
        'BusinessProfile', 'BusinessEmployee', 'EmployeeRoleAssignment', 'BusinessLocation',
    ]);
    expect(queries[1]).toContain('FOR UPDATE');
    expect(queries[2]).toContain('FOR SHARE OF a, r');
    employee.roleAssignments[0].locationId = 'two';
    await expect(check(db, 'one', true)).rejects.toMatchObject({ code: 'OUTLET_FORBIDDEN' });
});

test('a closed outlet is not a selling location, while a business-wide worker can still use a branchless till', async () => {
    const { db, employee, active, scope } = fixture();
    active.splice(0);
    expect(await till.canUseTill(db, user.id, shop.id)).toBe(false);
    employee.roleAssignments = [];
    employee.permissions = ['orders.manage'];
    expect(await till.canUseTill(db, user.id, shop.id)).toBe(true);
    expect(await till.listBranches({ access: await scope() }, db, shop.id)).toEqual({ branchRequired: false, branches: [] });
});

test.each([[['one']], [{ in: ['one'] }], [' one'], ['one\0'], ['x'.repeat(65)]])(
    'a noncanonical branch value cannot be interpreted as a location filter: %j', value => {
        expect(() => till.branchId(value)).toThrow('Choose a valid branch.');
    },
);
