// controllers/sessionController.js
// =============================================================================
// AZAMAN — Session Management (Enterprise Readiness)
//
// Lists active sessions/devices and provides "sign out everywhere" (revoke
// all refresh tokens + bump tokenVersion so access JWTs die instantly).
//
// Routes:
//   GET  /api/security/sessions          — list active sessions
//   POST /api/security/sessions/revoke-all — sign out everywhere
//   POST /api/security/sessions/revoke-others — sign out everywhere but here
//   POST /api/security/sessions/:id/revoke — revoke a single session
//   POST /api/security/devices/:id/forget — a phone that may sign in with the PIN
// =============================================================================

const logger = require('../src/config/logger');
const { revokeAllForUser, signAccessToken } = require('../services/authTokenService');
// Sessions are listed and revoked by a hash, never by the refresh token's id.
const { sessionHandle, currentHandle, closeConnections } = require('../services/sessionHandle');
const { dropEndedPhone } = require('../services/pushTokens');
const { knownPhones, forgetPhone } = require('../services/signIn/trustedDevices');

/**
 * GET /api/security/sessions
 * List all active (unrevoked, unexpired) refresh tokens for the current user.
 * Each session includes the device (userAgent) and IP address from when it
 * was issued, plus the creation and expiry dates.
 */
exports.listSessions = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;

    try {
        const sessions = await prisma.refreshToken.findMany({
            where: {
                userId,
                revokedAt: null,
                expiresAt: { gt: new Date() },
            },
            select: {
                id: true,
                userAgent: true,
                ipAddress: true,
                createdAt: true,
                expiresAt: true,
            },
            orderBy: { createdAt: 'desc' },
        });

        // Format for the frontend — parse user agents into readable labels
        const here = currentHandle(req);
        const formatted = sessions.map(s => {
            const id = sessionHandle(s.id);
            return {
                id,
                device: _parseUserAgent(s.userAgent),
                userAgent: s.userAgent,
                ipAddress: s.ipAddress,
                ip: s.ipAddress, // the name installed apps read
                createdAt: s.createdAt,
                expiresAt: s.expiresAt,
                isCurrent: id === here,
            };
        });

        const phones = await knownPhones(prisma, userId);
        return res.json({
            success: true,
            sessions: formatted,
            // Phones that may sign in with the PIN, signed in now or not.
            // null: they could not be read.
            knownDevices: phones && phones.map((p) => ({
                id: p.id,
                device: _parseUserAgent(p.userAgent),
                ipAddress: p.ipAddress,
                createdAt: p.createdAt,
                lastUsedAt: p.lastUsedAt,
                isCurrent: Boolean(here) && p.session === here,
            })),
            count: formatted.length,
            // false: this device could not be told apart, so none is marked.
            currentKnown: formatted.some(s => s.isCurrent),
        });
    } catch (e) {
        logger.error({ err: e }, '[sessions] list error');
        return res.status(500).json({
            success: false,
            message: 'Could not retrieve sessions.',
        });
    }
};

/**
 * POST /api/security/sessions/revoke-all
 * Sign out everywhere — revokes ALL active refresh tokens and bumps
 * tokenVersion so every in-flight access JWT is invalidated at the next
 * protect() check. The client should clear all local state and redirect
 * to login.
 */
exports.revokeAllSessions = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;

    try {
        const result = await revokeAllForUser(prisma, userId);
        logger.info({ userId, revokedCount: result.revokedCount }, '[sessions] revoked all sessions');
        await closeConnections(req.app, userId, () => true, logger);
        return res.json({
            success: true,
            message: 'All sessions have been revoked. Please log in again.',
            revokedCount: result.revokedCount,
        });
    } catch (e) {
        logger.error({ err: e }, '[sessions] revoke-all error');
        return res.status(500).json({
            success: false,
            message: 'Could not revoke sessions.',
        });
    }
};

/**
 * POST /api/security/sessions/revoke-others
 * Signs out every device but the one asking. All access tokens die at once
 * (tokenVersion), the refresh tokens of the others are revoked, and the device
 * asking gets a new access token; its refresh token stays as it is, so an app
 * that ignores the new token simply refreshes.
 *
 * When the device asking cannot be told apart, nothing is changed: it must
 * never sign out the phone in the person's hand.
 */
exports.revokeOtherSessions = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;
    const here = currentHandle(req);

    try {
        if (!here) throw new DeviceUnknown();
        const result = await prisma.$transaction(async (tx) => {
            const now = new Date();
            // The account first, then its tokens: the order every sign-out
            // of all devices uses, so two at once wait for each other.
            const user = await tx.user.update({
                where: { id: userId },
                data: { tokenVersion: { increment: 1 } },
                select: { id: true, username: true, role: true, tokenVersion: true },
            });
            const live = await tx.refreshToken.findMany({
                where: { userId, revokedAt: null, expiresAt: { gt: now } },
                select: { id: true },
            });
            const kept = live.find((t) => sessionHandle(t.id) === here);
            if (!kept) throw new DeviceUnknown();
            // Held until the end: a refresh by this device that lands now
            // waits, instead of its new token being revoked as another's.
            const held = await tx.refreshToken.updateMany({
                where: { id: kept.id, revokedAt: null },
                data: { revokedAt: null },
            });
            if (held.count !== 1) throw new DeviceUnknown();
            await tx.refreshToken.updateMany({
                where: { userId, revokedAt: null, id: { not: kept.id } },
                data: { revokedAt: now },
            });
            // Nor may the others come back with the PIN.
            await tx.trustedDevice?.deleteMany({ where: { userId, OR: [{ session: null }, { session: { not: here } }] } });
            return { signedOut: live.length - 1, accessToken: signAccessToken(user, { refreshTokenId: kept.id, door: req.user.door }) };
        });

        await dropEndedPhone(prisma, userId);
        await closeConnections(req.app, userId, (sid) => sid !== here, logger);
        logger.info({ userId, signedOut: result.signedOut }, '[sessions] revoked other sessions');
        return res.json({
            success: true,
            message: 'Your other devices were signed out.',
            revokedCount: result.signedOut,
            token: result.accessToken,
            accessToken: result.accessToken,
        });
    } catch (e) {
        if (e instanceof DeviceUnknown) {
            return res.status(409).json({
                success: false,
                code: 'DEVICE_UNKNOWN',
                message: 'This device could not be recognised, so nothing was signed out. Try again in a moment.',
            });
        }
        logger.error({ err: e }, '[sessions] revoke-others error');
        return res.status(500).json({
            success: false,
            message: 'Could not sign out your other devices.',
        });
    }
};

/**
 * POST /api/security/sessions/:id/revoke
 * Signs out one device by the handle the list shows. Only the caller's own
 * sessions can match. The device is out at once: its refresh token is revoked
 * and every access token of the account dies, which the person's other devices
 * answer by refreshing.
 */
exports.revokeSession = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;
    const handle = String(req.params.id || '');

    try {
        // The caller's own live session whose handle matches. Only their
        // tokens are looked at, so another user's session can never match,
        // and only the live ones (unrevoked, unexpired), the same set the
        // list shows: reading every refresh token the account ever had
        // grew without bound, one row per sign-in and refresh.
        const now = new Date();
        const mine = await prisma.refreshToken.findMany({
            where: { userId, revokedAt: null, expiresAt: { gt: now } },
            select: { id: true },
        });
        const token = mine.find((t) => sessionHandle(t.id) === handle);
        const id = token && token.id;

        if (!token) {
            return res.status(404).json({
                success: false,
                message: 'Session not found.',
            });
        }

        // Guarded: a revoke that lands at the same moment wins once.
        const revoked = await prisma.$transaction(async (tx) => {
            // The account first, as every sign-out of all devices does.
            await tx.user.update({
                where: { id: userId },
                data: { tokenVersion: { increment: 1 } },
                select: { id: true },
            });
            await tx.trustedDevice?.deleteMany({ where: { userId, session: handle } });
            return tx.refreshToken.updateMany({
                where: { id, userId, revokedAt: null },
                data: { revokedAt: now },
            });
        });
        await dropEndedPhone(prisma, userId);
        await closeConnections(req.app, userId, (sid) => sid === handle, logger);
        if (revoked.count === 0) {
            return res.json({
                success: true,
                message: 'Session was already revoked.',
            });
        }

        logger.info({ userId, session: handle }, '[sessions] revoked single session');
        return res.json({
            success: true,
            message: 'Session revoked.',
        });
    } catch (e) {
        logger.error({ err: e }, '[sessions] revoke error');
        return res.status(500).json({
            success: false,
            message: 'Could not revoke session.',
        });
    }
};

/** POST /api/security/devices/:id/forget: that phone can no longer sign in with the PIN. */
exports.forgetDevice = async (req, res) => {
    try {
        const forgotten = await forgetPhone(req.app.get('prisma'), req.user.id, String(req.params.id || ''));
        return forgotten
            ? res.json({ success: true, message: 'That device can no longer sign in with your PIN.' })
            : res.status(404).json({ success: false, message: 'Device not found.' });
    } catch (e) {
        logger.error({ code: e.code || e.name }, '[sessions] forget device error');
        return res.status(500).json({ success: false, message: 'Could not forget that device.' });
    }
};

// Thrown inside the transaction, so that it rolls back.
class DeviceUnknown extends Error {}

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Parse a User-Agent string into a human-readable device label.
 * Best-effort — User-Agent strings are notoriously inconsistent.
 */
function _parseUserAgent(ua) {
    if (!ua) return 'Unknown device';
    // Extract browser
    let browser = 'Unknown';
    if (/edg/i.test(ua)) browser = 'Edge';
    else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
    else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
    else if (/safari/i.test(ua)) browser = 'Safari';

    // Extract OS
    let os = 'Unknown';
    if (/android/i.test(ua)) os = 'Android';
    else if (/iphone|ipad|ios/i.test(ua)) os = 'iOS';
    else if (/windows/i.test(ua)) os = 'Windows';
    else if (/mac/i.test(ua)) os = 'macOS';
    else if (/linux/i.test(ua)) os = 'Linux';

    // Check for Flutter (mobile app)
    if (/dart|flutter/i.test(ua)) {
        return `${os === 'Android' ? 'Android' : 'iOS'} App`;
    }

    return `${browser} on ${os}`;
}


// Exposed for tests: the handle a session is listed and revoked by.
exports._sessionHandle = sessionHandle;
