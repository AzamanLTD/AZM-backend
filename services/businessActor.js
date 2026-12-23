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
// (authorizeAdminImpersonation): full access holds every right; a read-only
// admin role may read (permissions []) and is refused any change. A bare user
// object (no request) never carries an admin scope. A non-admin sending the
// header gets nothing from it: adminBusinessScope sets no scope for them, and
// a scope is honoured here only for an ADMIN.
// =============================================================================

const logger = require('../src/config/logger');
const { resolveBusinessContext, resolvePermissions, authorizeAdminImpersonation } = require('../middleware/requirePermission');
const { requestedBusinessIdOf } = require('./businessSelection');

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
const resolveAdminActor = async (prisma, user, scope, method, path, anyOf) => {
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
    const decision = await authorizeAdminImpersonation(prisma, user, method);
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

const resolveBusinessActor = async (prisma, who, { anyOf = [] } = {}) => {
    const { user, scope, method, path, requestedBusinessId } = callerOf(who);
    if (!user || !user.id) return null;
    if (scope && scope.businessProfileId && String(user.role || '').toUpperCase() === 'ADMIN') {
        return resolveAdminActor(prisma, user, scope, method, path, anyOf);
    }
    const context = await resolveBusinessContext(prisma, user, { requestedBusinessId });
    if (!context || !context.businessProfileId) return null;
    const business = await prisma.businessProfile.findUnique({
        where: { id: context.businessProfileId },
        select: { id: true, userId: true },
    });
    if (!business) return null;
    const isOwner = business.userId === user.id;
    const permissions = isOwner ? ['*'] : await resolvePermissions(prisma, user.id, business.id);
    if (!isOwner && (!permissions || permissions.length === 0)) return null;
    if (anyOf.length && !has(permissions, anyOf)) return null;
    return {
        businessProfileId: business.id,
        ownerUserId: business.userId,
        actorUserId: user.id,
        isOwner,
        permissions,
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

module.exports = { resolveBusinessActor, actorProfile, hasPermission: has };
