// utils/firebaseService.js
// =============================================================================
// Firebase Admin SDK — MODULAR API (v14).
//
// firebase-admin v14 REMOVED the legacy namespaced API: the default export
// no longer exposes `apps`, `credential` or `messaging()` (the previous
// `admin.apps.length` guard crashed on the live service with "Cannot read
// properties of undefined (reading 'length')"). Everything now goes through
// the supported modular entry points:
//   - firebase-admin/app      → initializeApp, getApps, cert
//   - firebase-admin/messaging → getMessaging
//   (controllers/ssoController.js uses firebase-admin/auth → getAuth)
//
// Starting it, and its credential: utils/firebaseApp.js.
//
// Missing, malformed or invalid credentials fail SAFE: the server boots
// normally and push notifications are simply disabled. Credential VALUES
// are never logged — only the error message.
// =============================================================================

const logger = require('../src/config/logger');
const providerActivity = require('../src/observability/providerActivity');
const { getApps } = require('firebase-admin/app');
const { initializeFirebase, _parseServiceAccount } = require('./firebaseApp');
const { getMessaging } = require('firebase-admin/messaging');

// Boot behavior preserved: initialize once at module load, fail-safe.
initializeFirebase();

// What the push service answers for an address no phone uses any more.
const GONE = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

// The same name stands in the app.
const ALERTS_CHANNEL = 'azaman_alerts';

/**
 * Send a Push Notification to a specific device
 * @param {string} fcmToken - The user's device token from Flutter
 * @param {string} title - The notification title (e.g. "New Order")
 * @param {string} body - The notification message (e.g. "Buyer wants to trade $50")
 * @param {object} data - Optional custom data (e.g. { tradeId: "123" })
 */
const sendPushNotification = async (fcmToken, title, body, data = {}) => {
    // Safety check: If no token or Firebase failed to load, stop.
    // getApps().length is the v14 modular readiness check.
    if (!fcmToken || getApps().length === 0) {
        logger.warn('⚠️ Cannot send notification: Missing Token or Firebase not init.');
        return;
    }

    const message = {
        token: fcmToken,
        notification: {
            title: title,
            body: body,
        },
        // Rings and shows on top at once, also on a phone that sleeps. The app
        // makes the channel (push_notification_service.dart); one that has not
        // yet falls back to the phone's ordinary one.
        android: { priority: 'high', notification: { channelId: ALERTS_CHANNEL, defaultSound: true } },
        apns: { payload: { aps: { sound: 'default' } } },
        // 'data' must only contain strings. We ensure everything is a string here.
        data: Object.keys(data).reduce((acc, key) => {
            acc[key] = String(data[key]);
            return acc;
        }, { click_action: 'FLUTTER_NOTIFICATION_CLICK' })
    };

    try {
        const response = await getMessaging().send(message);
        providerActivity.succeeded('push');
        logger.info(`🚀 Notification sent! Message ID: ${response}`);
        return response;
    } catch (error) {
        // A token the phone no longer uses is an answer about that phone, not a push outage.
        if (GONE.has(error?.code)) {
            providerActivity.succeeded('push');
            // The app was removed from that phone, or its address was replaced.
            await require('../services/pushTokens').dropDeadToken(require('../prisma/client'), fcmToken);
            logger.info({ code: error.code }, '[push] an address that is gone was removed');
            return;
        }
        providerActivity.failed('push', error);
        logger.error({ err: error }, '❌ Error sending notification');
    }
};

/** True when push notifications can be sent from this process. */
const isPushReady = () => getApps().length > 0;

module.exports = {
    sendPushNotification,
    isPushReady,
    initializeFirebase,
    _parseServiceAccount,
};
