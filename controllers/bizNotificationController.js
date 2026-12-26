// controllers/bizNotificationController.js
// =============================================================================
// AZAMAN — BUSINESS NOTIFICATION CONTROLLER (2026-06-17)
//
// HTTP layer for the notices of a business, in the Business Portal and the app.
// Mirrors businessProductController.js / businessOrderController.js:
//   prisma = req.app.get('prisma'); io = req.app.get('socketio');
//   userId = req.user.id;
//   success → { success: true, ... }; error → { success: false, message }.
//
// A notice can only be read by the business it belongs to: its owner, and the
// staff whose work it is.
// =============================================================================

const logger = require('../src/config/logger');
const bizNotificationService = require('../services/bizNotificationService');

// ── helpers ───────────────────────────────────────────────────────────────────

/**
 * Whose notices the caller reads. The owner reads all of them; a member of staff
 * reads those of the work they hold a right for, with their own "read" marks.
 * The feed also carries money received, penalties and why papers were refused,
 * so a right to see notices alone opens nothing (services/businessNoticeReaders).
 */
const { readerOf } = require('../services/businessNoticeReaders');
const NOBODY = { success: false, message: 'There are no business notices for you here.' };

// =============================================================================
// 1. GET /api/business/notifications — paginated feed + unread count.
// =============================================================================
exports.getNotifications = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const reader = await readerOf(prisma, req);
        if (!reader) return res.status(403).json(NOBODY);

        const { limit, cursor, unreadOnly } = req.query;
        const result = await bizNotificationService.getNotifications(prisma, reader.businessProfileId, {
            limit,
            cursor,
            unreadOnly
        }, reader.staff);

        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 2. GET /api/business/notifications/unread-count — badge value.
// =============================================================================
exports.getUnreadCount = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const reader = await readerOf(prisma, req);
        if (!reader) return res.status(403).json(NOBODY);

        const count = await bizNotificationService.getUnreadCount(prisma, reader.businessProfileId, reader.staff);
        return res.status(200).json({ success: true, count });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 3. POST /api/business/notifications/read/:id — mark one read, for this person.
// =============================================================================
exports.markAsRead = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const reader = await readerOf(prisma, req);
        if (!reader) return res.status(403).json(NOBODY);

        const notification = await bizNotificationService.markAsRead(prisma, req.params.id, reader.businessProfileId, reader.staff);

        // Multi-device badge sync — best-effort, never fatal.
        try {
            if (io) {
                io.to(`user_${req.user.id}`).emit('biz_notifications_updated', {
                    type: 'MARKED_READ',
                    notificationId: req.params.id
                });
            }
        } catch (sockErr) {
            logger.error({ err: sockErr }, '[bizNotification.markAsRead] socket emit non-fatal');
        }

        return res.status(200).json({ success: true, notification });
    } catch (err) {
        const code = err.message === 'Notification not found.' ? 404 : 400;
        return res.status(code).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 4. POST /api/business/notifications/read-all — mark all read, for this person.
// =============================================================================
exports.markAllAsRead = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const reader = await readerOf(prisma, req);
        if (!reader) return res.status(403).json(NOBODY);

        const result = await bizNotificationService.markAllAsRead(prisma, reader.businessProfileId, reader.staff);

        try {
            if (io) {
                io.to(`user_${req.user.id}`).emit('biz_notifications_updated', {
                    type: 'MARKED_ALL_READ',
                    affected: result.updated
                });
            }
        } catch (sockErr) {
            logger.error({ err: sockErr }, '[bizNotification.markAllAsRead] socket emit non-fatal');
        }

        return res.status(200).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};
