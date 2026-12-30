'use strict';

const { resolveOutletScope } = require('./outletScope');
const { ALL_PERMISSION_KEYS } = require('../../config/permissionTemplates');
const { refusal } = require('../businessOS/rideTrips');

const RIGHT = 'fuel.board.manage';

// Both clients need to know whether to offer the board at all. The board
// routes still determine which stations and actions are actually available.
async function withFuelBoardAccess(prisma, { userId, businessProfileId, permissions }) {
    const scope = await resolveOutletScope(prisma, { userId, businessProfileId, strictAssignments: true });
    const stations = scope.outletsFor(RIGHT);
    const visible = stations === null || stations.length > 0;
    const wildcard = permissions.includes('*');
    if (visible) return wildcard || permissions.includes(RIGHT) ? permissions : [...permissions, RIGHT];
    return (wildcard ? ALL_PERMISSION_KEYS : permissions).filter(key => key !== RIGHT);
}

// Run after contention on a station, its stock and any pending request.
// The route's permission snapshot can predate a shift or assignment change.
async function holdFuelAccess(tx, { businessProfileId, actor, context, locationId, business }) {
    const denied = () => refusal(403, 'OUTLET_FORBIDDEN', 'Your station access has changed. Reopen your workplace.');
    if (!actor?.id || !business || business.isSuspended ||
        (context?.businessProfileId && context.businessProfileId !== businessProfileId)) throw denied();
    if (context?.isAdminImpersonation) {
        const { authorizeAdminImpersonation } = require('../../middleware/requirePermission');
        const result = await authorizeAdminImpersonation(tx, actor, 'PUT', { isTestingBusiness: business.isTesting });
        if (actor.role !== 'ADMIN' || !result.ok) throw denied();
        return result.effectiveRole;
    }
    if (business.ownerId === actor.id) return 'OWNER';
    if (context?.isBusinessOwner) throw denied();
    const [worker] = await tx.$queryRaw`
        SELECT id, status::text, role::text FROM "BusinessEmployee"
        WHERE "businessProfileId" = ${businessProfileId} AND "userId" = ${actor.id} FOR UPDATE`;
    if (worker) {
        if (worker.status !== 'ACTIVE') throw denied();
        await tx.$queryRaw`
            SELECT a.id
            FROM "EmployeeRoleAssignment" a JOIN "BusinessRole" r ON r.id = a."roleId"
            WHERE a."employeeId" = ${worker.id} ORDER BY a.id FOR SHARE OF a, r`;
    } else {
        const rows = await tx.$queryRaw`
            SELECT c.id FROM "BusinessCollaborator" c JOIN "BusinessRole" r ON r.id = c."roleId"
            WHERE c."businessProfileId" = ${businessProfileId} AND c."userId" = ${actor.id} FOR SHARE OF c, r`;
        if (!rows.length) throw denied();
    }
    const scope = await resolveOutletScope(tx, { userId: actor.id, businessProfileId, strictAssignments: true });
    if (!scope.can(RIGHT, locationId)) throw denied();
    return worker?.role || 'COLLABORATOR';
}

module.exports = { withFuelBoardAccess, holdFuelAccess, RIGHT };
