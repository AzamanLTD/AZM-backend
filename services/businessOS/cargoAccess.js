'use strict';

const { refusal } = require('./rideTrips');
const { normalizePermissions } = require('../../config/permissionTemplates');

// The route authenticated the caller, but waiting for a trip or parcel can outlast
// their shift or permission. Hold the current authority through the write.
async function holdDeskAccess(tx, { businessProfileId, actor, context }) {
    const denied = () => refusal(403, 'CARGO_ACCESS_CHANGED', 'Your cargo access has changed. Reopen your workplace.');
    if (!actor?.id || (context && context.businessProfileId !== businessProfileId)) throw denied();
    const [business] = await tx.$queryRaw`
        SELECT "userId", "isTesting", "isSuspended" FROM "BusinessProfile" WHERE id = ${businessProfileId} FOR SHARE`;
    if (!business || business.isSuspended) throw denied();
    if (context?.isAdminImpersonation) {
        const { authorizeAdminImpersonation } = require('../../middleware/requirePermission');
        const decision = await authorizeAdminImpersonation(tx, actor, 'PATCH', { isTestingBusiness: business.isTesting });
        if (actor.role !== 'ADMIN' || !decision.ok) throw denied();
    } else if (business.userId !== actor.id) {
        if (context?.isBusinessOwner) throw denied();
        const [employee] = await tx.$queryRaw`
            SELECT permissions FROM "BusinessEmployee" WHERE "businessProfileId" = ${businessProfileId}
            AND "userId" = ${actor.id} AND status = 'ACTIVE' FOR SHARE`;
        const permissions = normalizePermissions(employee?.permissions || []);
        if (!permissions.includes('*') && !permissions.includes('transit.cargo.manage')) throw denied();
    }
}

module.exports = { holdDeskAccess };
