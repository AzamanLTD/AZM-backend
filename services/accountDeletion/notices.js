// services/accountDeletion/notices.js
// =============================================================================
// The three notices around a deletion: asked, cancelled, erased. Each goes out
// through the notification services the app already has (in-app and push through
// the notification service, email through the email service); this module
// calls no provider itself. A notice that fails is logged and never undoes or
// holds up the deletion.
//
// createNotifier({ notificationService, emailService }) returns the object the
// controller and worker use. Tests pass fakes.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');

const ROUTE = '/settings/delete-account';

function createNotifier({ notificationService, emailService } = {}) {
    const push = async (userId, title, body, action) => {
        if (!notificationService || typeof notificationService.sendNotification !== 'function') return false;
        try {
            await notificationService.sendNotification({
                userId, title, body, category: 'SECURITY_ACCOUNT', actionPayload: { route: ROUTE, action },
            });
            return true;
        } catch (err) {
            logger.warn({ err }, '[accountDeletion] in-app notice failed');
            return false;
        }
    };
    const mail = async (to, subject, text) => {
        if (!emailService || typeof emailService.send !== 'function' || !to) return false;
        try {
            const sent = await emailService.send({ to, subject, text });
            // Without a provider the live server sends nothing and says so.
            return sent?.success !== false;
        } catch (err) {
            logger.warn({ err }, '[accountDeletion] email notice failed');
            return false;
        }
    };
    const day = (d) => new Date(d).toISOString().slice(0, 10);

    return {
        async requested({ userId, email, scheduledFor }) {
            // No scheduledFor while the dry run is on: nobody is erased yet, so no date is promised.
            const body = scheduledFor
                ? `Your Azaman account will be deleted on ${day(scheduledFor)}. Until then you can cancel in Settings. While a deletion is requested, new orders, bookings and payments are paused. If this was not you, cancel it now and change your password.`
                : 'We have recorded your request to delete your Azaman account. Deletion is not switched on yet, so nothing will happen until it is; we will tell you first. You can cancel in Settings. If this was not you, cancel it now and change your password.';
            await push(userId, 'Account deletion requested', body, 'ACCOUNT_DELETION_REQUESTED');
            await mail(email, 'Your Azaman account will be deleted', `${body}\n\nMoney records are kept as the law requires, without your name or contact details.`);
        },
        async cancelled({ userId, email }) {
            const body = 'Your account deletion was cancelled. Your account is unchanged.';
            await push(userId, 'Account deletion cancelled', body, 'ACCOUNT_DELETION_CANCELLED');
            await mail(email, 'Your Azaman account deletion was cancelled', body);
        },
        // The person's inbox is erased with the account, so this one goes by email only.
        async erased({ email }) {
            await mail(email, 'Your Azaman account has been deleted',
                'Your Azaman account has been deleted and your personal details removed. Records of money movements are kept as the law requires, without your name or contact details. This is the last message we will send you.');
        },
        // The worker could not erase because something is open. Once per change.
        async blocked({ userId, email, blockers }) {
            const body = `Your account deletion is waiting: ${blockers.map((b) => b.message).join(' ')} It will go ahead once this is cleared.`;
            await push(userId, 'Account deletion is waiting', body, 'ACCOUNT_DELETION_BLOCKED');
            await mail(email, 'Your Azaman account deletion is waiting', body);
        },
    };
}

module.exports = { createNotifier, ROUTE };
