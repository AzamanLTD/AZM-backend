// middleware/requirePermission.js
// =============================================================================
// AZM Business Portal — Permission Middleware
//
// Validates that the authenticated user has the required permission key
// for the business they're acting on. Works with both normal business
// owners and admin impersonation (x-admin-business-id header).
//
// Usage in routes:
//   const { requirePermission } = require('../middleware/requirePermission');
//   router.post('/employees', requirePermission('employees.create'), wrap(async (req, res) => { ... }));
//
// The middleware resolves the user's effective permission set:
//   1. If the user IS the BusinessProfile owner (userId === bp.userId) → all perms
//   2. If the user is an admin looking in on a business → reads only, or all
//      perms in one of Azaman's own testing businesses (authorizeAdminImpersonation)
//   3. If the user is a BusinessEmployee → check their resolved permissions[]
//   4. Otherwise → 403
//
// Permission resolution: if permissions[] contains '*', the user has all keys.
// Otherwise, the specific key must be present in the array.
// =============================================================================

const logger = require('../src/config/logger');
const { ROLE_TEMPLATES, EMPLOYEE_ROLE_TEMPLATES, normalizePermissions } = require('../config/permissionTemplates');
const { runWithRequestContext } = require('../utils/requestContext');
const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');
const { findOwnedBusiness } = require('../services/ownedBusiness');
const { requestedBusinessIdOf, resolveSelectedBusiness, findActiveEmployment } = require('../services/businessSelection');
const { outletScopingEnabled } = require('../config/accessFlags');
const { resolveOutletScope } = require('../services/access/outletScope');
const { audit } = require('../utils/audit');

/**
 * r26/P0-1 — AUTHORITATIVE BUSINESS CONTEXT RESOLUTION.
 *
 * The single source of truth for "which business is this user acting on?".
 * Resolution order (the first hit wins, and every branch is derived from the
 * USER's own durable relationships — never from a caller-supplied value):
 *
 *   1. ADMIN IMPERSONATION — only when adminBusinessScope already validated
 *      the user as ADMIN and resolved a real business from the
 *      x-admin-business-id header (req.adminBusinessScope is set ONLY there).
 *      An ordinary user sending the header gets NOTHING from it.
 *   2. OWNER — the user owns the BusinessProfile (bp.userId === user.id);
 *      an owner of several acts for the oldest (services/ownedBusiness).
 *   3. ACTIVE EMPLOYEE — the user has an ACTIVE BusinessEmployee row; the
 *      employment's businessProfileId is the authoritative context. A
 *      suspended/terminated employment resolves to NO context (no
 *      permissions, no business access).
 *
 * An employee of business A therefore cannot manufacture a context for
 * business B: their resolution is derived from their own employment row,
 * and any caller-supplied businessProfileId from a non-admin is ignored.
 * One person may own or work at several businesses (13 Dec 2026). The
 * default is deterministic: ownership first (the oldest owned business), then
 * the oldest ACTIVE employment, so a person with one business sees no change.
 * A person who works across businesses names the one they mean with
 * `requestedBusinessId` (the x-azaman-business header, see
 * services/businessSelection): honoured ONLY when they own that business or
 * are an ACTIVE employee of it, otherwise there is NO context (never a quiet
 * fall back to another business). requirePermission still enforces the
 * permission key against THAT business only.
 *
 * Returns { businessProfileId, isBusinessOwner, isEmployee } or null.
 */
async function resolveBusinessContext(prisma, user, { adminScopedBusinessId = null, adminScoped = false, requestedBusinessId = null } = {}) {
    if (!user?.id) return null;

    // 1. Admin impersonation — the explicitly authorized, validated scope.
    if (adminScoped && user.role === 'ADMIN' && adminScopedBusinessId) {
        const business = await prisma.businessProfile.findFirst({
            where: { id: adminScopedBusinessId },
            select: { id: true, userId: true, isTesting: true },
        });
        if (business) {
            return {
                businessProfileId: business.id, isBusinessOwner: business.userId === user.id, isEmployee: false, isAdminImpersonation: true,
                // One of Azaman's own testing businesses: authorizeAdminImpersonation.
                isTestingBusiness: business.isTesting === true,
            };
        }
        return null;
    }

    // 1b. A business the caller named: their own relationship to exactly it.
    if (requestedBusinessId) {
        const selected = await resolveSelectedBusiness(prisma, user.id, requestedBusinessId);
        if (!selected) return null;
        return { ...selected, isAdminImpersonation: false, selectedBy: 'header' };
    }

    // 2. Owner — the user's own business (the oldest, when they own several:
    // services/ownedBusiness, the same choice everywhere).
    const owned = await findOwnedBusiness(prisma, user.id, { select: { id: true, userId: true } });
    if (owned) {
        return { businessProfileId: owned.id, isBusinessOwner: true, isEmployee: false, isAdminImpersonation: false };
    }

    // 3. Active employee — resolution through their own employment.
    const employment = await findActiveEmployment(prisma, user.id, {
        select: { businessProfileId: true, businessProfile: { select: { id: true } } },
    });
    if (employment && employment.businessProfile) {
        return { businessProfileId: employment.businessProfileId, isBusinessOwner: false, isEmployee: true, isAdminImpersonation: false };
    }
    return null;
}

/**
 * Resolve a user's effective permission set for a given business.
 * Returns an array of permission strings. ['*'] means all permissions.
 *
 * r26/P0-5 — CANONICAL REVOCATION MODEL (stored set is authoritative):
 *   • The business OWNER holds ['*'] (authority derives from ownership).
 *   • An employee's STORED permissions[] is the effective set — normalized
 *     for legacy snake_case rows on read. It is seeded from the role
 *     template at creation (and re-seeded on role change), but the resolver
 *     NEVER silently re-adds template permissions after that: unchecking a
 *     permission in the stored set is a real revocation.
 *   • A row with permissions [] means explicitly NO permissions.
 *   • Suspended/terminated employees hold nothing.
 */
async function resolvePermissions(prisma, userId, businessProfileId) {
    // Check if user is the business owner
    const bp = await prisma.businessProfile.findFirst({
        where: { id: businessProfileId },
        select: { userId: true },
    });
    if (!bp) return [];

    // Owner gets all permissions
    if (bp.userId === userId) return ['*'];

    // Check if user is an employee of this business
    const employee = await prisma.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId } },
        select: { permissions: true, status: true, role: true },
    });

    if (!employee) return [];

    // Suspended or terminated employees have no permissions
    if (employee.status === 'SUSPENDED' || employee.status === 'TERMINATED') return [];

    // Wildcard held by the employee row itself
    if (employee.permissions.includes('*')) return ['*'];

    // The STORED set is authoritative (role templates are defaults, applied
    // only at creation/role-change time by EmployeeService — never re-added
    // here, so explicit removals actually revoke). Legacy snake_case strings
    // are normalized into dotted-key space on read.
    return normalizePermissions(employee.permissions || []);
}

/**
 * May an admin scoped to a business (x-admin-business-id, validated by
 * adminBusinessScope) act for it with this request method?
 *
 * THE ONE RULE (24 Dec 2026):
 *   • In one of Azaman's own testing businesses (BusinessProfile.isTesting)
 *     an admin who holds business.manage acts fully, as its owner would.
 *   • In every other business an admin only looks. Nothing can be changed,
 *     whatever the admin's role. (Until this date SUPER_ADMIN and a legacy
 *     ADMIN could change any business; the business portal never offered it.)
 *
 * An ADMIN-role JWT is not enough for either. The acting admin's effective
 * role is resolved from database state (the same authority as
 * requireEffectivePermission); no resolvable role is refused.
 *
 * `context` is what resolveBusinessContext answered for the scoped business.
 * Without it the business is unknown and only reading is allowed.
 *
 * Returns { ok: true, effectiveRole, fullAccess, isRead, permissions } —
 * permissions ['*'] for a role that may see everything, [] for a specialised
 * one, whose gated fields stay hidden — or { ok: false, status, body } with
 * the refusal to send. requirePermission, services/businessActor and the
 * routes that take a business id from an admin all decide with this rule.
 */
async function authorizeAdminImpersonation(prisma, user, method, context = null) {
    const rbac = require('../controllers/adminRbacController');
    let effectiveRole;
    try {
        effectiveRole = await rbac.resolveEffectiveAdminRole(prisma, user.id);
    } catch (err) {
        logger.error({ err }, '[requirePermission] admin effective-role resolution failed');
        return { ok: false, status: 503, body: { success: false, message: 'Admin authorization unavailable. Nothing was changed.' } };
    }
    const roleDef = effectiveRole ? rbac.ADMIN_ROLES[effectiveRole] : null;
    const fullAccess = effectiveRole === 'ADMIN' || Boolean(roleDef && roleDef.permissions.includes('*'));
    const isRead = method === 'GET' || method === 'HEAD';
    const mayManage = fullAccess || Boolean(roleDef && roleDef.permissions.includes('business.manage'));
    const mayChange = mayManage && Boolean(context && context.isTestingBusiness);
    if (!effectiveRole || (!mayChange && !isRead)) {
        return {
            ok: false,
            status: 403,
            body: {
                success: false,
                code: 'ADMIN_IMPERSONATION_FORBIDDEN',
                message: effectiveRole
                    ? (mayManage
                        ? 'An admin can view this business but not change it. Nothing was changed.'
                        : 'Your admin role can view this business but not change it. Nothing was changed.')
                    : 'Not authorized to act for this business.',
            },
        };
    }
    return { ok: true, effectiveRole, fullAccess, isRead, permissions: fullAccess ? ['*'] : [] };
}

// One audit row per request, however many times its handler asks who is acting.
const recordedActs = new WeakSet();

/**
 * Who changed a testing business through the admin scope: one AuditLog row
 * for the request (targetId is the business). The address is kept without its
 * query string.
 */
async function recordAdminAct(prisma, req, { user, businessProfileId, effectiveRole, method, path }) {
    if (req && typeof req === 'object') {
        if (recordedActs.has(req)) return;
        recordedActs.add(req);
    }
    await audit(prisma, {
        actorId: user.id,
        actorName: user.username || null,
        action: 'ADMIN_ACTED_IN_TESTING_BUSINESS',
        targetType: 'BUSINESS_PROFILE',
        targetId: businessProfileId,
        metadata: { method, path: String(path || '').split('?')[0], effectiveRole },
        ipAddress: (req && req.ip) || null,
    });
}

// The outlet id a converted route names (see requirePermission options.outlet).
async function outletIdFor(spec, req, scope) {
    let value = null;
    if (typeof spec === 'function') value = await spec(req, scope);
    else if (spec === 'optional') value = (req.params && req.params.locationId) || (req.query && req.query.locationId) || (req.body && req.body.locationId) || null;
    else if (typeof spec === 'string' && /^(param|query|body):/.test(spec)) {
        const [where, name] = spec.split(':');
        const source = where === 'param' ? req.params : where === 'query' ? req.query : req.body;
        value = source ? source[name] : null;
    }
    if (value === undefined || value === null || value === '') return null;
    return String(value).slice(0, 64);
}

/**
 * Express middleware factory: requirePermission(key)
 * Usage: router.post('/...', requirePermission('...'), wrap(...))
 *
 * `key` may be a list: requirePermission(['marketing.publish', 'reviews.respond'])
 * lets through anyone holding ANY of the keys. A broad key and the precise
 * key for one job sit side by side this way, so the owner can hand out just
 * that job (reply to reviews) without the broad right (publish anything).
 *
 * `options.outlet` names the outlet the route acts in (13 Dec 2026):
 *   'param:x' | 'query:x' | 'body:x'  the id is read from the request,
 *   'optional'                        locationId from param/query/body if any,
 *   (req, scope) => id                computed (may be async),
 *   'business'                        the default: whole-business rights only.
 * Set useAssignedRights on a converted route to use effective grants even
 * when an unrelated role covers the whole business.
 * A route that names its outlet is "converted": the outlet must belong to the
 * business, and a person limited to some outlets must hold the right AT that
 * outlet. A route that names nothing is unconverted. With
 * ACCESS_OUTLET_SCOPING on, a person limited to some outlets is refused
 * (OUTLET_FORBIDDEN) on every unconverted route. With it off (the default)
 * nothing changes for anyone on a route without `options.outlet`.
 */
function requirePermission(key, options = {}) {
    const keys = Array.isArray(key) ? key : [key];
    if (!keys.length || keys.some((k) => typeof k !== 'string' || !k)) {
        throw new Error('requirePermission needs a permission key or a non-empty list of keys.');
    }
    const required = keys.length === 1 ? keys[0] : keys;
    return async (req, res, next) => {
        try {
            if (!req.user?.id) {
                return res.status(401).json({ success: false, message: 'Authentication required.' });
            }

            const prisma = req.app.get('prisma');

            // r26/P0-1 — AUTHORITATIVE context resolution for BOTH owners and
            // ordinary employees. A caller-supplied businessProfileId is NEVER
            // trusted here: req.businessProfileId is honored only when it was
            // set by adminBusinessScope for a genuine ADMIN (req.adminBusinessScope),
            // which is the documented, validated impersonation path.
            const context = await resolveBusinessContext(prisma, req.user, {
                adminScoped: Boolean(req.adminBusinessScope),
                adminScopedBusinessId: req.adminBusinessScope?.businessProfileId ?? null,
                requestedBusinessId: req.adminBusinessScope ? null : requestedBusinessIdOf(req),
            });
            if (!context) {
                if (!req.adminBusinessScope && requestedBusinessIdOf(req)) {
                    return res.status(403).json({
                        success: false,
                        code: 'BUSINESS_NOT_ALLOWED',
                        message: 'You do not act for the business you named. Nothing was changed.',
                    });
                }
                return res.status(403).json({ success: false, message: 'No business context found for this account.' });
            }
            const businessProfileId = context.businessProfileId;
            const businessProfile = { userId: context.isBusinessOwner ? req.user.id : null };

            // Make the effective business explicit for downstream controllers.
            // Controllers must never trust a caller-supplied businessProfileId.
            req.businessProfileId = businessProfileId;
            req.businessContext = context;

            // Resource-level tenant guard for the legacy tax-preset PATCH route.
            // The route updates by bare id, so verify the target belongs to the
            // effective business before allowing the handler to run.
            if (req.method === 'PATCH' && /^\/tax-presets\/[^/]+$/.test(req.path)) {
                const preset = await prisma.businessTaxPreset.findFirst({
                    where: { id: req.params.id, businessProfileId },
                    select: { id: true },
                });
                if (!preset) {
                    return res.status(404).json({ success: false, message: 'Tax preset not found.' });
                }
            }

            const requestContext = {
                businessProfileId,
                user: req.user,
                isAdmin: Boolean(req.businessProfileId && req.user.role === 'ADMIN'),
                isBusinessOwner: context.isBusinessOwner || businessProfile.userId === req.user.id,
            };

            // Payroll still consumes the legacy request context while the
            // shift and EWA services consume the Business OS context. Keep
            // both stores in scope until their callers share one context API.
            const runAuthorized = () => runWithRequestContext(
                requestContext,
                () => runWithBusinessRequestContext(requestContext, next),
            );

            // r26 follow-up: downstream authority paths (addEmployee,
            // updateRole, updatePermissions) derive the actor's effective
            // permission set from req.resolvedPermissions — it is now set on
            // EVERY branch, so a handler never has to guess whether the
            // caller is an owner/admin.
            if (context.isAdminImpersonation) {
                const decision = await authorizeAdminImpersonation(prisma, req.user, req.method, context);
                if (!decision.ok) return res.status(decision.status).json(decision.body);
                if (!decision.isRead) {
                    logger.warn({
                        adminUserId: req.user.id,
                        effectiveRole: decision.effectiveRole,
                        businessProfileId,
                        method: req.method,
                        path: req.originalUrl,
                        permission: required,
                    }, '[requirePermission] admin impersonation mutation');
                    await recordAdminAct(prisma, req, {
                        user: req.user, businessProfileId, effectiveRole: decision.effectiveRole, method: req.method, path: req.originalUrl,
                    });
                }
                req.resolvedPermissions = decision.permissions;
                return runAuthorized();
            }

            let perms = await resolvePermissions(prisma, req.user.id, businessProfileId);
            req.resolvedPermissions = perms;

            // Outlet scope: only when the route names its outlet, or the
            // default-deny flag is on. Otherwise no extra work and no change.
            if (options.outlet || outletScopingEnabled()) {
                const scope = await resolveOutletScope(prisma, {
                    userId: req.user.id, businessProfileId, isOwner: context.isBusinessOwner,
                    strictAssignments: options.strictAssignments === true,
                });
                if (!options.outlet && scope.limited) {
                    return res.status(403).json({
                        success: false,
                        code: 'OUTLET_FORBIDDEN',
                        message: 'Your access is limited to some outlets and this action is not yet available at an outlet. Ask the business owner. Nothing was changed.',
                    });
                }
                let outletId = null;
                if (options.outlet) {
                    outletId = await outletIdFor(options.outlet, req, scope);
                    if (outletId) {
                        const outlet = await prisma.businessLocation.findFirst({
                            where: { id: outletId, businessProfileId },
                            select: { id: true },
                        });
                        // Unknown and another business's look the same.
                        if (!outlet && options.missingOutletNotFound === true) {
                            return res.status(404).json({ success: false, code: 'OUTLET_NOT_FOUND', message: 'That outlet is not available. Nothing was changed.' });
                        }
                        if (!outlet) return res.status(403).json({ success: false, code: 'OUTLET_FORBIDDEN', message: 'That outlet is not available to you. Nothing was changed.' });
                    } else if (options.outlet !== 'optional' && options.outlet !== 'business' && scope.limited) {
                        return res.status(400).json({ success: false, code: 'OUTLET_REQUIRED', message: 'Say which outlet this is for.' });
                    }
                    if (scope.limited && outletId && !scope.outletIds.includes(outletId)) {
                        return res.status(403).json({ success: false, code: 'OUTLET_FORBIDDEN', message: 'You do not have access to that outlet. Nothing was changed.' });
                    }
                    if (scope.limited || options.useAssignedRights) perms = scope.keysAt(outletId);
                }
                req.access = {
                    outletId,
                    can: (k, at) => scope.can(k, at === undefined ? outletId : at),
                    outletFilter: scope.outletFilter,
                    limits: scope.limits,
                };
                req.resolvedPermissions = perms;
            }

            if (perms.includes('*')) {
                return runAuthorized();
            }

            if (!keys.some((k) => perms.includes(k))) {
                return res.status(403).json({
                    success: false,
                    message: `You do not have permission to perform this action. Required: ${keys.join(' or ')}`,
                    requiredPermission: required,
                });
            }

            // Attach resolved permissions to req for downstream use
            req.resolvedPermissions = perms;
            runAuthorized();
        } catch (err) {
            logger.error('[requirePermission]', err);
            res.status(500).json({ success: false, message: 'Permission check failed.' });
        }
    };
}

module.exports = { requirePermission, resolvePermissions, resolveBusinessContext, authorizeAdminImpersonation, recordAdminAct };
