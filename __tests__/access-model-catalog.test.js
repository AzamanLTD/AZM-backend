// The access model's catalogue, built-in roles and implications (step one).
const {
    ALL_KEYS, EMPLOYEE_ROLE_TEMPLATES, PERMISSION_KEYS, normalizePermissions,
} = require('../config/permissionTemplates');
const {
    ACCESS_KEY_NAMES, DESIGNER_KEYS, DESIGNER_FORBIDDEN_PREFIXES, DESIGNER_FORBIDDEN_KEYS,
    IMPLICATIONS, expandImplications, isKnownKey,
} = require('../config/accessCatalog');
const {
    BUILT_IN_ROLES, BUILT_IN_ROLE_BY_KEY, ENUM_ROLE_KEYS, builtInRoleForEmployeeRole,
} = require('../config/builtInRoles');

const ENUM_VALUES = ['OWNER', 'MANAGER', 'SUPERVISOR', 'STAFF', 'DRIVER', 'HOUSEKEEPER', 'WAITER', 'CHEF', 'CASHIER', 'RECEPTIONIST', 'CONCIERGE', 'SECURITY'];

describe('built-in roles mirror the EmployeeRole seeds', () => {
    test.each(ENUM_VALUES)('%s has exactly the keys of its employee template', (role) => {
        const built = builtInRoleForEmployeeRole(role);
        expect(built).not.toBeNull();
        expect([...built.permissions]).toEqual([...EMPLOYEE_ROLE_TEMPLATES[role].permissions]);
        expect(built.isSystem).toBe(true);
    });

    test('every EmployeeRole enum value (from the Prisma schema) has a built-in role', () => {
        // The generated client may be the shared one (older schema); read the enum from the schema file.
        const fs = require('fs');
        const path = require('path');
        const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
        const block = /enum EmployeeRole \{([^}]*)\}/.exec(schema)[1];
        const values = block.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '').trim()).filter(Boolean);
        expect(values.sort()).toEqual([...ENUM_VALUES].sort());
        for (const v of values) expect(BUILT_IN_ROLE_BY_KEY[v]).toBeDefined();
    });

    test('built-in role keys are unique and the order starts with OWNER', () => {
        const keys = BUILT_IN_ROLES.map((r) => r.key);
        expect(new Set(keys).size).toBe(keys.length);
        expect(ENUM_ROLE_KEYS[0]).toBe('OWNER');
        expect(BUILT_IN_ROLE_BY_KEY.OWNER.permissions).toEqual(['*']);
    });

    test('a built-in copy is independent of the template (editing one does not change the other)', () => {
        expect(BUILT_IN_ROLE_BY_KEY.MANAGER.permissions).not.toBe(EMPLOYEE_ROLE_TEMPLATES.MANAGER.permissions);
        expect(Object.isFrozen(BUILT_IN_ROLE_BY_KEY.MANAGER.permissions)).toBe(true);
    });

    test('every key in a built-in role is a known catalogue key (or the wildcard)', () => {
        for (const role of BUILT_IN_ROLES) {
            for (const key of role.permissions) {
                if (key === '*') continue;
                expect(isKnownKey(key)).toBe(true);
            }
        }
    });
});

describe('new keys stay out of the existing catalogue (nothing is grantable or enforced yet)', () => {
    test('none of the new keys is in config/permissionTemplates', () => {
        for (const key of ACCESS_KEY_NAMES) expect(ALL_KEYS).not.toContain(key);
        expect(Object.keys(PERMISSION_KEYS)).not.toContain('studio');
    });

    test('new keys are known to the access catalogue and unique', () => {
        expect(new Set(ACCESS_KEY_NAMES).size).toBe(ACCESS_KEY_NAMES.length);
        for (const key of ACCESS_KEY_NAMES) expect(isKnownKey(key)).toBe(true);
        expect(isKnownKey('not.a.key')).toBe(false);
    });
});

describe('Designer: draft only, no publish key', () => {
    const designer = BUILT_IN_ROLE_BY_KEY.DESIGNER;

    test('holds the draft keys and nothing else', () => {
        expect([...designer.permissions].sort()).toEqual([...DESIGNER_KEYS].sort());
    });

    test('has no publish, approve, rollback, apply, send or umbrella key', () => {
        for (const key of DESIGNER_FORBIDDEN_KEYS) expect(designer.permissions).not.toContain(key);
        expect(designer.permissions).not.toContain('storefront.manage');
        expect(designer.permissions).not.toContain('*');
    });

    test('has nothing about customers, orders, money, staff or settings', () => {
        for (const key of designer.permissions) {
            for (const prefix of DESIGNER_FORBIDDEN_PREFIXES) expect(key.startsWith(prefix)).toBe(false);
        }
    });

    test('expanding the designer keys through implications adds no right', () => {
        expect([...expandImplications(designer.permissions)].sort()).toEqual([...designer.permissions].sort());
    });

    test('approval is a separate key: the umbrella and a manager hold it, a designer does not', () => {
        expect(expandImplications(['storefront.manage'])).toEqual(expect.arrayContaining(['studio.design.approve', 'studio.design.publish']));
        // The MANAGER seed holds storefront.manage, so managers are approvers.
        expect(expandImplications(BUILT_IN_ROLE_BY_KEY.MANAGER.permissions)).toContain('studio.design.approve');
        expect(expandImplications(designer.permissions)).not.toContain('studio.design.approve');
        // A custom role can be given approval without the umbrella.
        expect(expandImplications(['studio.design.approve'])).toEqual(['studio.design.approve']);
    });
});

describe('implications', () => {
    test('are followed transitively and never lose a key', () => {
        const out = expandImplications(['storefront.manage']);
        expect(out).toEqual(expect.arrayContaining(['storefront.manage', 'studio.posts.manage', 'studio.posts.draft', 'studio.theme.apply', 'studio.theme.preview']));
    });

    test('the wildcard stays the wildcard and the input is not changed', () => {
        expect(expandImplications(['*', 'storefront.manage'])).toEqual(['*']);
        const input = Object.freeze(['storefront.manage']);
        expandImplications(input);
        expect(input).toEqual(['storefront.manage']);
    });

    test('every implied key is a known key, and an implication never names itself', () => {
        for (const [from, list] of Object.entries(IMPLICATIONS)) {
            expect(isKnownKey(from)).toBe(true);
            for (const to of list) {
                expect(isKnownKey(to)).toBe(true);
                expect(to).not.toBe(from);
            }
        }
    });

    test('a legacy alias that maps to the umbrella still reaches the finer keys', () => {
        expect(expandImplications(normalizePermissions(['manage_operations']))).toContain('studio.design.publish');
    });
});
