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
//   POST /api/security/sessions/:id/revoke — revoke a single session
// =============================================================================

const crypto = require('crypto');
const logger = require('../src/config/logger');
const { revokeAllForUser } = require('../services/authTokenService');

// A session's handle. A refresh token's id IS the refresh token
// (authTokenService issues { token: id } and looks sessions up by id), so
// listing sessions by id handed every live token to whoever could read the
// list. The list now shows a keyed hash of the id, computed when it is read,
// and revoke finds the caller's session whose hash matches. The token itself
// never leaves the server; no column is added.
function sessionHandle(tokenId) {
    return crypto
        .createHmac('sha256', String(process.env.JWT_SECRET || ''))
        .update(`azaman-session-handle:${tokenId}`)
        .digest('hex')
        .slice(0, 32);
}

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
        const formatted = sessions.map(s => ({
            id: sessionHandle(s.id),
            device: _parseUserAgent(s.userAgent),
            userAgent: s.userAgent,
            ipAddress: s.ipAddress,
            createdAt: s.createdAt,
            expiresAt: s.expiresAt,
            isCurrent: s.id === req.headers['x-refresh-token'],
        }));

        return res.json({
            success: true,
            sessions: formatted,
            count: formatted.length,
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
 * POST /api/security/sessions/:id/revoke
 * Revoke a single session by its refresh token ID. Only allows revoking
 * sessions that belong to the current user.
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
        const revoked = await prisma.refreshToken.updateMany({
            where: { id, userId, revokedAt: null },
            data: { revokedAt: now },
        });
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
