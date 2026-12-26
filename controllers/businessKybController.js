// controllers/businessKybController.js
// =============================================================================
// AZAMAN — BUSINESS KYB CONTROLLER (2026-06-16)
//
// HTTP layer for Know-Your-Business document submission and admin review.
// Mirrors vendorApplicationController.js. KYB document URLs are PRE-UPLOADED
// Cloudinary URLs sent from the frontend — this controller does NOT handle
// file uploads directly.
//
//   prisma = req.app.get('prisma'); userId = req.user.id;
//   success → { success: true, ... }; error → { success: false, message }.
// =============================================================================

const logger = require('../src/config/logger');
const bizNotificationService = require('../services/bizNotificationService');
const { auditAct, reasonOf } = require('../utils/audit');

const VALID_KYB_DOC_TYPES = new Set([
    'BUSINESS_REGISTRATION_CERT',
    'DIRECTOR_ID_FRONT',
    'DIRECTOR_ID_BACK',
    'TAX_IDENTIFICATION',
    'PROOF_OF_ADDRESS',
    'SELFIE_WITH_ID',
    'OTHER'
]);

// ── helpers ───────────────────────────────────────────────────────────────────

const papers = require('../services/privatePapers');
const { isTesting, isAdminLookingIn } = require('../services/testingBusiness');

// One of Azaman's own testing businesses is never verified, so nothing is
// submitted, reviewed or approved for it.
const TESTING_REFUSAL = Object.freeze({
    success: false,
    code: 'TESTING_BUSINESS_NOT_VERIFIED',
    message: 'This is a testing business. It works without verification and can never be verified.',
});

const OWNED = { id: true, businessName: true, kybStatus: true, isTesting: true };

/** Load the BusinessProfile owned by the calling user (null if none). */
async function _ownedProfile(prisma, userId) {
    return require('../services/ownedBusiness').findOwnedBusiness(prisma, userId, {
        select: OWNED,
    });
}

// =============================================================================
// 1. POST /api/business/kyb/submit — submit/replace KYB documents (owner only).
// =============================================================================
exports.submitKybDocuments = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        // An admin working in a testing business: the papers would otherwise
        // be filed for the admin's own business.
        if (req.adminBusinessScope && !isAdminLookingIn(req)) return res.status(409).json(TESTING_REFUSAL);
        const profile = await _ownedProfile(prisma, userId);
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You do not own a business profile.' });
        }
        if (isTesting(profile)) return res.status(409).json(TESTING_REFUSAL);
        if (profile.kybStatus === 'VERIFIED') {
            return res.status(400).json({ success: false, message: 'KYB already approved.' });
        }

        const { documents } = req.body;
        if (!Array.isArray(documents) || documents.length === 0) {
            return res.status(400).json({ success: false, message: 'documents must be a non-empty array.' });
        }
        if (documents.length > 10) {
            return res.status(400).json({ success: false, message: 'A maximum of 10 documents may be submitted at once.' });
        }
        for (const doc of documents) {
            if (!doc || !VALID_KYB_DOC_TYPES.has(doc.documentType)) {
                return res.status(400).json({
                    success: false,
                    message: `Each document needs a valid documentType. Valid: ${[...VALID_KYB_DOC_TYPES].join(', ')}`
                });
            }
            if (!doc.documentUrl || typeof doc.documentUrl !== 'string' || doc.documentUrl.trim().length === 0) {
                return res.status(400).json({ success: false, message: 'Each document needs a non-empty documentUrl.' });
            }
        }

        // Every paper is made private before anything is written, so a refused
        // one leaves nothing half sent.
        const ready = [];
        const skipped = [];
        for (const doc of documents) {
            // Skip documents already approved — don't overwrite a verified doc.
            const existing = await prisma.businessVerificationDocument.findUnique({
                where: {
                    businessProfileId_documentType: {
                        businessProfileId: profile.id,
                        documentType: doc.documentType
                    }
                },
                select: { id: true, status: true }
            });
            if (existing && existing.status === 'APPROVED') {
                skipped.push(doc.documentType);
                continue;
            }
            ready.push({ documentType: doc.documentType, sent: doc.documentUrl, documentUrl: await papers.acceptPaper(doc.documentUrl, userId) });
        }

        const savedDocs = [];
        for (const doc of ready) {
            const saved = await prisma.businessVerificationDocument.upsert({
                where: {
                    businessProfileId_documentType: {
                        businessProfileId: profile.id,
                        documentType: doc.documentType
                    }
                },
                create: {
                    businessProfileId: profile.id,
                    documentType: doc.documentType,
                    documentUrl: doc.documentUrl,
                    status: 'PENDING'
                },
                update: {
                    documentUrl: doc.documentUrl,
                    status: 'PENDING',
                    reviewedById: null,
                    reviewNotes: null,
                    reviewedAt: null
                }
            });
            savedDocs.push(papers.dressDocument(req, saved));
            void papers.dropFirstCopy(prisma, doc.sent.trim());
        }

        // Bump profile to PENDING if it was UNVERIFIED or REJECTED.
        let kybStatus = profile.kybStatus;
        if (profile.kybStatus === 'UNVERIFIED' || profile.kybStatus === 'REJECTED') {
            const updated = await prisma.businessProfile.update({
                where: { id: profile.id },
                data: { kybStatus: 'PENDING' },
                select: { kybStatus: true }
            });
            kybStatus = updated.kybStatus;
        }

        return res.status(201).json({ success: true, documents: savedDocs, skipped, kybStatus });
    } catch (err) {
        if (papers.answerPaperError(res, err)) return undefined;
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 2. GET /api/business/kyb/status — caller's KYB status + documents (owner only).
// =============================================================================
exports.getKybStatus = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const testing = await require('../services/businessActor').testingOwnerId(prisma, req);
        const profile = testing
            ? await prisma.businessProfile.findUnique({ where: { id: req.adminBusinessScope.businessProfileId }, select: OWNED })
            : await _ownedProfile(prisma, req.user.id);
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You do not own a business profile.' });
        }

        const documents = await prisma.businessVerificationDocument.findMany({
            where: { businessProfileId: profile.id },
            orderBy: { createdAt: 'desc' }
        });

        return res.status(200).json({
            success: true, kybStatus: profile.kybStatus, documents: documents.map((doc) => papers.dressDocument(req, doc)),
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 3. GET /api/admin/business-kyb — admin KYB review queue (FIFO, oldest first).
// =============================================================================
exports.getKybQueue = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const status = req.query.status || 'PENDING';
        const take = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
        const cursor = req.query.cursor;

        const rows = await prisma.businessProfile.findMany({
            where: { kybStatus: status, isTesting: false },
            take: take + 1,
            orderBy: { updatedAt: 'asc' },
            include: {
                verificationDocuments: true,
                user: { select: { id: true, username: true, email: true } }
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
        });

        const hasMore = rows.length > take;
        const businesses = (hasMore ? rows.slice(0, take) : rows).map((row) => ({
            ...row, verificationDocuments: (row.verificationDocuments || []).map((doc) => papers.dressDocument(req, doc)),
        }));
        const nextCursor = hasMore ? businesses[businesses.length - 1].id : null;

        return res.status(200).json({ success: true, businesses, hasMore, nextCursor });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 4. POST /api/admin/business-kyb/:documentId/review — review one document.
// =============================================================================
exports.reviewKybDocument = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { documentId } = req.params;
        const { status, reviewNotes } = req.body;

        if (status !== 'APPROVED' && status !== 'REJECTED') {
            return res.status(400).json({ success: false, message: 'status must be APPROVED or REJECTED.' });
        }

        const existing = await prisma.businessVerificationDocument.findUnique({
            where: { id: documentId },
            select: { id: true, status: true, documentType: true, businessProfile: { select: { bizId: true, isTesting: true } } }
        });
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Document not found.' });
        }
        if (isTesting(existing.businessProfile)) return res.status(409).json(TESTING_REFUSAL);

        const document = await prisma.$transaction(async (tx) => {
            const saved = await tx.businessVerificationDocument.update({
                where: { id: documentId },
                data: {
                    status,
                    reviewedById: req.user.id,
                    reviewNotes: reviewNotes ? String(reviewNotes).slice(0, 500) : null,
                    reviewedAt: new Date()
                }
            });
            await auditAct(tx, req, {
                action: status === 'APPROVED' ? 'APPROVE_BUSINESS_PAPER' : 'REFUSE_BUSINESS_PAPER',
                targetType: 'BUSINESS', targetId: existing.businessProfile.bizId,
                metadata: { documentId, documentType: existing.documentType, from: existing.status, to: status, reason: reasonOf(reviewNotes) },
            });
            return saved;
        });

        return res.status(200).json({ success: true, document: papers.dressDocument(req, document) });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 5. POST /api/admin/business-kyb/:bizId/approve — approve the whole business.
// =============================================================================
exports.approveBusinessKyb = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId } = req.params;

        const profile = await prisma.businessProfile.findFirst({
            where: { bizId },
            include: { verificationDocuments: true }
        });
        if (!profile) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }

        if (isTesting(profile)) return res.status(409).json(TESTING_REFUSAL);

        const unresolved = profile.verificationDocuments.filter(
            (d) => d.status === 'PENDING' || d.status === 'REJECTED'
        );
        if (unresolved.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'All documents must be APPROVED before the business can be verified.',
                unresolved: unresolved.map((d) => ({ documentType: d.documentType, status: d.status }))
            });
        }

        // A business that sent no papers can pass only with a written reason,
        // which stays in the audit log beside the name of whoever decided it.
        const reason = reasonOf(req.body?.reason);
        if (profile.verificationDocuments.length === 0 && (reason?.length ?? 0) < 10) {
            return res.status(400).json({
                success: false, code: 'REASON_NEEDED',
                message: 'This business sent no papers. Write why it can be verified without them.',
            });
        }

        const updated = await prisma.$transaction(async (tx) => {
            const saved = await tx.businessProfile.update({
                // Not one marked as testing while this was being reviewed.
                where: { id: profile.id, isTesting: false },
                data: { kybStatus: 'VERIFIED', isVerified: true, verifiedAt: new Date() }
            });
            await auditAct(tx, req, {
                action: 'VERIFY_BUSINESS', targetType: 'BUSINESS', targetId: bizId,
                metadata: { businessName: profile.businessName, from: profile.kybStatus, to: 'VERIFIED', papers: profile.verificationDocuments.length, reason },
            });
            return saved;
        });

        const notificationService = req.app.get('notificationService');
        if (notificationService) {
            setImmediate(() => {
                notificationService.sendNotification({
                    userId: profile.userId,
                    title: 'Business Verified!',
                    body: 'Your KYB documents have been approved. Your business is now publicly visible and can receive orders.',
                    category: 'GENERAL',
                    actionPayload: { action: 'BUSINESS_KYB_RESULT', decision: 'APPROVED' }
                }).catch((e) => logger.error({ err: e }, '[approveBusinessKyb] notification'));
            });
        }

        // Persistent owner-facing feed entry.
        setImmediate(() => {
            bizNotificationService.createNotification(prisma, {
                businessProfileId: profile.id,
                type: 'KYB_STATUS_CHANGED',
                title: 'Business Verified',
                body: 'Your KYB documents were approved — your business is now verified and publicly visible.',
                metadata: { decision: 'APPROVED', kybStatus: 'VERIFIED' }
            });
        });
        const io = req.app.get('socketio');
        if (io) io.to(`user_${profile.userId}`).emit('biz_notification', { type: 'KYB_STATUS_CHANGED' });

        return res.status(200).json({ success: true, business: updated });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 6. POST /api/admin/business-kyb/:bizId/reject — refuse the business, or take
//    back the verification of one that has it. Either way it is not verified
//    afterwards, and the owner is told why.
// =============================================================================
exports.rejectBusinessKyb = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId } = req.params;
        const { reason } = req.body;

        if (!reason || String(reason).trim().length === 0) {
            return res.status(400).json({ success: false, message: 'reason is required.' });
        }

        const profile = await prisma.businessProfile.findFirst({
            where: { bizId },
            select: { id: true, userId: true, businessName: true, kybStatus: true, isVerified: true, isTesting: true }
        });
        if (!profile) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }
        if (isTesting(profile)) return res.status(409).json(TESTING_REFUSAL);

        const takenBack = profile.isVerified;
        await prisma.$transaction(async (tx) => {
            await tx.businessProfile.update({
                where: { id: profile.id },
                data: { kybStatus: 'REJECTED', isVerified: false, verifiedAt: null }
            });
            await tx.businessVerificationDocument.updateMany({
                where: { businessProfileId: profile.id, status: 'PENDING' },
                data: { status: 'REJECTED' }
            });
            await auditAct(tx, req, {
                action: takenBack ? 'TAKE_BACK_VERIFICATION' : 'REFUSE_BUSINESS', targetType: 'BUSINESS', targetId: bizId,
                metadata: { businessName: profile.businessName, from: profile.kybStatus, to: 'REJECTED', reason: reasonOf(reason) },
            });
        });
        const title = takenBack ? 'Your business is no longer verified' : 'Your business papers were not accepted';

        const notificationService = req.app.get('notificationService');
        if (notificationService) {
            setImmediate(() => {
                notificationService.sendNotification({
                    userId: profile.userId,
                    title,
                    body: String(reason).slice(0, 100),
                    category: 'GENERAL',
                    actionPayload: { action: 'BUSINESS_KYB_RESULT', decision: 'REJECTED' }
                }).catch((e) => logger.error({ err: e }, '[rejectBusinessKyb] notification'));
            });
        }

        // Persistent owner-facing feed entry.
        setImmediate(() => {
            bizNotificationService.createNotification(prisma, {
                businessProfileId: profile.id,
                type: 'KYB_STATUS_CHANGED',
                title,
                body: String(reason).slice(0, 480),
                metadata: { decision: 'REJECTED', kybStatus: 'REJECTED' }
            });
        });
        const io = req.app.get('socketio');
        if (io) io.to(`user_${profile.userId}`).emit('biz_notification', { type: 'KYB_STATUS_CHANGED' });

        return res.status(200).json({ success: true, takenBack });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};
