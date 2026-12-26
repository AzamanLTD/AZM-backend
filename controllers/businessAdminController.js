// controllers/businessAdminController.js
// =============================================================================
// WS4 — ADMIN BUSINESS MANAGEMENT
//
// Admin Portal endpoints to list and moderate BusinessProfiles. Mounted under
// /api/admin (routes/adminRoutes.js), which already enforces protect + adminOnly
// globally — so these handlers do not re-check the role.
//
//   GET  /api/admin/businesses                     paginated list (+ filters)
//   POST /api/admin/businesses/:bizId/suspend      body: { reason }
const logger = require('../src/config/logger');
//   POST /api/admin/businesses/:bizId/unsuspend
//   PUT  /api/admin/businesses/:bizId/featured     body: { featured, featuredUntil? }
//   PUT  /api/admin/businesses/:bizId/testing      body: { testing }
//   PATCH /api/admin/businesses/:bizId/name        body: { businessName }  (testing businesses)
//   GET, POST /api/admin/testing-businesses        Azaman's own testing businesses
//
// :bizId is the public BIZ-XXXXXXXXX identifier (BusinessProfile.bizId), not the
// internal uuid.
// =============================================================================

const { audit, actorOf, auditAct, reasonOf } = require('../utils/audit');

// The owner's account as an admin business list or page may show it. Every
// verified admin role may list businesses and look in on one (the business
// portal's chooser loads the list), but the owner's contact details (their
// account email) go only to a role holding users.view, as the user list and
// the KYB queue do. Without it they are left out, not sent empty, and the
// answer says so (contactsHidden: true).
const ownerView = (req) => {
    const { adminRoleHolds } = require('../middleware/requireEffectivePermission');
    const contacts = adminRoleHolds(req, 'users.view');
    return {
        contactsHidden: !contacts,
        select: { id: true, username: true, ...(contacts ? { email: true } : {}) },
    };
};
exports.ownerView = ownerView;

// What is typed can be the business or whoever owns it: a name, an Azaman ID,
// and for a role that may see contacts, an email or a phone number written
// with or without its 0 or 233.
function searchFor(q, { contactsHidden }) {
    const text = typeof q === 'string' ? q.trim().slice(0, 100) : '';
    if (!text) return null;
    const contains = { contains: text, mode: 'insensitive' };
    const digits = text.replace(/\D/g, '');
    const phone = /^\+?[\d\s()-]+$/.test(text) && digits.length >= 6 ? digits.replace(/^(00)?233|^0/, '') : null;
    const owner = [
        { username: contains }, { displayName: contains }, { azamanId: contains },
        ...(contactsHidden ? [] : [{ email: contains }, ...(phone ? [{ phoneNumber: { contains: phone } }] : [])]),
    ];
    return [{ businessName: contains }, { bizId: contains }, { user: { is: { OR: owner } } }];
}
exports.searchFor = searchFor;

// The public store page is cached: a business taken down, brought back, marked
// or renamed must show it at once.
const refreshPublicPage = (businessProfileId) => require('../services/storefrontRenderService').invalidateCache(businessProfileId);

// GET /api/admin/businesses?page=&limit=&kybStatus=&suspended=&testing=&q=
exports.getBusinesses = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const skip = (page - 1) * limit;

        const where = {};
        if (req.query.kybStatus) {
            const VALID = ['UNVERIFIED', 'PENDING', 'VERIFIED', 'REJECTED'];
            const upper = String(req.query.kybStatus).toUpperCase();
            if (!VALID.includes(upper)) {
                return res.status(400).json({ success: false, message: `kybStatus must be one of: ${VALID.join(', ')}` });
            }
            where.kybStatus = upper;
        }
        if (req.query.suspended != null) {
            where.isSuspended = String(req.query.suspended) === 'true';
        }
        if (req.query.testing != null) {
            where.isTesting = String(req.query.testing) === 'true';
        }
        if (req.query.category) where.category = String(req.query.category).toUpperCase();
        const owner = ownerView(req);
        const words = searchFor(req.query.q, owner);
        if (words) where.OR = words;

        const [rows, total] = await Promise.all([
            prisma.businessProfile.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
                select: {
                    id: true,
                    bizId: true,
                    businessName: true, isTesting: true,
                    logoUrl: true,
                    category: true,
                    kybStatus: true,
                    isVerified: true,
                    isSuspended: true,
                    suspendReason: true,
                    isFeatured: true,
                    featuredUntil: true,
                    totalEscrows: true,
                    completedEscrows: true,
                    totalVolume: true,
                    createdAt: true,
                    user: { select: owner.select },
                },
            }),
            prisma.businessProfile.count({ where }),
        ]);

        // `featured` is the marketplace read rule (services/marketplace/
        // featuredBusiness): what the app shows now, next to the stored flag.
        const { isFeaturedNow } = require('../services/marketplace/featuredBusiness');
        const now = new Date();
        const businesses = rows.map(({ user, ...b }) => ({ ...b, featured: isFeaturedNow(b, now), owner: user }));

        return res.status(200).json({
            success: true,
            businesses,
            contactsHidden: owner.contactsHidden,
            total,
            page,
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        });
    } catch (error) {
        logger.error({ err: error }, '[getBusinesses] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/admin/businesses/:bizId/suspend  body: { reason }
exports.suspendBusiness = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const { bizId } = req.params;
        const reason = req.body && req.body.reason ? String(req.body.reason).slice(0, 500) : null;

        const biz = await prisma.businessProfile.findUnique({ where: { bizId }, select: { id: true, userId: true, isSuspended: true } });
        if (!biz) return res.status(404).json({ success: false, message: 'Business not found.' });
        if (biz.isSuspended) {
            return res.status(409).json({ success: false, message: 'Business is already suspended.' });
        }

        const updated = await prisma.businessProfile.update({
            where: { id: biz.id },
            data: { isSuspended: true, suspendReason: reason },
            select: { id: true, bizId: true, businessName: true, isTesting: true, isSuspended: true, suspendReason: true },
        });

        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username, action: 'BUSINESS_SUSPENDED',
            targetType: 'BUSINESS_PROFILE', targetId: biz.id, metadata: { bizId: updated.bizId, reason }, ipAddress: req.ip,
        });
        await refreshPublicPage(biz.id);

        if (io) io.to(`user_${biz.userId}`).emit('business_suspended', { bizId: updated.bizId, reason });
        return res.status(200).json({ success: true, business: updated });
    } catch (error) {
        logger.error({ err: error }, '[suspendBusiness] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// PUT /api/admin/businesses/:bizId/featured
//   body: { featured: true, featuredUntil?: ISO date-time | null }
//       | { featured: false }
//
// Sets or clears the marketplace banner flag. A business is shown as featured
// while the flag is on and featuredUntil is null or still ahead
// (services/marketplace/featuredBusiness). The change and its AuditLog row
// (BUSINESS_FEATURED / BUSINESS_UNFEATURED, with before and after) commit
// together. Guarded by business.manage in routes/adminRoutes.js.
// =============================================================================
exports.setBusinessFeatured = async (req, res) => {
    const prisma = req.app.get('prisma');
    const {
        FeaturedBusinessError, parseFeaturedRequest, setBusinessFeatured,
    } = require('../services/marketplace/featuredBusiness');
    try {
        const { isFeatured, featuredUntil } = parseFeaturedRequest(req.body);
        const business = await setBusinessFeatured(prisma, {
            bizId: req.params.bizId,
            isFeatured,
            featuredUntil,
            actor: req.user,
            ipAddress: req.ip,
        });
        return res.status(200).json({ success: true, business });
    } catch (error) {
        if (error instanceof FeaturedBusinessError) {
            return res.status(error.status).json({ success: false, code: error.code, message: error.message });
        }
        logger.error({ err: error }, '[setBusinessFeatured] error');
        return res.status(500).json({ success: false, message: 'The featured flag could not be changed. Try again.' });
    }
};

// =============================================================================
// Azaman's own testing businesses (services/testingBusiness). All guarded by
// business.manage in routes/adminRoutes.js; each change and its AuditLog row
// commit together.
//
// PUT   /api/admin/businesses/:bizId/testing  { testing: true|false }
// PATCH /api/admin/businesses/:bizId/name     { businessName }  (testing only)
// GET   /api/admin/testing-businesses         the five verticals and the one each has
// POST  /api/admin/testing-businesses         { vertical, businessName? }
// =============================================================================
const testing = require('../services/testingBusiness');

const testingRoute = (name, failed, run) => async (req, res) => {
    try {
        return await run(req, res, req.app.get('prisma'));
    } catch (error) {
        if (error instanceof testing.TestingBusinessError) {
            return res.status(error.status).json({ success: false, code: error.code, message: error.message });
        }
        logger.error({ err: error }, `[${name}] error`);
        return res.status(500).json({ success: false, message: failed });
    }
};

exports.setBusinessTesting = testingRoute('setBusinessTesting', 'The testing mark could not be changed. Try again.', async (req, res, prisma) => {
    const business = await testing.setTestingMark(prisma, {
        bizId: req.params.bizId, testing: req.body && req.body.testing, actor: req.user, ipAddress: req.ip,
    });
    await refreshPublicPage(business.id);
    return res.status(200).json({ success: true, business });
});

exports.renameTestingBusiness = testingRoute('renameTestingBusiness', 'The name could not be changed. Try again.', async (req, res, prisma) => {
    const business = await testing.renameTestingBusiness(prisma, {
        bizId: req.params.bizId, businessName: req.body && req.body.businessName, actor: req.user, ipAddress: req.ip,
    });
    await refreshPublicPage(business.id);
    return res.status(200).json({ success: true, business });
});

exports.listTestingBusinesses = testingRoute('listTestingBusinesses', 'The testing businesses could not be loaded. Try again.', async (req, res, prisma) => {
    const verticals = await require('../services/testingBusinessStarter').listVerticals(prisma);
    return res.status(200).json({ success: true, verticals });
});

exports.createTestingBusiness = testingRoute('createTestingBusiness', 'The testing business could not be made. Check the list before trying again.', async (req, res, prisma) => {
    const result = await require('../services/testingBusinessStarter').createTestingBusiness(prisma, {
        body: req.body, actor: req.user, ipAddress: req.ip,
    });
    return res.status(201).json({ success: true, ...result });
});

// POST /api/admin/businesses/:bizId/unsuspend
exports.unsuspendBusiness = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const { bizId } = req.params;

        const biz = await prisma.businessProfile.findUnique({ where: { bizId }, select: { id: true, userId: true, isSuspended: true } });
        if (!biz) return res.status(404).json({ success: false, message: 'Business not found.' });
        if (!biz.isSuspended) {
            return res.status(409).json({ success: false, message: 'Business is not suspended.' });
        }

        const updated = await prisma.businessProfile.update({
            where: { id: biz.id },
            data: { isSuspended: false, suspendReason: null },
            select: { id: true, bizId: true, businessName: true, isTesting: true, isSuspended: true, suspendReason: true },
        });

        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username, action: 'BUSINESS_UNSUSPENDED',
            targetType: 'BUSINESS_PROFILE', targetId: biz.id, metadata: { bizId: updated.bizId }, ipAddress: req.ip,
        });
        await refreshPublicPage(biz.id);

        if (io) io.to(`user_${biz.userId}`).emit('business_unsuspended', { bizId: updated.bizId });
        return res.status(200).json({ success: true, business: updated });
    } catch (error) {
        logger.error({ err: error }, '[unsuspendBusiness] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// DELETE /api/admin/businesses/:bizId
//
// Hard-deletes a BusinessProfile by its BIZ-XXXXXXXXX public identifier.
// This cascades to all child records via Prisma's onDelete: Cascade relations
// (products, orders, locations, invoices, reviews, ad posts, etc.).
//
// Guards:
//   - 404 if bizId not found
//   - 409 if the business has any PENDING / IN_PROGRESS / ESCROW / DISPUTED
//     escrow tickets — admin must resolve those before deleting to avoid
//     orphaning funds.
// =============================================================================
exports.deleteBusiness = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const { bizId } = req.params;

        const biz = await prisma.businessProfile.findUnique({
            where: { bizId },
            select: { id: true, userId: true, businessName: true },
        });
        if (!biz) return res.status(404).json({ success: false, message: 'Business not found.' });

        // Guard: open tickets with active funds. TicketStatus enum only has
        // OPEN / CLOSED / CANCELLED — so we block on OPEN only.
        const openTickets = await prisma.ticket.count({
            where: {
                businessProfileId: biz.id,
                status: 'OPEN',
            },
        });
        if (openTickets > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${openTickets} active ticket(s) still open on this business. Resolve them first.`,
            });
        }

        // Hard delete — all cascade relations handle child records automatically
        await prisma.$transaction(async (tx) => {
            await auditAct(tx, req, {
                action: 'DELETE_BUSINESS', targetType: 'BUSINESS', targetId: bizId,
                metadata: { businessName: biz.businessName, ownerId: biz.userId, reason: reasonOf(req.body?.reason) },
            });
            await tx.businessProfile.delete({ where: { id: biz.id } });
        });

        if (io) io.to(`user_${biz.userId}`).emit('business_deleted', { bizId });

        return res.status(200).json({
            success: true,
            message: `Business "${biz.businessName}" (${bizId}) permanently deleted.`,
        });
    } catch (error) {
        logger.error({ err: error }, '[deleteBusiness] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// DELETE /api/admin/ad-posts/:id
//
// Admin-level hard delete of a BusinessAdPost by UUID. Bypasses the
// normal ownership check (which requires the caller to have a business profile).
//
// Guards:
//   - 404 if not found
// =============================================================================
exports.deleteAdPost = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { id } = req.params;

        const post = await prisma.businessAdPost.findUnique({
            where: { id },
            select: { id: true, title: true, businessProfileId: true },
        });
        if (!post) return res.status(404).json({ success: false, message: 'Ad post not found.' });

        const AdPostService = require('../services/marketplace/adPostService');
        await new AdPostService(prisma).deleteAdPost(id, post.businessProfileId);
        await audit(prisma, {
            ...actorOf(req), action: 'DELETE_AD', targetType: 'AD_POST', targetId: id,
            metadata: { title: post.title, businessProfileId: post.businessProfileId, reason: reasonOf(req.body?.reason) },
        });

        return res.status(200).json({
            success: true,
            message: `Ad post "${post.title}" deleted.`,
        });
    } catch (error) {
        logger.error({ err: error }, '[deleteAdPost] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};
