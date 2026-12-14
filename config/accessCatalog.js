// config/accessCatalog.js
// =============================================================================
// Permission keys added by the access model (13 Dec 2026), step one, and the
// implication map that lets a key be split without changing anyone's rights.
//
// Design note: AZM-Planning/design-notes/2026-12-13_permissions-and-outlets.md
//
// Nothing here is enforced. No route checks these keys yet, and they are NOT
// in config/permissionTemplates.js PERMISSION_KEYS, so they cannot be written
// into BusinessEmployee.permissions[] and the existing catalogue, role editor
// and employeeService validation are untouched. They are only known to the
// effective-rights resolver (services/access) and to custom roles.
//
// Existing keys are never renamed. A new key is always added NEXT to the old
// one with an implication, so everybody who holds the old key holds the finer
// ones, and routes can move to the finer key later without anybody losing
// access.
// =============================================================================
'use strict';

const { ALL_KEYS } = require('./permissionTemplates');

// ── New keys ────────────────────────────────────────────────────────────────
// sensitive: a refusal is logged and the key is always read fresh (never from
// a cache) once the cache lands.
const ACCESS_KEYS = Object.freeze([
    // Roles and the rights log
    { key: 'roles.view',              label: 'See roles',                          group: 'Access', sensitive: false },
    { key: 'roles.manage',            label: 'Create and edit custom roles',       group: 'Access', sensitive: true },
    { key: 'access.audit.view',       label: 'Read the rights change log',         group: 'Access', sensitive: true },

    // Store Studio. `storefront.manage` stays the umbrella for all of these.
    // A Designer holds the DRAFT keys only: edit, submit, preview, draft posts.
    // Nothing a Designer does reaches customers until a holder of
    // studio.design.approve approves it (owner decision, 13 Dec 2026).
    { key: 'studio.design.edit',      label: 'Edit the store design (drafts only)', group: 'Store Studio', sensitive: false },
    { key: 'studio.design.submit',    label: 'Send a design draft for approval',   group: 'Store Studio', sensitive: false },
    { key: 'studio.design.approve',   label: 'Approve a design draft from a designer', group: 'Store Studio', sensitive: true },
    { key: 'studio.design.publish',   label: 'Publish the store design to customers', group: 'Store Studio', sensitive: true },
    { key: 'studio.design.rollback',  label: 'Roll the store design back',         group: 'Store Studio', sensitive: true },
    { key: 'studio.theme.preview',    label: 'Preview a theme on a draft',         group: 'Store Studio', sensitive: false },
    { key: 'studio.theme.apply',      label: 'Apply a theme to the live store',    group: 'Store Studio', sensitive: true },
    { key: 'studio.posts.draft',      label: 'Draft flyers and posts',             group: 'Store Studio', sensitive: false },
    { key: 'studio.posts.manage',     label: 'Publish flyers and post statuses',   group: 'Store Studio', sensitive: true },
    { key: 'studio.campaigns.send',   label: 'Send follower notifications',        group: 'Store Studio', sensitive: true },
    { key: 'studio.analytics.view',   label: 'See post and design analytics (totals only)', group: 'Store Studio', sensitive: false },
]);

const ACCESS_KEY_NAMES = Object.freeze(ACCESS_KEYS.map((k) => k.key));
const SENSITIVE_KEYS = Object.freeze(ACCESS_KEYS.filter((k) => k.sensitive).map((k) => k.key));

// The keys a Designer may be given, and the ones that must never reach one.
// A Designer collaboration is draft-only: no publish, no approve, no customers,
// orders, money, staff or settings. The test suite checks the built-in
// DESIGNER role against this list.
const DESIGNER_KEYS = Object.freeze([
    'studio.design.edit',
    'studio.design.submit',
    'studio.theme.preview',
    'studio.posts.draft',
    'studio.analytics.view',
]);
const DESIGNER_FORBIDDEN_PREFIXES = Object.freeze([
    'customers.', 'orders.', 'finance.', 'payroll.', 'ewa.', 'employees.', 'settings.', 'devices.',
    'roles.', 'access.', 'invoices.', 'reservations.', 'storefront.',
]);
const DESIGNER_FORBIDDEN_KEYS = Object.freeze([
    'studio.design.approve', 'studio.design.publish', 'studio.design.rollback',
    'studio.theme.apply', 'studio.posts.manage', 'studio.campaigns.send',
]);

// ── Implications ────────────────────────────────────────────────────────────
// Holding the key on the left also holds every key on the right (and what
// those imply). Only ever ADD to this map; never remove an entry, or someone
// loses a right.
const IMPLICATIONS = Object.freeze({
    'storefront.manage': Object.freeze([
        'studio.design.edit', 'studio.design.submit', 'studio.design.approve', 'studio.design.publish',
        'studio.design.rollback', 'studio.theme.preview', 'studio.theme.apply',
        'studio.posts.draft', 'studio.posts.manage', 'studio.campaigns.send', 'studio.analytics.view',
    ]),
    'studio.posts.manage': Object.freeze(['studio.posts.draft']),
    'studio.theme.apply': Object.freeze(['studio.theme.preview']),
    'employees.permissions': Object.freeze(['roles.view', 'roles.manage']),
    'audit.view': Object.freeze(['access.audit.view']),
});

/**
 * Every key held through `keys` once implications are followed (transitively).
 * '*' stays '*'. The input is never changed.
 */
function expandImplications(keys) {
    const out = new Set();
    const queue = Array.isArray(keys) ? [...keys] : [];
    while (queue.length) {
        const key = queue.pop();
        if (typeof key !== 'string' || out.has(key)) continue;
        out.add(key);
        for (const implied of IMPLICATIONS[key] || []) queue.push(implied);
    }
    if (out.has('*')) return ['*'];
    return [...out];
}

const KNOWN_KEYS = new Set([...ALL_KEYS, ...ACCESS_KEY_NAMES]);

/** Is this a key the catalogue (old or new) knows? '*' is not a key. */
const isKnownKey = (key) => KNOWN_KEYS.has(key);

module.exports = {
    ACCESS_KEYS,
    ACCESS_KEY_NAMES,
    SENSITIVE_KEYS,
    DESIGNER_KEYS,
    DESIGNER_FORBIDDEN_PREFIXES,
    DESIGNER_FORBIDDEN_KEYS,
    IMPLICATIONS,
    expandImplications,
    isKnownKey,
};
