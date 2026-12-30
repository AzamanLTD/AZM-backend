// services/businessActor.js
// =============================================================================
// Who is acting for which business, and with what rights.
//
// Most of a business's daily work is done by staff, not the owner. A handler
// that needs "the business" must not look it up by the caller's own user id
// (that is the owner only); it resolves the actor here:
//
//   resolveBusinessActor(prisma, req, { anyOf })
//     → { businessProfileId, ownerUserId, actorUserId, isOwner, permissions }
//       (and isAdmin: true for an admin looking in)
//     → null when the caller is neither the owner nor an ACTIVE employee
//       (nor an admin scoped to the business), or holds none of `anyOf`.
//
// The owner holds every right ('*'). An employee holds their stored
// permissions (middleware/requirePermission resolvePermissions), and only
// while ACTIVE (resolveBusinessContext resolves ACTIVE employment only).
//
// Pass the request, not just req.user: an admin looking in on a business
// (x-admin-business-id, validated by adminBusinessScope into
// req.adminBusinessScope) is then answered as requirePermission answers them:
// the business must exist, and the admin's effective role decides
// (authorizeAdminImpersonation): an admin looks at any business and changes
// nothing, except in one of Azaman's own testing businesses, where a holder
// of business.manage acts as its owner would. A bare user
// object (no request) never carries an admin scope. A non-admin sending the
// header gets nothing from it: adminBusinessScope sets no scope for them, and
// a scope is honoured here only for an ADMIN.
// =============================================================================

const logger = require('../src/config/logger');
const { resolveBusinessContext, resolvePermissions, authorizeAdminImpersonation, recordAdminAct } = require('../middleware/requirePermission');
const { requestedBusinessIdOf } = require('./businessSelection');
const { isAdminLookingIn } = require('./testingBusiness');

const has = (permissions, keys) => Boolean(permissions && (permissions.includes('*')
    || (keys || []).some((k) => permissions.includes(k))));

// An Express request carries the user (req.user), the method and the admin
// scope; a bare user object carries only itself (it has an id, never a user).
const isRequest = (who) => Boolean(who && typeof who === 'object'
    && (typeof who.method === 'string' || (who.user && typeof who.user === 'object' && who.id === undefined)));
const callerOf = (who) => (isRequest(who)
    ? { user: who.user, scope: who.adminBusinessScope || null, method: who.method, path: who.originalUrl, requestedBusinessId: requestedBusinessIdOf(who) }
    : { user: who, scope: null, method: null, path: null, requestedBusinessId: null });

// An admin scoped to a business: the same checks requirePermission makes.
const resolveAdminActor = async (prisma, user, scope, method, path, anyOf, req) => {
    const context = await resolveBusinessContext(prisma, user, {
        adminScoped: true,
        adminScopedBusinessId: scope.businessProfileId,
    });
    if (!context || !context.businessProfileId) return null;
    const business = await prisma.businessProfile.findUnique({
        where: { id: context.businessProfileId },
        select: { id: true, userId: true },
    });
    if (!business) return null;
    const decision = await authorizeAdminImpersonation(prisma, user, method, context);
    if (!decision.ok) {
        if (decision.status === 503) {
            throw Object.assign(new Error(decision.body.message), { status: 503, statusCode: 503 });
        }
        return null;
    }
    // As behind requirePermission, `anyOf` asks nothing more of an admin:
    // full access holds every right ('*'), and a read-only role may read
    // whatever the page reads (permissions [], so pay and other gated
    // fields stay hidden) and change nothing.
    if (!decision.isRead) {
        logger.warn({
            adminUserId: user.id,
            effectiveRole: decision.effectiveRole,
            businessProfileId: business.id,
            method,
            path,
            permission: anyOf,
        }, '[businessActor] admin impersonation mutation');
        await recordAdminAct(prisma, req, { user, businessProfileId: business.id, effectiveRole: decision.effectiveRole, method, path });
    }
    return {
        businessProfileId: business.id,
        ownerUserId: business.userId,
        actorUserId: user.id,
        isOwner: business.userId === user.id,
        isAdmin: true,
        permissions: decision.permissions,
    };
};

/**
 * An admin who names a business in the request itself (a body field) instead
 * of by the scope header: the same rule and the same audit row. null when
 * the business does not exist or the rule refuses.
 */
const resolveAdminNamedBusiness = (prisma, req, businessProfileId, { anyOf = [] } = {}) =>
    resolveAdminActor(prisma, req.user, { businessProfileId: String(businessProfileId) }, req.method, req.originalUrl, anyOf, req);

/**
 * The owner's user id, for an admin working in one of Azaman's own testing
 * businesses with every right, and null for everyone else. For the few pages
 * that ask "are you the owner?" by user id and not by a right. The one rule
 * decides (authorizeAdminImpersonation) and a change is audited under the
 * admin's own name. With `businessProfileId`, only for that business.
 */
const testingOwnerId = async (prisma, req, businessProfileId = null) => {
    const scope = req.adminBusinessScope;
    if (!scope || isAdminLookingIn(req)) return null;
    if (businessProfileId !== null && String(businessProfileId) !== scope.businessProfileId) return null;
    const actor = await resolveBusinessActor(prisma, req);
    return actor && actor.isAdmin && actor.permissions.includes('*') ? actor.ownerUserId : null;
};

const ADMIN_LOOK_ONLY = 'An admin can view this business but not change it. Nothing was changed.';

const resolveBusinessActor = async (prisma, who, { anyOf = [], forStaffProfile = false } = {}) => {
    const { user, scope, method, path, requestedBusinessId } = callerOf(who);
    if (!user || !user.id) return null;
    if (scope && scope.businessProfileId && String(user.role || '').toUpperCase() === 'ADMIN') {
        return resolveAdminActor(prisma, user, scope, method, path, anyOf, who);
    }
    const context = await resolveBusinessContext(prisma, user, { requestedBusinessId });
    if (!context || !context.businessProfileId) return null;
    const business = await prisma.businessProfile.findUnique({
        where: { id: context.businessProfileId },
        select: { id: true, userId: true, ...(forStaffProfile ? { category: true } : {}) },
    });
    if (!business) return null;
    const isOwner = business.userId === user.id;
    let permissions = isOwner ? ['*'] : await resolvePermissions(prisma, user.id, business.id);
    // A station assignment may be the worker's only right. A door grant
    // can be limited to one outlet. Reflect both on the staff profile.
    if (forStaffProfile && !isOwner && business.category === 'FUEL') {
        const { withFuelBoardAccess } = require('./access/fuelBoardAccess');
        permissions = await withFuelBoardAccess(prisma, { userId: user.id, businessProfileId: business.id, permissions });
    } else if (forStaffProfile && !isOwner && business.category === 'HOSPITALITY') {
        const { withStayEventAccess } = require('./access/stayEventAccess');
        permissions = await withStayEventAccess(prisma, { userId: user.id, businessProfileId: business.id, permissions });
    }
    // An outlet cashier may have no business-wide permissions at all.
    // Let them read their staff profile without authorising any other route.
    const canUseTill = forStaffProfile && !isOwner && business.category === 'RETAIL'
        ? await require('./businessOS/tillAccess').canUseTill(prisma, user.id, business.id) : undefined;
    if (!isOwner && !canUseTill && (!permissions || permissions.length === 0)) return null;
    if (anyOf.length && !has(permissions, anyOf)) return null;
    return {
        businessProfileId: business.id,
        ownerUserId: business.userId,
        actorUserId: user.id,
        isOwner,
        permissions,
        ...(canUseTill !== undefined ? { canUseTill } : {}),
    };
};

/**
 * The business profile the caller acts for, when they hold one of `anyOf`
 * (the owner always does). null when they are not the owner or an ACTIVE
 * employee (or an admin scoped to it), or lack the right. `who` is the
 * request (or a bare user); `select` as for prisma.businessProfile.
 */
const actorProfile = async (prisma, who, anyOf = [], select = undefined) => {
    const actor = await resolveBusinessActor(prisma, who, { anyOf });
    if (!actor) return null;
    const profile = await prisma.businessProfile.findUnique({
        where: { id: actor.businessProfileId },
        ...(select ? { select } : {}),
    });
    return profile ? Object.assign(profile, { _actor: actor }) : null;
};

module.exports = { resolveBusinessActor, resolveAdminNamedBusiness, testingOwnerId, ADMIN_LOOK_ONLY, actorProfile, hasPermission: has };
