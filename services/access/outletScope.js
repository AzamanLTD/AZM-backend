// services/access/outletScope.js
// =============================================================================
// Which outlets may this person act in? (13 Dec 2026)
//
// resolveOutletScope answers it for one person and one business, from their own
// durable records only:
//   • the owner, and an admin looking in, are never limited;
//   • an employee with a whole-business role assignment, or with no assignments
//     at all (every employee today), is not limited;
//   • an employee whose in-force assignments are all tied to outlets is limited
//     to exactly those outlets;
//   • a collaborator is limited to the outlets named on the collaboration, or
//     not limited when none are named.
//
// The shared permission middleware uses it behind ACCESS_OUTLET_SCOPING
// (config/accessFlags.js): a limited person is refused on every route that does
// not name its outlet, so another outlet's data can never leak through a route
// nobody has converted yet.
// =============================================================================
'use strict';

const { employeeRights, collaboratorRights, inForce } = require('./effectiveRights');

const hasKey = (keys, key) => keys.includes('*') || keys.includes(key);

/**
 * @returns {Promise<{
 *   limited: boolean,
 *   outletIds: string[]|null,
 *   keysAt: (outletId?: string|null) => string[],
 *   can: (key: string, outletId?: string|null) => boolean,
 *   outletsFor: (key: string) => string[]|null,
 *   outletFilter: () => ({ in: string[] }|null),
 *   limits: object,
 * }>}
 */
async function resolveOutletScope(prisma, { userId, businessProfileId, isOwner = false, now = new Date(), strictAssignments = false }) {
    if (isOwner) return scopeOf(null);

    const employee = await prisma.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId } },
        select: {
            id: true, role: true, permissions: true, status: true, businessProfileId: true,
            roleAssignments: { include: { role: true } },
        },
    });
    if (employee) {
        if (employee.status === 'SUSPENDED' || employee.status === 'TERMINATED') return scopeOf({ expanded: { business: [], outlets: {} }, outletIds: null, limits: {} });
        return scopeOf(employeeRights(employee, now, { strictAssignments }));
    }

    const collab = await prisma.businessCollaborator.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId } },
        include: { role: true },
    });
    if (collab && collab.status === 'ACTIVE' && !collab.revokedAt && collab.role && !collab.role.archivedAt &&
        (!strictAssignments || !collab.role.businessProfileId || collab.role.businessProfileId === businessProfileId) && inForce(collab, now)) {
        return scopeOf(collaboratorRights(collab));
    }
    return scopeOf({ expanded: { business: [], outlets: {} }, outletIds: null, limits: {} });
}

// rights === null: the owner (everything, everywhere).
function scopeOf(rights) {
    if (!rights) {
        return {
            limited: false, outletIds: null, limits: {},
            keysAt: () => ['*'], can: () => true, outletsFor: () => null, outletFilter: () => null,
        };
    }
    const keysAt = (outletId) => {
        if (outletId && rights.expanded.outlets[outletId]) return rights.expanded.outlets[outletId];
        return rights.expanded.business;
    };
    const limited = rights.outletIds !== null;
    return {
        limited,
        outletIds: rights.outletIds,
        limits: rights.limits || {},
        keysAt,
        can: (key, outletId) => {
            if (limited && outletId && !rights.outletIds.includes(outletId)) return false;
            if (limited && !outletId) return false; // limited people hold nothing outside an outlet
            return hasKey(keysAt(outletId), key);
        },
        // A whole-business assignment for one job does not make another
        // job business-wide. Return null only for this specific right.
        outletsFor: (key) => hasKey(keysAt(null), key)
            ? null
            : Object.keys(rights.expanded.outlets).filter(id => hasKey(keysAt(id), key)),
        outletFilter: () => (limited ? { in: [...rights.outletIds] } : null),
    };
}

module.exports = { resolveOutletScope, scopeOf };
