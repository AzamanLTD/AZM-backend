const logger = require('../src/config/logger');
const speakeasy = require('speakeasy');
const {
    verifyAndClaimTotp,
    sendTotpFailure,
    sendTotpUnavailable,
    TOTP_CODES,
} = require('../src/services/totpStepClaimService');
const QRCode = require('qrcode');
const { firstBackupCodes } = require('./backupCodesController');
const { hashPhone, normalizeE164 } = require('../services/identity/phoneHash');
const { currentHandle, closeConnections } = require('../services/sessionHandle');
const { doorToKeep } = require('../services/signIn/door');
const pushTokens = require('../services/pushTokens');
const { claimVerifiedPhone } = require('../services/identity/phoneOwnership');

const PHONE_CODES_UNAVAILABLE = 'We cannot text codes right now, so phone numbers cannot be verified. Try again later.';
const UNAVAILABLE_CODES = new Set([
    'SMS_PROVIDER_MISCONFIGURED', 'SMS_PROVIDER_UNSUPPORTED', 'OTP_STORE_UNAVAILABLE', 'OTP_HASH_SECRET_MISSING',
    'SMS_DAILY_CAP_REACHED',
]);
const TOO_MANY_CODES = new Set([
    'OTP_RESEND_TOO_SOON', 'OTP_SEND_LIMIT_EXCEEDED',
    'OTP_ACCOUNT_LIMIT_EXCEEDED', 'OTP_NUMBER_LIMIT_EXCEEDED', 'OTP_ADDRESS_LIMIT_EXCEEDED',
]);

/** Best effort: the number has already moved, and a missed notice must not undo it. */
async function tellPreviousHolders(app, userIds) {
    try {
        const NotificationService = require('../services/notificationService');
        const notifications = new NotificationService(app.get('prisma'), app.get('socketio'));
        for (const userId of userIds) {
            await notifications.sendNotification({
                userId,
                title: 'Phone number removed',
                body: 'Your phone number was verified on another Azaman account, so it is no longer verified on this one.',
                category: 'SECURITY_ACCOUNT',
                actionPayload: {}
            });
        }
    } catch (error) {
        logger.warn({ err: error }, '[verifyPhoneOtp] could not tell the previous account');
    }
}

exports.setup2FA = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        if (user.isTwoFactorEnabled) {
            return res.status(400).json({ success: false, message: '2FA is already enabled' });
        }

        const secret = speakeasy.generateSecret({
            name: `Azaman (${user.email})`,
            issuer: 'Azaman',
        });

        const dataURL = await QRCode.toDataURL(secret.otpauth_url);

        await prisma.user.update({
            where: { id: userId },
            data: { twoFactorSecret: secret.base32 },
        });

        res.status(200).json({
            success: true,
            message: '2FA secret generated. Scan the QR code with Google Authenticator.',
            secret: secret.base32,
            qrCodeDataURL: dataURL,
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

exports.verify2FA = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { token } = req.body;

        if (!token) {
            return res.status(400).json({ success: false, message: 'Token is required' });
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        if (!user.twoFactorSecret) {
            return res.status(400).json({ success: false, message: '2FA not set up. Call setup endpoint first.' });
        }

        const verdict = await verifyAndClaimTotp({
            prisma,
            userId,
            secret: user.twoFactorSecret,
            token,
        });

        if (!verdict.ok) {
            return sendTotpFailure(res, verdict, { invalidStatus: 400, invalidMessage: 'Invalid 2FA token' });
        }

        await prisma.user.update({
            where: { id: userId },
            data: { isTwoFactorEnabled: true },
        });

        res.status(200).json({
            success: true,
            message: '2FA verified and enabled successfully',
            // Only when this turned it on: a repeat must not end the codes the
            // person already saved.
            ...(await firstBackupCodes(prisma, {
                userId, secret: user.twoFactorSecret, wanted: !user.isTwoFactorEnabled && req.body.withBackupCodes === true,
            })),
        });
    } catch (error) {
        if (error && error.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        res.status(500).json({ success: false, error: error.message });
    }
};


const bcrypt = require('bcryptjs');

// =============================================================================
// DISABLE 2FA
// =============================================================================
exports.disable2FA = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { token } = req.body;

        if (!token) {
            return res.status(400).json({ success: false, message: 'Token is required to disable 2FA.' });
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        if (!user.isTwoFactorEnabled || !user.twoFactorSecret) {
            return res.status(400).json({ success: false, message: '2FA is not currently enabled.' });
        }

        const verdict = await verifyAndClaimTotp({
            prisma,
            userId,
            secret: user.twoFactorSecret,
            token,
        });

        if (!verdict.ok) {
            return sendTotpFailure(res, verdict, { invalidStatus: 400, invalidMessage: 'Invalid 2FA token. Cannot disable.' });
        }

        await prisma.user.update({
            where: { id: userId },
            data: {
                isTwoFactorEnabled: false,
                twoFactorSecret: null,
            },
        });

        res.status(200).json({
            success: true,
            message: '2FA has been disabled successfully.',
        });
    } catch (error) {
        if (error && error.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// SET PIN
// =============================================================================
exports.setPin = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { pin } = req.body;

        if (!pin) {
            return res.status(400).json({ success: false, message: 'PIN is required.' });
        }

        if (!/^\d{4,6}$/.test(pin)) {
            return res.status(400).json({ success: false, message: 'PIN must be 4-6 numeric digits.' });
        }

        const pinHash = await bcrypt.hash(pin, 10);

        await prisma.user.update({
            where: { id: userId },
            data: { pinHash },
        });

        res.status(200).json({
            success: true,
            message: 'PIN has been set successfully.',
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// CHANGE PASSWORD
//
// Verifies the user's current password via bcrypt, then writes a freshly
// hashed new password. Refuses to operate on SSO-only accounts (those have
// `password === ''`) — those users must set a password via a separate flow
// before they can change it.
// =============================================================================
exports.changePassword = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || typeof currentPassword !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'Current password is required.',
            });
        }

        if (!newPassword || typeof newPassword !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'New password is required.',
            });
        }

        if (newPassword.length < 8) {
            return res.status(400).json({
                success: false,
                message: 'New password must be at least 8 characters long.',
            });
        }

        if (newPassword === currentPassword) {
            return res.status(400).json({
                success: false,
                message: 'New password must be different from the current password.',
            });
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        // SSO-only accounts have an empty password and cannot use this flow
        // until they've claimed a password through a dedicated set-password endpoint.
        if (!user.password || user.password.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'This account uses SSO sign-in. Set a password before changing it.',
            });
        }

        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                code: 'PASSWORD_INCORRECT',
                message: 'Current password is incorrect.',
            });
        }

        const salt = await bcrypt.genSalt(12);
        const newHash = await bcrypt.hash(newPassword, salt);

        // Phase K — atomically write the new hash, bump tokenVersion (so any
        // existing access JWT is rejected by `protect`), revoke every active
        // refresh token (so the client can't bypass the access-JWT rejection
        // by silently refreshing), AND insert the new refresh-token row for
        // this device — all in one transaction. If any step fails, none
        // commit. Without folding the new-token insert into the same
        // transaction, a DB hiccup between the revoke and the insert would
        // leave the user with everything revoked and no replacement —
        // they'd be forced to log in again immediately on the device that
        // just changed its own password.
        const crypto = require('crypto');
        const newRefreshTokenId = crypto.randomUUID();
        const refreshExpiresAt = new Date(
            Date.now() + (parseInt(process.env.JWT_REFRESH_EXPIRY_DAYS || '30', 10)) * 24 * 60 * 60 * 1000
        );

        const [updatedUser] = await prisma.$transaction([
            prisma.user.update({
                where: { id: userId },
                data: {
                    password: newHash,
                    tokenVersion: { increment: 1 },
                },
                select: { id: true, username: true, role: true, tokenVersion: true },
            }),
            prisma.refreshToken.updateMany({
                where: { userId, revokedAt: null },
                data: { revokedAt: new Date() },
            }),
            prisma.refreshToken.create({
                data: {
                    id: newRefreshTokenId,
                    userId,
                    expiresAt: refreshExpiresAt,
                    userAgent: req.headers['user-agent'] ?? null,
                    ipAddress: req.ip ?? null,
                    ...(doorToKeep(req.user.door) ? { door: req.user.door } : {}),
                },
            }),
        ]);

        const here = currentHandle(req);
        await closeConnections(req.app, userId, sid => !here || sid !== here, logger);
        // Sign the access token AFTER the transaction commits — the JWT
        // is stateless so no rollback concern, but we want it to carry
        // the post-commit tokenVersion. signAccessToken throws if the
        // user object is missing tokenVersion (Phase K invariant).
        const { signAccessToken } = require('../services/authTokenService');
        const accessToken = signAccessToken(updatedUser, { refreshTokenId: newRefreshTokenId, door: req.user.door });
        const refreshToken = newRefreshTokenId;
        // This phone goes on with its new session; any other gets no more notices.
        await pushTokens.moveSession(prisma, userId, here, newRefreshTokenId);
        await pushTokens.dropEndedPhone(prisma, userId);

        // Best-effort audit trail entry. Wrapped in try/catch so a logging
        // failure never blocks the password change itself.
        // Phase N2: route through notificationService for DB + socket + FCM
        try {
            const NotificationService = require('../services/notificationService');
            const io = req.app.get('socketio');
            const notifSvc = new NotificationService(prisma, io);
            await notifSvc.sendNotification({
                userId,
                title: 'Password changed',
                body: 'Your account password was changed successfully.',
                category: 'SECURITY_ACCOUNT',
                actionPayload: {}
            });
        } catch (logErr) {
            logger.warn('[SECURITY] failed to write password-change notification:', logErr.message);
        }

        return res.status(200).json({
            success: true,
            message: 'Password updated successfully.',
            // Phase K — replacement pair so the requesting device stays
            // logged in. Other devices using stale tokens will get
            // TOKEN_STALE on their next request and be forced to log in
            // again. Both `token` and `accessToken` keys are returned
            // for one release cycle to keep legacy FE consumers in sync.
            token: accessToken,
            accessToken,
            refreshToken,
            refreshExpiresAt: refreshExpiresAt.toISOString(),
        });
    } catch (error) {
        logger.error({ err: error }, '[SECURITY] changePassword error');
        return res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// VERIFY PASSWORD
//
// A verdict and nothing more: it opens nothing and changes nothing. Refused
// tries here and at changePassword spend one budget (currentPasswordLimiter).
// 400, not 401: the session is good, only the password is not.
// =============================================================================
exports.verifyPassword = async (req, res) => {
    const prisma = req.app.get('prisma');
    const { currentPassword } = req.body ?? {};
    if (!currentPassword || typeof currentPassword !== 'string' || currentPassword.length > 1024) {
        return res.status(400).json({ success: false, code: 'PASSWORD_REQUIRED', message: 'Current password is required.' });
    }
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { password: true } });
        if (!user) {
            return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'User not found' });
        }
        if (!user.password) {
            return res.status(400).json({
                success: false,
                code: 'PASSWORD_NOT_SET',
                message: 'This account has no password yet. Set one first.',
            });
        }
        if (!await bcrypt.compare(currentPassword, user.password)) {
            return res.status(400).json({
                success: false,
                code: 'PASSWORD_INCORRECT',
                message: 'Current password is incorrect.',
            });
        }
        return res.status(200).json({ success: true });
    } catch (error) {
        logger.error({ err: error }, '[SECURITY] verifyPassword error');
        return res.status(500).json({ success: false, message: 'The password could not be checked. Try again.' });
    }
};

// =============================================================================
// VERIFY PIN
// =============================================================================
exports.verifyPin = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { pin } = req.body;

        if (!pin) {
            return res.status(400).json({ success: false, message: 'PIN is required.' });
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        if (!user.pinHash) {
            return res.status(400).json({ success: false, message: 'No PIN has been set for this account.' });
        }

        // The same budget as app unlock, so this route is no way around it.
        const { AppUnlockService } = require('../services/appUnlockService');
        const verdict = await new AppUnlockService({ prisma, smsService: req.app.get('smsService') }).verifyPin(user, pin);
        if (verdict.status === 429 || verdict.status === 503) {
            return res.status(verdict.status).json({
                success: false,
                code: verdict.code,
                message: verdict.status === 429 ? 'Too many wrong PINs. Try again later.' : 'The PIN could not be checked. Try again.',
            });
        }

        res.status(200).json({
            success: true,
            verified: verdict.ok,
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};


// =============================================================================
// SEND PHONE OTP (Phase L2)
//
// POST /api/security/phone/send-otp
// Body: { phoneNumber } — E.164 format (e.g. "+233241234567")
//
// Dispatches a 6-digit OTP via smsService, which keeps only its digest (Redis,
// or PostgreSQL without Redis; 5-min TTL, 3 attempts). The user must
// verify the OTP within the TTL via /phone/verify-otp.
//
// If the phoneNumber matches the user's existing phoneNumber, this is a
// re-verification flow. If it's different, we treat it as a "change phone"
// step — the DB isn't updated until the OTP is verified.
// =============================================================================
exports.sendPhoneOtp = async (req, res) => {
    const prisma     = req.app.get('prisma');
    const smsService = req.app.get('smsService');

    try {
        const userId = req.user.id;
        let { phoneNumber } = req.body;

        if (!phoneNumber || typeof phoneNumber !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'phoneNumber is required (E.164 format, e.g. "+233241234567").'
            });
        }

        // Basic E.164 validation: starts with + followed by 7-15 digits
        const e164Regex = /^\+[1-9]\d{6,14}$/;
        if (!e164Regex.test(phoneNumber)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid phone number format. Use E.164 (e.g. "+233241234567").'
            });
        }

        // One spelling per number, so a second spelling is not a second set of
        // texts and attempts.
        phoneNumber = normalizeE164(phoneNumber) || phoneNumber;

        if (!smsService) {
            logger.error('[sendPhoneOtp] smsService not bound to app context.');
            return res.status(503).json({
                success: false,
                message: 'SMS service is unavailable. Try again later.'
            });
        }

        const problem = typeof smsService.codeDeliveryProblem === 'function' ? smsService.codeDeliveryProblem() : null;
        if (problem) {
            logger.error({ problem }, '[sendPhoneOtp] refusing: this server cannot text codes');
            return res.status(503).json({
                success: false,
                code: UNAVAILABLE_CODES.has(problem) ? problem : 'SMS_PROVIDER_MISCONFIGURED',
                message: PHONE_CODES_UNAVAILABLE
            });
        }

        // A text proves a number once. phoneHash is written by that proof only.
        const mine = await prisma.user.findUnique({
            where: { id: userId }, select: { phoneNumber: true, phoneVerified: true, phoneHash: true },
        });
        if (mine?.phoneVerified && mine.phoneNumber === phoneNumber && mine.phoneHash === hashPhone(phoneNumber)) {
            return res.status(409).json({
                success: false,
                code: 'PHONE_ALREADY_VERIFIED',
                message: 'This number is already confirmed on your account.'
            });
        }

        if (typeof smsService.allowCodeText === 'function') await smsService.allowCodeText({ userId, phoneNumber, ipAddress: req.ip });
        const result = await smsService.sendOTP(phoneNumber, 6, 5, { userId });

        // A 200 here must mean the provider ACCEPTED the message. The old
        // handler returned success unconditionally, so a mock or a refused
        // provider still told the user "OTP sent".
        if (!result || result.success !== true) {
            logger.error({ provider: result?.provider }, '[sendPhoneOtp] provider did not accept the message');
            return res.status(502).json({
                success: false,
                code: 'SMS_SEND_FAILED',
                message: 'Could not send the verification code. Try again shortly.'
            });
        }

        // A logging failure must never cause the member to request a duplicate SMS.
        require('../services/smsDelivery').recordAccepted(prisma, result)
            .catch(() => logger.warn('[sendPhoneOtp] Could not record dispatch'));
        return res.status(200).json({
            success: true,
            message: 'Code requested. Check your phone.',
            // Only expose a suffix of our random dispatch ID for support.
            ...(result.provider === 'moolre' && !result.mocked && /^[a-f0-9-]{36}$/i.test(result.messageId)
                ? { supportRef: result.messageId.slice(-12) } : {}),
            expiresAt: result.expiresAt,
            // Only a genuine non-production mock surfaces the code, and the
            // client is told the message was mocked rather than delivered.
            ...(result.mocked ? { mocked: true } : {}),
            ...(result.mocked && result.otp ? { testOtp: result.otp } : {})
        });
    } catch (error) {
        const code = error && error.code;
        if (UNAVAILABLE_CODES.has(code)) {
            logger.error({ err: error, code }, '[sendPhoneOtp] refusing: verification transport unavailable');
            return res.status(503).json({
                success: false,
                code,
                message: PHONE_CODES_UNAVAILABLE
            });
        }
        if (code === 'PHONE_COUNTRY_UNSUPPORTED') {
            return res.status(400).json({ success: false, code, message: error.message });
        }
        if (TOO_MANY_CODES.has(code)) {
            return res.status(429).json({
                success: false,
                code,
                message: error.message,
                ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {})
            });
        }
        if (code === 'SMS_SEND_FAILED') {
            return res.status(502).json({ success: false, code, message: 'Could not send the verification code. Try again shortly.' });
        }
        logger.error({ err: error }, '[sendPhoneOtp] error');
        return res.status(500).json({ success: false, message: 'Failed to send OTP.' });
    }
};

// =============================================================================
// VERIFY PHONE OTP (Phase L2)
//
// POST /api/security/phone/verify-otp
// Body: { phoneNumber, code }
//
// On successful verification:
//   1. Updates user.phoneNumber to the verified number (in case it changed).
//   2. Sets user.phoneVerified = true.
//   3. Takes the number off any other account that had verified it, and tells
//      that account (services/identity/phoneOwnership.js).
//
// This gates all transactional SMS sends (withdrawal confirmations, future
// trade alerts) to only OTP-verified phone numbers.
// =============================================================================
exports.verifyPhoneOtp = async (req, res) => {
    const prisma     = req.app.get('prisma');
    const smsService = req.app.get('smsService');

    try {
        const userId = req.user.id;
        const { code } = req.body;
        let { phoneNumber } = req.body;

        if (!phoneNumber || typeof phoneNumber !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'phoneNumber is required.'
            });
        }
        phoneNumber = normalizeE164(phoneNumber) || phoneNumber;

        if (!code || typeof code !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'OTP code is required.'
            });
        }

        if (!smsService) {
            return res.status(503).json({
                success: false,
                message: 'SMS service is unavailable.'
            });
        }

        const verification = await smsService.verifyOTP(phoneNumber, code, { userId });

        if (!verification.success) {
            return res.status(400).json({
                success: false,
                // Why, in a form the app can put into its own words.
                ...(verification.code ? { code: verification.code } : {}),
                message: verification.message,
                ...(verification.attemptsLeft !== undefined ? { attemptsLeft: verification.attemptsLeft } : {})
            });
        }

        // OTP verified — persist the verified phone number + its discovery
        // hash (Phase 6). phoneHash = HMAC-SHA256(E.164, server pepper); raw
        // numbers are never compared against plaintext in Contact_Discovery.
        let movedFrom;
        try {
            ({ movedFrom } = await claimVerifiedPhone(prisma, userId, phoneNumber));
        } catch (error) {
            // The code is spent, so sending the same one again cannot work.
            logger.error({ code: error?.code || error?.name, userId }, '[verifyPhoneOtp] code accepted but the number was not saved');
            return res.status(500).json({
                success: false,
                code: 'PHONE_NOT_SAVED',
                message: 'Your code was right, but we could not save your number. Ask for a new code and try again.'
            });
        }
        if (movedFrom.length > 0) {
            logger.warn({ userId, movedFrom }, '[verifyPhoneOtp] number moved from another account');
            setImmediate(() => tellPreviousHolders(req.app, movedFrom));
        }

        // Master Sprint (2026-05-27): Pre-registration Vouch Hook
        // Now that a phone is verified, link any pending VouchRecord rows
        // that targeted this number while the user was off-platform.
        setImmediate(() => {
            try {
                const { SusuService } = require('../services/susuService');
                SusuService.linkPreRegistrationVouches(prisma, userId, phoneNumber)
                    .then((linked) => {
                        if (linked > 0) {
                            logger.info(`[verifyPhoneOtp] Linked ${linked} pre-registration vouches for user ${userId}`);
                        }
                    })
                    .catch((err) => logger.error({ err: err }, '[verifyPhoneOtp] vouch link error'));
            } catch (_) { /* swallow */ }
        });

        return res.status(200).json({
            success: true,
            message: 'Phone number verified successfully.',
            phoneNumber
        });
    } catch (error) {
        if (error && UNAVAILABLE_CODES.has(error.code)) {
            logger.error({ err: error, code: error.code }, '[verifyPhoneOtp] refusing: codes cannot be checked');
            return res.status(503).json({
                success: false,
                code: error.code,
                message: 'We cannot check codes right now. Try again in a moment.'
            });
        }
        logger.error({ err: error }, '[verifyPhoneOtp] error');
        return res.status(500).json({ success: false, message: 'Verification failed.' });
    }
};
