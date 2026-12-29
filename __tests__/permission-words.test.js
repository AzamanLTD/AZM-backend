/**
 * Every right and every role a person can be given has plain words: a label, a
 * group and one short sentence. A right added to the catalog without words
 * fails here.
 */
const { BusinessCategory } = require('@prisma/client');
const { ALL_KEYS, ASSIGNABLE_EMPLOYEE_ROLES, EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');
const words = require('../config/permissionWords');

const groups = words.GROUPS.map((g) => g.id);
// No codes, no words people do not use.
const CODE = /[a-z]\.[a-z]|_|escrow|usdc|permission|\bRBAC\b|\bAPI\b/i;

const readsWell = (entry) => {
    expect(entry.label).toEqual(expect.any(String));
    expect(entry.label.length).toBeLessThanOrEqual(40);
    expect(entry.sentence).toMatch(/^[A-Z][^\n]+\.$/);
    expect(entry.sentence.length).toBeLessThanOrEqual(120);
    expect(`${entry.label} ${entry.sentence}`).not.toMatch(CODE);
};

test('every right has its own words, and there are no words for rights that do not exist', () => {
    expect(ALL_KEYS.filter((key) => !words.RIGHTS[key])).toEqual([]);
    expect(Object.keys(words.RIGHTS).filter((key) => !ALL_KEYS.includes(key))).toEqual([]);
});

test('every right reads well and stands in one of the groups', () => {
    const rights = words.rightsInWords();
    expect(rights.map((r) => r.key).sort()).toEqual([...ALL_KEYS].sort());
    for (const right of rights) {
        readsWell(right);
        expect(groups).toContain(right.group);
    }
    expect([...new Set(rights.map((r) => r.group))].sort()).toEqual([...groups].sort());
});

test('no two rights share a label, so a person can tell them apart', () => {
    const labels = words.rightsInWords().map((r) => r.label.toLowerCase());
    expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
});

test('an owner can grant the Stay door separately without changing any staff defaults', () => {
    const key = 'hotel.events.admit';
    expect(ALL_KEYS.filter(k => k === key)).toEqual([key]);
    expect(words.rightsInWords()).toContainEqual(expect.objectContaining({ key, group: 'ROOMS', label: 'Admit event guests' }));
    for (const role of words.rolesInWords()) {
        expect(role.permissions).not.toContain(key);
        expect(role.permissions).not.toContain('*');
    }
});

test('every role that can be given has its own words, its rights and kinds of business that exist', () => {
    const roles = words.rolesInWords();
    expect(roles.map((r) => r.role)).toEqual(ASSIGNABLE_EMPLOYEE_ROLES);
    for (const role of roles) {
        expect(words.ROLES[role.role]).toBeDefined();
        readsWell(role);
        expect(role.permissions).toEqual(EMPLOYEE_ROLE_TEMPLATES[role.role].permissions);
    }
    for (const { suits } of [...roles, ...words.GROUPS]) {
        for (const kind of suits || []) expect(Object.values(BusinessCategory)).toContain(kind);
    }
});

test('an unknown role is never shown by its code', () => {
    expect(words.roleLabel('WAITER')).toBe('Waiter');
    expect(words.roleLabel('NEW_ONE')).toBe('Staff');
});
