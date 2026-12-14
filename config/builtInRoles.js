// config/builtInRoles.js
// =============================================================================
// Built-in (system) roles for the access model, step one (13 Dec 2026).
//
// Every EmployeeRole value is mirrored from the SAME template object routes and
// the employee service already use (EMPLOYEE_ROLE_TEMPLATES), key for key, so a
// built-in role can never drift from today's seeds. DESIGNER is new: a
// draft-only Store Studio role (see config/accessCatalog.js).
//
// A later step copies these into BusinessRole rows (businessProfileId null,
// isSystem true). Until then they live here only: the effective-rights
// resolver reads this file for a person with no assignments, and nothing
// decides a request from the database copy yet.
// =============================================================================
'use strict';

const { EMPLOYEE_ROLE_TEMPLATES } = require('./permissionTemplates');
const { DESIGNER_KEYS } = require('./accessCatalog');

// Keep `OWNER` first; the rest follow the EmployeeRole enum.
const ENUM_ROLE_KEYS = Object.freeze([
    'OWNER', 'MANAGER', 'SUPERVISOR', 'STAFF', 'DRIVER', 'HOUSEKEEPER', 'WAITER',
    'CHEF', 'CASHIER', 'RECEPTIONIST', 'CONCIERGE', 'SECURITY',
]);

const fromTemplate = (key) => {
    const t = EMPLOYEE_ROLE_TEMPLATES[key];
    if (!t) throw new Error(`No employee role template for ${key}`);
    return Object.freeze({
        key,
        label: t.label,
        description: t.description || null,
        vertical: null,
        permissions: Object.freeze([...t.permissions]),
        isSystem: true,
        employeeRole: key,
    });
};

const DESIGNER_ROLE = Object.freeze({
    key: 'DESIGNER',
    label: 'Designer',
    description: 'Store Studio drafts only. Changes reach customers only after an approver approves them. No customers, orders, money, staff or settings.',
    vertical: null,
    permissions: Object.freeze([...DESIGNER_KEYS]),
    isSystem: true,
    employeeRole: null,
});

const BUILT_IN_ROLES = Object.freeze([...ENUM_ROLE_KEYS.map(fromTemplate), DESIGNER_ROLE]);
const BUILT_IN_ROLE_BY_KEY = Object.freeze(Object.fromEntries(BUILT_IN_ROLES.map((r) => [r.key, r])));

/** The built-in role that mirrors an EmployeeRole value (same key set), or null. */
const builtInRoleForEmployeeRole = (employeeRole) => BUILT_IN_ROLE_BY_KEY[employeeRole] || null;

module.exports = { BUILT_IN_ROLES, BUILT_IN_ROLE_BY_KEY, DESIGNER_ROLE, ENUM_ROLE_KEYS, builtInRoleForEmployeeRole };
