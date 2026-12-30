'use strict';

const { normalizePermissions } = require('../../config/permissionTemplates');
const { employeeRights } = require('./effectiveRights');
const { scopeOf } = require('./outletScope');

function denied() {
    throw Object.assign(new Error('Your workplace access has changed. Reopen your workplace.'), {
        statusCode: 403, code: 'WORK_ACCESS_CHANGED',
    });
}

async function lockAssignedRoles(tx, employeeId) {
    await tx.$queryRaw`
        SELECT a.id FROM "EmployeeRoleAssignment" a JOIN "BusinessRole" r ON r.id = a."roleId"
        WHERE a."employeeId" = ${employeeId} ORDER BY r.id, a.id FOR SHARE OF a, r`;
}

// Call after locking the reviewed task, inside the same transaction as the
// change. A queued worker action may outlive its outlet assignment or shift.
// Actor and context come from the route's permission check, never the body.
async function lockWorkAuthority(tx, {
    actor, context, businessProfileId, locationId, right, method, requireStored = false,
}) {
    const userId = actor?.id;
    if (!userId || !businessProfileId || !right || (context && context.businessProfileId !== businessProfileId)) denied();
    const [business] = await tx.$queryRaw`
        SELECT "userId", "isSuspended", "isTesting" FROM "BusinessProfile"
        WHERE id = ${businessProfileId} FOR SHARE`;
    if (!business || business.isSuspended) denied();
    if (context?.isAdminImpersonation) {
        if (actor.role !== 'ADMIN' || !business.isTesting) denied();
        const { authorizeAdminImpersonation } = require('../../middleware/requirePermission');
        const decision = await authorizeAdminImpersonation(tx, actor, method, { isTestingBusiness: true });
        if (!decision.ok || decision.isRead) denied();
        return;
    }
    if (business.userId === userId) return;
    if (context?.isBusinessOwner) denied();

    // Lock the employee against suspension and new assignments, then hold
    // existing grants and their role definitions through the decision.
    const [person] = await tx.$queryRaw`
        SELECT id FROM "BusinessEmployee"
        WHERE "businessProfileId" = ${businessProfileId} AND "userId" = ${userId} AND status = 'ACTIVE' FOR UPDATE`;
    if (!person) denied();
    await lockAssignedRoles(tx, person.id);
    const employee = await tx.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId } },
        select: {
            id: true, businessProfileId: true, role: true, status: true, permissions: true,
            roleAssignments: { include: { role: true } },
        },
    });
    if (!employee || employee.id !== person.id || employee.status !== 'ACTIVE' ||
        employee.businessProfileId !== businessProfileId) denied();
    // A route can allow several roles to serve. The same permission must
    // pass both the stored grant and the current outlet check.
    const candidates = Array.isArray(right) ? right : [right];
    const permissions = requireStored ? normalizePermissions(employee.permissions || []) : null;
    const assignments = employee.roleAssignments;
    if (!Array.isArray(assignments) || assignments.some(a => !a.role || a.businessProfileId !== businessProfileId ||
        (a.role.businessProfileId !== null && a.role.businessProfileId !== businessProfileId))) denied();
    // A timed role may have expired during the wait. Never fall back to a
    // wider legacy permission when the last assignment ceases to apply.
    const rights = employeeRights(employee);
    if (assignments.length && rights.source !== 'assignments') denied();
    const scope = scopeOf(rights);
    if (!candidates.some(key => (!requireStored || permissions.includes('*') || permissions.includes(key)) &&
        scope.can(key, locationId))) denied();
}

module.exports = { lockWorkAuthority, lockAssignedRoles };
