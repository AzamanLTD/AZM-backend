// The read-only old-versus-new comparison.
const fs = require('fs');
const { compareEmployee, runParity, parseArgs } = require('../scripts/access-parity-report');
const { employeeRights } = require('../services/access/effectiveRights');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');
const { BUILT_IN_ROLE_BY_KEY } = require('../config/builtInRoles');

const emp = (over = {}) => ({ id: 'e1', userId: 5, businessProfileId: 'biz-a', role: 'STAFF', status: 'ACTIVE', permissions: [], roleAssignments: [], ...over });

describe('compareEmployee', () => {
    test('same keys is a MATCH', () => {
        const rights = employeeRights(emp({ permissions: ['shifts.view', 'orders.view'] }));
        expect(compareEmployee(['orders.view', 'shifts.view'], rights).status).toBe('MATCH');
    });

    test('a difference is a MISMATCH and says which way', () => {
        const rights = employeeRights(emp({
            permissions: ['shifts.view'],
            roleAssignments: [{ locationId: null, businessProfileId: 'biz-a', role: { key: 'STAFF', label: 'Staff', permissions: ['shifts.view', 'orders.view'], limits: {}, archivedAt: null }, grants: [], revokes: [], limits: {} }],
        }));
        const out = compareEmployee(['shifts.view'], rights);
        expect(out.status).toBe('MISMATCH');
        expect(out.extra).toEqual(['orders.view']);
        expect(out.missing).toEqual([]);
    });

    test('an outlet-limited person is reported as such, not as a mismatch', () => {
        const rights = employeeRights(emp({
            permissions: ['orders.view'],
            roleAssignments: [{ locationId: 'loc-1', businessProfileId: 'biz-a', role: { key: 'CASHIER', label: 'Cashier', permissions: ['orders.view'], limits: {}, archivedAt: null }, grants: [], revokes: [], limits: {} }],
        }));
        const out = compareEmployee(['orders.view'], rights);
        expect(out.status).toBe('OUTLET_LIMITED');
        expect(out.outletKeys).toEqual(['orders.view']);
    });

    test('the wildcard matches the wildcard only', () => {
        expect(compareEmployee(['*'], employeeRights(emp({ permissions: ['*'] }))).status).toBe('MATCH');
        expect(compareEmployee(['shifts.view'], employeeRights(emp({ permissions: ['*'] }))).status).toBe('MISMATCH');
    });
});

describe('runParity on a stub database (reads only)', () => {
    function db(employees) {
        const reads = [];
        const client = {
            reads,
            businessProfile: { findFirst: jest.fn(async () => ({ userId: 999 })) },
            businessEmployee: {
                findMany: jest.fn(async ({ cursor }) => {
                    reads.push('employee.findMany');
                    const from = cursor ? employees.findIndex((e) => e.id === cursor.id) + 1 : 0;
                    return employees.slice(from, from + 2);
                }),
                findUnique: jest.fn(async ({ where }) => {
                    const e = employees.find((x) => x.userId === where.businessProfileId_userId.userId);
                    return e ? { permissions: e.permissions, status: e.status, role: e.role } : null;
                }),
            },
        };
        return client;
    }

    test('walks every employee in batches and reports only what differs', async () => {
        const seeded = (id, userId, role) => emp({ id, userId, role, permissions: [...EMPLOYEE_ROLE_TEMPLATES[role].permissions] });
        const employees = [
            seeded('e1', 1, 'WAITER'), seeded('e2', 2, 'CHEF'), seeded('e3', 3, 'MANAGER'),
            emp({ id: 'e4', userId: 4, permissions: ['shifts.view', 'made.up.key'] }),
            emp({
                id: 'e5', userId: 5, permissions: ['orders.view'],
                roleAssignments: [{ locationId: 'loc-1', businessProfileId: 'biz-a', role: { ...BUILT_IN_ROLE_BY_KEY.CASHIER, permissions: ['orders.view'], limits: {} }, grants: [], revokes: [], limits: {} }],
            }),
        ];
        const client = db(employees);
        const { summary, rows } = await runParity(client, { batch: 2 });
        expect(summary).toMatchObject({ employees: 5, MATCH: 4, MISMATCH: 0, OUTLET_LIMITED: 1, unknownKeyEmployees: 1 });
        expect(client.reads.length).toBeGreaterThanOrEqual(3);
        expect(rows.map((r) => r.employeeId).sort()).toEqual(['e4', 'e5']);
        expect(rows.find((r) => r.employeeId === 'e4').unknownKeys).toEqual(['made.up.key']);
    });

    test('before the migration the assignment tables are absent: it says so and compares stored sets', async () => {
        const employees = [emp({ id: 'e1', userId: 1, permissions: ['shifts.view'] })];
        const client = db(employees);
        const original = client.businessEmployee.findMany;
        client.businessEmployee.findMany = jest.fn(async (q) => {
            if (q.select.roleAssignments) throw Object.assign(new Error('The table `public.EmployeeRoleAssignment` does not exist'), { code: 'P2021' });
            return original(q);
        });
        const { summary } = await runParity(client);
        expect(summary.assignmentTables).toMatch(/absent/);
        expect(summary.MATCH).toBe(1);
    });
});

describe('the script cannot write', () => {
    test('its source uses no write method, no raw SQL, no transaction and no DATABASE_URL', () => {
        const src = fs.readFileSync(require.resolve('../scripts/access-parity-report'), 'utf8');
        expect(src).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/);
        expect(src).not.toMatch(/\$executeRaw|\$queryRaw|\$transaction|\$executeRawUnsafe/);
        expect(src).not.toMatch(/process\.env\.DATABASE_URL/);
    });

    test('it needs a database named on purpose', () => {
        expect(parseArgs([], {}).url).toBeNull();
        expect(parseArgs(['--url', 'postgresql://x'], {}).url).toBe('postgresql://x');
        expect(parseArgs([], { ACCESS_PARITY_DATABASE_URL: 'postgresql://y' }).url).toBe('postgresql://y');
        expect(() => parseArgs(['--bogus'], {})).toThrow();
    });
});
