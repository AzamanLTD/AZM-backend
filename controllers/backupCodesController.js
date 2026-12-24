// controllers/backupCodesController.js
// =============================================================================
// Backup codes for the authenticator (services/signIn/backupCodes.js).
//
//   GET  /api/security/2fa/backup-codes            how many are left
//   POST /api/security/2fa/backup-codes { token }  a new set, shown once
//
// Making a set needs a code from the authenticator, never a backup code and
// never the session alone: someone at an open screen, or holding one code from
// a found list, must not be able to make ten more. Wrong codes count towards
// the account lockout, like wrong codes at sign-in.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { checkLockout, recordFailedAttempt } = require('../middleware/accountLockout');
const { verifyAndClaimTotp, sendTotpFailure, sendTotpUnavailable, TOTP_CODES } = require('../src/services/totpStepClaimService');
const { makeBackupCodes, backupCodeStatus, CODES_IN_A_SET } = require('../services/signIn/backupCodes');

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const authenticatorOff = (res) => refuse(res, 409, 'AUTHENTICATOR_OFF', 'Turn on the authenticator first.');
const ACCOUNT = { id: true, email: true, username: true, isTwoFactorEnabled: true, twoFactorSecret: true };

/**
 * For the two places that turn the authenticator on (securityController and
 * routes/adminRoutes.js). The codes are shown once, so they are made only for a
 * client that says it will show them (`withBackupCodes: true`): an older one
 * would leave the account with codes nobody has seen. The authenticator is
 * already on by now, so a failure here is said, not thrown.
 * @returns {Promise<{}|{backupCodes: string[]|null}>} fields for the answer
 */
exports.firstBackupCodes = async (prisma, { userId, secret, wanted }) => {
    if (wanted !== true) return {};
    try {
        return { backupCodes: await makeBackupCodes(prisma, { userId, secret }) };
    } catch (err) {
        logger.error({ userId, code: err.code || err.name }, '[backup-codes] could not make the first set');
        return { backupCodes: null };
    }
};

exports.status = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: ACCOUNT });
        if (!user) return refuse(res, 404, 'USER_NOT_FOUND', 'User not found.');
        res.set('Cache-Control', 'private, no-store');
        if (!user.isTwoFactorEnabled) return res.json({ success: true, authenticatorOn: false, left: 0, total: CODES_IN_A_SET, madeAt: null });
        const { left, madeAt } = await backupCodeStatus(prisma, { userId: user.id, secret: user.twoFactorSecret });
        return res.json({ success: true, authenticatorOn: true, left, total: CODES_IN_A_SET, madeAt });
    } catch (err) {
        logger.error({ code: err.code || err.name }, '[backup-codes] status failed');
        return refuse(res, 500, 'BACKUP_CODES_ERROR', 'Could not read your backup codes. Try again.');
    }
};

exports.create = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: ACCOUNT });
        if (!user) return refuse(res, 404, 'USER_NOT_FOUND', 'User not found.');
        if (!user.isTwoFactorEnabled || !user.twoFactorSecret) return authenticatorOff(res);
        const token = req.body?.token;
        if (!token) return refuse(res, 400, 'TOTP_REQUIRED', 'Enter the code from your authenticator app.');

        try {
            await checkLockout(prisma, user.email);
        } catch (err) {
            if (!err.isLocked) throw err;
            return refuse(res, 423, 'ACCOUNT_LOCKED', err.message);
        }
        const verdict = await verifyAndClaimTotp({ prisma, userId: user.id, secret: user.twoFactorSecret, token });
        if (!verdict.ok) {
            if (verdict.code === TOTP_CODES.INVALID) await recordFailedAttempt(prisma, user.id);
            // 400, not 401: clients take 401 as "your session ended".
            return sendTotpFailure(res, verdict, { invalidStatus: 400, invalidMessage: 'That code is not right. Use the code your authenticator app shows now.' });
        }

        const backupCodes = await makeBackupCodes(prisma, { userId: user.id, secret: user.twoFactorSecret });
        setImmediate(() => tell(req.app, user, req.ip));
        res.set('Cache-Control', 'private, no-store');
        return res.status(201).json({ success: true, backupCodes });
    } catch (err) {
        if (err && err.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        logger.error({ code: err.code || err.name }, '[backup-codes] create failed');
        return refuse(res, 500, 'BACKUP_CODES_ERROR', 'New backup codes could not be made. Your old ones still work.');
    }
};

async function tell(app, user, ipAddress) {
    try {
        const prisma = app.get('prisma');
        await prisma.auditLog.create({
            data: {
                actorId: user.id, actorName: user.username ?? null, action: 'BACKUP_CODES_MADE',
                targetType: 'USER', targetId: String(user.id), ipAddress: ipAddress ?? null,
            },
        });
        const NotificationService = require('../services/notificationService');
        await new NotificationService(prisma, app.get('socketio')).sendNotification({
            userId: user.id,
            title: 'New backup codes made',
            body: 'New backup codes were made for your account, and the old ones stopped working. If this was not you, write to support@azaman.me now.',
            category: 'SECURITY_ACCOUNT',
            actionPayload: {},
        });
    } catch (err) {
        logger.warn({ err: err.message, userId: user.id }, '[backup-codes] could not record or tell about a new set');
    }
}
