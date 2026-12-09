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
//
// :bizId is the public BIZ-XXXXXXXXX identifier (BusinessProfile.bizId), not the
// internal uuid.
// =============================================================================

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

// GET /api/admin/businesses?page=&limit=&kybStatus=&suspended=&q=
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
        if (req.query.q) {
            where.OR = [
                { businessName: { contains: String(req.query.q), mode: 'insensitive' } },
                { bizId: { contains: String(req.query.q), mode: 'insensitive' } },
            ];
        }

        const owner = ownerView(req);
        const [rows, total] = await Promise.all([
            prisma.businessProfile.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
                select: {
                    id: true,
                    bizId: true,
                    businessName: true,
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
            select: { id: true, bizId: true, businessName: true, isSuspended: true, suspendReason: true },
        });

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

// PATCH /api/admin/businesses/:bizId/till { cashAllowed: true|false }
// Stop (or allow again) cash at the till for one business. Stored in
// businessMeta.adminTill.cashAllowed (absent means allowed), with its audit
// row in the same transaction: if the audit row cannot be written, nothing
// changes. :bizId is the BIZ-… id; the profile id is accepted too.
// Answers { success, business: { id, bizId, businessName, adminTill: { cashAllowed } } }.
exports.setBusinessTill = async (req, res) => {
    const prisma = req.app.get('prisma');
    const { mergeBusinessMeta, readBusinessTill } = require('../services/businessOS/tillSettings');
    const { audit } = require('../utils/audit');
    const cashAllowed = req.body ? req.body.cashAllowed : undefined;
    if (typeof cashAllowed !== 'boolean') {
        return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'cashAllowed must be true or false.' });
    }
    try {
        const key = String(req.params.bizId || '');
        const business = await prisma.$transaction(async (tx) => {
            const before = await tx.businessProfile.findFirst({
                where: { OR: [{ bizId: key }, { id: key }] },
                select: { id: true, bizId: true, businessName: true },
            });
            if (!before) return null;
            const { adminTill: was } = await readBusinessTill(tx, before.id);
            await mergeBusinessMeta(tx, before.id, 'adminTill', { cashAllowed });
            await audit(tx, {
                actorId: req.user && req.user.id,
                actorName: req.user && req.user.username,
                action: cashAllowed ? 'BUSINESS_TILL_CASH_ALLOWED' : 'BUSINESS_TILL_CASH_STOPPED',
                targetType: 'BUSINESS_PROFILE',
                targetId: before.id,
                metadata: {
                    bizId: before.bizId,
                    before: { cashAllowed: was.cashAllowed !== false },
                    after: { cashAllowed },
                },
                ipAddress: req.ip || null,
            }, { throwOnError: true });
            return { ...before, adminTill: { cashAllowed } };
        });
        if (!business) return res.status(404).json({ success: false, code: 'BUSINESS_NOT_FOUND', message: 'Business not found.' });
        return res.status(200).json({ success: true, business });
    } catch (error) {
        logger.error({ err: error }, '[setBusinessTill] error');
        return res.status(500).json({ success: false, message: 'Cash at the till could not be changed. Try again.' });
    }
};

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
            select: { id: true, bizId: true, businessName: true, isSuspended: true, suspendReason: true },
        });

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
        await prisma.businessProfile.delete({ where: { id: biz.id } });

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

        await prisma.businessAdPost.delete({ where: { id } });

        return res.status(200).json({
            success: true,
            message: `Ad post "${post.title}" deleted.`,
        });
    } catch (error) {
        logger.error({ err: error }, '[deleteAdPost] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};
