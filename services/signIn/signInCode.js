'use strict';
// =============================================================================
// The second question at sign-in, for an account with the authenticator on: a
// code from the authenticator, or one of the backup codes. Password, Google and
// Apple sign-in all ask it here, for the app and both portals, so they cannot
// come to accept different things.
//
// The caller holds the account to the lockout first and counts a wrong code
// (`guess`) towards it, whichever kind of code it was.
// =============================================================================

const logger = require('../../src/config/logger');
const { verifyAndClaimTotp, TotpClaimStoreUnavailableError } = require('../../src/services/totpStepClaimService');
const { useBackupCode, readCode, FEW_LEFT } = require('./backupCodes');

const SUPPORT = 'support@azaman.me';

/** Best effort and after the answer: a missed notice must not undo a sign-in. */
function tellAboutUse(app, userId, left) {
    const codes = `${left} backup ${left === 1 ? 'code' : 'codes'}`;
    const next = left === 0 ? 'You have no backup codes left. Make new ones in Security.'
        : left <= FEW_LEFT ? `You have only ${codes} left. Make new ones in Security.`
            : `You have ${codes} left.`;
    setImmediate(async () => {
        try {
            const NotificationService = require('../notificationService');
            await new NotificationService(app.get('prisma'), app.get('socketio')).sendNotification({
                userId,
                title: 'A backup code was used',
                body: `Someone used one of your backup codes to get into your account. ${next} If this was not you, write to ${SUPPORT} now.`,
                category: 'SECURITY_ACCOUNT',
                actionPayload: {},
            });
        } catch (err) {
            logger.warn({ err: err.message, userId }, '[sign-in] could not tell about a used backup code');
        }
    });
}

/**
 * @param {object} app Express app: the database, and the way to tell the person
 * @param {{id: number, twoFactorSecret: string}} user
 * @param {unknown} code what was typed
 * @returns {Promise<{ok: true, backupCodesLeft?: number}|{ok: false, guess: boolean}>}
 *   `guess` is false for an authenticator code that was right but already used
 * @throws {TotpClaimStoreUnavailableError} when a code cannot be checked now
 */
async function checkSignInCode(app, user, code) {
    const prisma = app.get('prisma');
    if (!readCode(code)) {
        const verdict = await verifyAndClaimTotp({ prisma, userId: user.id, secret: user.twoFactorSecret, token: code });
        return verdict.ok ? { ok: true } : { ok: false, guess: verdict.code !== 'TOTP_REPLAYED' };
    }
    let used;
    try {
        used = await useBackupCode(prisma, { userId: user.id, secret: user.twoFactorSecret, code });
    } catch (err) {
        logger.error({ userId: user.id, code: err.code || err.name }, '[sign-in] backup codes cannot be checked');
        throw new TotpClaimStoreUnavailableError(err);
    }
    if (!used.ok) return { ok: false, guess: true };
    logger.warn({ userId: user.id, left: used.left }, '[sign-in] backup code used');
    tellAboutUse(app, user.id, used.left);
    return { ok: true, backupCodesLeft: used.left };
}

module.exports = { checkSignInCode };
