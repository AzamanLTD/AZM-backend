// services/access/effectiveRights.js
// =============================================================================
// Effective rights of a person, per business and per outlet (13 Dec 2026).
//
// Pure functions first (no database), then one reader. Design note:
// AZM-Planning/design-notes/2026-12-13_permissions-and-outlets.md, 2.4 to 2.9.
//
// THE RULE THAT KEEPS EVERYONE SAFE: for a person who has no role assignment
// rows, the effective rights are exactly their stored
// BusinessEmployee.permissions[] (normalised), the same set
// middleware/requirePermission.resolvePermissions answers today. A person with
// assignments gets  (role keys + grants - revokes), per outlet. The backfill
// writes grants/revokes so the two agree; scripts/access-parity-report.js proves
// it on a real database before anything is switched on.
//
// Nothing here decides a request on its own. The server re-checks every
// request; the lists returned to a client are for its interface only.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { normalizePermissions } = require('../../config/permissionTemplates');
const { expandImplications } = require('../../config/accessCatalog');
const { BUILT_IN_ROLE_BY_KEY } = require('../../config/builtInRoles');
const { ownedBusinessOrder } = require('../ownedBusiness');
const { employmentOrder } = require('../businessSelection');

const unique = (list) => [...new Set(list)];
const asKeys = (list) => normalizePermissions(Array.isArray(list) ? list : []);

/** (role keys + grants) - revokes, normalised. '*' anywhere means everything. */
function assignmentKeys(assignment) {
    const role = asKeys(assignment.role && assignment.role.permissions);
    const grants = asKeys(assignment.grants);
    const revokes = new Set(asKeys(assignment.revokes));
    const all = unique([...role, ...grants]);
    if (all.includes('*')) return revokes.has('*') ? [] : ['*'];
    return all.filter((k) => !revokes.has(k));
}

/** Is an assignment (or collaboration) in force at `now`? */
function inForce(row, now) {
    if (row.startsAt && new Date(row.startsAt) > now) return false;
    if (row.expiresAt && new Date(row.expiresAt) <= now) return false;
    return true;
}

const union = (lists) => {
    const all = unique(lists.flat());
    return all.includes('*') ? ['*'] : all;
};

// For limits that hold a number, the more generous of two; anything else, the first.
function mergeLimits(target, extra) {
    for (const [key, limit] of Object.entries(extra || {})) {
        if (!limit || typeof limit !== 'object') continue;
        const current = target[key];
        if (!current) { target[key] = { ...limit }; continue; }
        for (const [field, value] of Object.entries(limit)) {
            if (typeof value === 'number' && typeof current[field] === 'number') current[field] = Math.max(current[field], value);
            else if (!(field in current)) current[field] = value;
        }
    }
    return target;
}

/**
 * Rights from a list of in-force grants of rights. Each grant is
 * { outletId: string|null, keys: string[], roleKey, roleLabel, limits }.
 * Returns the unexpanded sets (base) and the expanded ones.
 */
function combine(grants) {
    const wholeBusiness = grants.filter((g) => !g.outletId);
    const byOutlet = new Map();
    for (const g of grants.filter((x) => x.outletId)) {
        if (!byOutlet.has(g.outletId)) byOutlet.set(g.outletId, []);
        byOutlet.get(g.outletId).push(g);
    }
    const businessKeys = union(wholeBusiness.map((g) => g.keys));
    const base = { business: businessKeys, outlets: {} };
    for (const [outletId, list] of byOutlet) {
        // At an outlet a person holds the whole-business rights AND the outlet's.
        base.outlets[outletId] = union([businessKeys, ...list.map((g) => g.keys)]);
    }
    const expanded = {
        business: expandImplications(base.business),
        outlets: Object.fromEntries(Object.entries(base.outlets).map(([id, keys]) => [id, expandImplications(keys)])),
    };
    const limits = {};
    for (const g of grants) mergeLimits(limits, g.limits);
    return {
        base,
        expanded,
        limits,
        // null = every outlet; else only these.
        outletIds: wholeBusiness.length ? null : [...byOutlet.keys()],
        roles: grants.map((g) => ({ key: g.roleKey, label: g.roleLabel, outletId: g.outletId })),
    };
}

/**
 * One employee's rights. `employee` carries role, permissions[] and (optionally)
 * roleAssignments with their role. Assignments that are out of time, point at an
 * archived role, or belong to another business hold nothing. A station that
 * opts into strictAssignments uses legacy grants only for staff who have
 * never been assigned a role, not when the last shift has expired.
 */
function employeeRights(employee, now = new Date(), { strictAssignments = false } = {}) {
    const live = (employee.roleAssignments || []).filter((a) => a.role
        && !a.role.archivedAt
        && (!strictAssignments || !a.role.businessProfileId || a.role.businessProfileId === employee.businessProfileId)
        && (!a.businessProfileId || a.businessProfileId === employee.businessProfileId)
        && inForce(a, now));
    if (!live.length) {
        const keys = strictAssignments && employee.roleAssignments?.length ? [] : asKeys(employee.permissions);
        const builtIn = BUILT_IN_ROLE_BY_KEY[employee.role];
        return {
            source: 'stored',
            ...combine([{ outletId: null, keys, roleKey: employee.role || null, roleLabel: builtIn ? builtIn.label : (employee.role || null), limits: {} }]),
        };
    }
    return {
        source: 'assignments',
        ...combine(live.map((a) => ({
            outletId: a.locationId || null,
            keys: assignmentKeys(a),
            roleKey: a.role.key,
            roleLabel: a.role.label,
            limits: mergeLimits(mergeLimits({}, a.role.limits), a.limits),
        }))),
    };
}

/** A Designer (or other) collaboration. Empty locationIds = every outlet. */
function collaboratorRights(collab) {
    const keys = asKeys(collab.role && collab.role.permissions);
    const ids = Array.isArray(collab.locationIds) ? collab.locationIds : [];
    const roleKey = collab.role ? collab.role.key : null;
    const roleLabel = collab.role ? collab.role.label : null;
    const limits = (collab.role && collab.role.limits) || {};
    if (!ids.length) return { source: 'collaboration', ...combine([{ outletId: null, keys, roleKey, roleLabel, limits }]) };
    return { source: 'collaboration', ...combine(ids.map((outletId) => ({ outletId, keys, roleKey, roleLabel, limits }))) };
}

const OWNER_RIGHTS = () => ({
    source: 'owner',
    base: { business: ['*'], outlets: {} },
    expanded: { business: ['*'], outlets: {} },
    limits: {},
    outletIds: null,
    roles: [{ key: 'OWNER', label: 'Owner', outletId: null }],
});

const entryOf = (kind, business, rights, extra = {}) => ({
    businessId: business.id,
    name: business.businessName || null,
    kind,
    isOwner: kind === 'owner',
    expiresAt: extra.expiresAt || null,
    roles: rights.roles,
    business: rights.expanded.business,
    outlets: rights.expanded.outlets,
    limits: rights.limits,
    outletIds: rights.outletIds,
});

/**
 * The signed-in person's access in every business they act on (or just
 * `businessId`). Owners first, then employments, then collaborations; a
 * business appears once, as the strongest relationship.
 */
async function resolveEffectiveAccess(prisma, userId, { businessId = null, now = new Date() } = {}) {
    const profileSelect = { id: true, businessName: true, accessEpoch: true };
    const only = businessId ? { id: businessId } : {};

    const [owned, employments, collaborations] = await Promise.all([
        prisma.businessProfile.findMany({ where: { userId, ...only }, select: profileSelect, orderBy: ownedBusinessOrder() }),
        prisma.businessEmployee.findMany({
            where: { userId, status: 'ACTIVE', ...(businessId ? { businessProfileId: businessId } : {}) },
            orderBy: employmentOrder(),
            select: {
                id: true, role: true, permissions: true, businessProfileId: true,
                businessProfile: { select: profileSelect },
                roleAssignments: { include: { role: true } },
            },
        }),
        prisma.businessCollaborator.findMany({
            where: { userId, status: 'ACTIVE', revokedAt: null, ...(businessId ? { businessProfileId: businessId } : {}) },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            include: { role: true },
        }),
    ]);

    const seen = new Set();
    const rows = [];
    const epochs = [];
    for (const b of owned) {
        seen.add(b.id);
        epochs.push(b.accessEpoch || 0);
        rows.push(entryOf('owner', b, OWNER_RIGHTS()));
    }
    for (const e of employments) {
        if (!e.businessProfile || seen.has(e.businessProfileId)) continue;
        seen.add(e.businessProfileId);
        epochs.push(e.businessProfile.accessEpoch || 0);
        rows.push(entryOf('employee', e.businessProfile, employeeRights(e, now)));
    }
    const liveCollabs = collaborations.filter((c) => c.role && !c.role.archivedAt && inForce(c, now) && !seen.has(c.businessProfileId));
    if (liveCollabs.length) {
        const profiles = await prisma.businessProfile.findMany({
            where: { id: { in: unique(liveCollabs.map((c) => c.businessProfileId)) } },
            select: profileSelect,
        });
        const profileById = new Map(profiles.map((p) => [p.id, p]));
        for (const c of liveCollabs) {
            const profile = profileById.get(c.businessProfileId);
            if (!profile || seen.has(c.businessProfileId)) continue;
            seen.add(c.businessProfileId);
            epochs.push(profile.accessEpoch || 0);
            rows.push(entryOf('collaborator', profile, collaboratorRights(c), { expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : null }));
        }
    }

    return {
        version: epochs.reduce((a, b) => a + b, 0),
        user: { id: userId },
        businesses: rows,
    };
}

/** A stable tag for the response body, for If-None-Match. */
const etagOf = (body) => `"${crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 20)}"`;

module.exports = {
    assignmentKeys,
    inForce,
    combine,
    employeeRights,
    collaboratorRights,
    resolveEffectiveAccess,
    etagOf,
};
