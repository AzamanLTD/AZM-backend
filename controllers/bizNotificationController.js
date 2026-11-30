// controllers/bizNotificationController.js
// =============================================================================
// AZAMAN — BUSINESS NOTIFICATION CONTROLLER (2026-06-17)
//
// HTTP layer for the owner-facing notification feed in the Business Portal.
// Mirrors businessProductController.js / businessOrderController.js:
//   prisma = req.app.get('prisma'); io = req.app.get('socketio');
//   userId = req.user.id;
//   success → { success: true, ... }; error → { success: false, message }.
//
// Every endpoint is owner-scoped: the caller must own a BusinessProfile, and a
// notification can only be read by the business it belongs to.
// =============================================================================

const logger = require('../src/config/logger');
const bizNotificationService = require('../services/bizNotificationService');
const { resolveBusinessActor } = require('../services/businessActor');

// ── helpers ───────────────────────────────────────────────────────────────────

// The right the staff permission templates grant for the notification feed
// (config/permissionTemplates.js). The owner holds every right.
const NOTIFICATIONS_VIEW = ['notifications.view'];

/**
 * The business whose notifications the caller may read and mark: the one
 * they own, or the one they work at while holding notifications.view
 * (services/businessActor). null otherwise. This used to be the owner's
 * business only, so staff granted notifications.view were answered 403
 * "You do not own a business profile.". `user` is the authenticated user.
 */
async function _ownedProfile(prisma, user) {
    const actor = await resolveBusinessActor(prisma, user, { anyOf: NOTIFICATIONS_VIEW });
    return actor ? { id: actor.businessProfileId } : null;
}

const NO_ACCESS = 'You do not have access to the business notifications.';

// =============================================================================
// 1. GET /api/business/notifications — paginated feed + unread count.
// =============================================================================
exports.getNotifications = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await _ownedProfile(prisma, req.user);
        if (!profile) {
            return res.status(403).json({ success: false, message: NO_ACCESS });
        }

        const { limit, cursor, unreadOnly } = req.query;
        const result = await bizNotificationService.getNotifications(prisma, profile.id, {
            limit,
            cursor,
            unreadOnly
        });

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
        const profile = await _ownedProfile(prisma, req.user);
        if (!profile) {
            return res.status(403).json({ success: false, message: NO_ACCESS });
        }

        const count = await bizNotificationService.getUnreadCount(prisma, profile.id);
        return res.status(200).json({ success: true, count });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 3. POST /api/business/notifications/read/:id — mark one read (owner only).
// =============================================================================
exports.markAsRead = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const profile = await _ownedProfile(prisma, req.user);
        if (!profile) {
            return res.status(403).json({ success: false, message: NO_ACCESS });
        }

        const notification = await bizNotificationService.markAsRead(prisma, req.params.id, profile.id);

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
// 4. POST /api/business/notifications/read-all — bulk clear (owner only).
// =============================================================================
exports.markAllAsRead = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const profile = await _ownedProfile(prisma, req.user);
        if (!profile) {
            return res.status(403).json({ success: false, message: NO_ACCESS });
        }

        const result = await bizNotificationService.markAllAsRead(prisma, profile.id);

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
