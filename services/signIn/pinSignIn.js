'use strict';
// =============================================================================
// Signing in with the PIN.
//
//   known phone   its credential (trustedDevices.js) and the PIN. Wrong PINs are
//                 counted for the account, in the same budget as unlocking the
//                 app, for the phone, and for the address (the route's limiter)
//   new phone     email and PIN, then the code from the email, which only works
//                 on the phone that asked. The link in the email carries that
//                 code. An account with an authenticator gives that code too
//
// On a new phone the PIN alone never opens anything, and nothing says whether it
// was right: the answer is the same for every email and PIN. Those guesses have
// a budget of their own, so strangers cannot lock a person out of their phone.
// =============================================================================

const bcrypt = require('bcryptjs');
const logger = require('../../src/config/logger');
const { resolveOrigin } = require('../../src/config/publicAppUrl');
const { revokeRefreshToken } = require('../authTokenService');
const emailService = require('../emailService');
const { AppUnlockService } = require('../appUnlockService');
const phones = require('./trustedDevices');
const { openSession } = require('./openSession');
const {
    ACCOUNT, INVALID, MINUTE, PLACES, SUPPORT, CODE_MINUTES, checkSecond, codeDigest, digest, isCode, isOpen, linkEmail,
    newCode, reserve, sentToDigest, takeTry,
} = require('./passwordReset');

const CHANNEL = 'NEW_PHONE';
const SIGNING_IN = { ...ACCOUNT, pinHash: true, username: true, loginStreak: true, lastLoginAt: true };

const NOT_KNOWN = Object.freeze({
    ok: false, status: 401, code: 'DEVICE_NOT_TRUSTED',
    message: 'This phone cannot sign in with a PIN any more. Sign in with Google, Apple or your email.',
});
const FULL_SIGN_IN = Object.freeze({
    ok: false, status: 403, code: 'FULL_SIGN_IN_REQUIRED',
    message: 'This account always signs in in full. Use Google, Apple or your password.',
});
const REFUSED = {
    PIN_REQUIRED: 'Enter your PIN.',
    PIN_NOT_CONFIGURED: 'This account has no PIN. Sign in another way.',
    PIN_INVALID: 'That PIN is not right.',
    PIN_LOCKED: 'Too many wrong PINs. Wait 15 minutes, or set a new PIN.',
    APP_UNLOCK_STATE_UNAVAILABLE: 'We cannot check your PIN right now. Try again in a moment.',
};

const unlocker = (app) => new AppUnlockService({ prisma: app.get('prisma'), smsService: app.get('smsService') });

/** @returns {Promise<{ok: true, answer: object}|{ok: false, status: number, code: string, message: string}>} */
async function onKnownPhone(req, { device, pin }) {
    const prisma = req.app.get('prisma');
    const phone = await phones.findPhone(prisma, device);
    const user = phone && await prisma.user.findUnique({ where: { id: phone.userId }, select: SIGNING_IN });
    if (!isOpen(user) || phone.passwordDigest !== phones.passwordDigest(user)) return NOT_KNOWN;
    if (await phones.needsFullSignIn(prisma, user)) return FULL_SIGN_IN;

    const { wrong, ...verdict } = await unlocker(req.app).verifyPin(user, pin);
    if (!verdict.ok) {
        if (wrong && await phones.countWrongPin(prisma, phone)) return NOT_KNOWN;
        return { ...verdict, message: REFUSED[verdict.code] || 'That did not work. Try again.' };
    }
    const opened = await openSession(req, user);
    // Forgotten while the PIN was checked: the session just opened goes too.
    if (!(await phones.usedPhone(req, phone, opened.refreshToken))) {
        await revokeRefreshToken(prisma, opened.refreshToken);
        return NOT_KNOWN;
    }
    return { ok: true, answer: opened.answer };
}

const boundTo = (user) => `${user.email}:${digest(user.pinHash || '')}`;

/** Runs after the answer has gone, so its outcome is only in the log. */
async function sendApproval(app, { email, pin, secret }) {
    const prisma = app.get('prisma');
    const user = await prisma.user.findUnique({ where: { email }, select: SIGNING_IN });
    if (!isOpen(user) || !user.pinHash) return;
    const budget = unlocker(app);
    if (!(await budget.takeStrangerTry(user.id)) || !(await bcrypt.compare(pin, user.pinHash))) {
        logger.warn({ userId: user.id }, '[new-phone] PIN refused');
        return;
    }
    await budget.forgetStrangerTries(user.id);

    const full = await phones.needsFullSignIn(prisma, user);
    const ways = [user.googleId && 'Google', user.appleId && 'Apple', user.password && 'your password'].filter(Boolean).join(' or ');
    const instead = full ? `This account always signs in in full. ${ways ? `Use ${ways}.` : `Write to ${SUPPORT} for help.`}` : null;
    const code = instead ? null : newCode();
    const row = await reserve(prisma, {
        id: digest(secret), userId: user.id, channel: CHANNEL, codeDigest: code && codeDigest(secret, code),
        sentToDigest: sentToDigest(secret, boundTo(user)), tokenVersion: user.tokenVersion,
        // A message without a code is kept only to count towards the limits.
        expiresAt: new Date(instead ? 0 : Date.now() + CODE_MINUTES * MINUTE),
    });
    if (!row) {
        logger.warn({ userId: user.id }, '[new-phone] not sent: this account has been sent enough');
        return;
    }
    const asked = 'Someone is signing in to your Azaman account on a new phone, with your PIN.';
    try {
        await emailService.send({
            to: user.email,
            ...linkEmail({
                subject: 'Sign in on a new phone',
                says: instead ? [asked, instead] : [
                    `${asked} If it is you, open this link on that phone, or type the code ${code.slice(0, 4)} ${code.slice(4)} there. It works once, for ${CODE_MINUTES} minutes.`,
                    'Never give this code to anyone, not even to us.',
                ],
                // After the #, so that no server, log or referrer on the way sees it.
                link: instead ? null : `${resolveOrigin(PLACES.app).origin}/approve-phone#${code}`,
                button: 'Sign in on this phone',
                unasked: 'If this is not you, someone knows your PIN. Open Azaman and set a new one now.',
            }),
        });
    } catch (err) {
        // Nothing arrived, so it must not count against the person.
        await prisma.passwordReset.deleteMany({ where: { id: row.id } });
        throw err;
    }
}

/**
 * @throws {TotpClaimStoreUnavailableError} when an authenticator code cannot be checked now
 * @returns {Promise<{ok: true, answer: object}|{ok: false, code: string}>}
 */
async function finishOnNewPhone(req, { requestId, code, totpToken }) {
    const { app } = req;
    const prisma = app.get('prisma');
    const row = await takeTry(prisma, { secret: requestId, channel: CHANNEL });
    if (!row || !isCode(row, requestId, code)) return INVALID;
    const user = await prisma.user.findUnique({ where: { id: row.userId }, select: SIGNING_IN });
    if (!isOpen(user) || sentToDigest(requestId, boundTo(user)) !== row.sentToDigest || user.tokenVersion !== row.tokenVersion
        || await phones.needsFullSignIn(prisma, user)) return INVALID;
    const checked = await checkSecond(app, user, totpToken);
    if (!checked.ok) return checked;

    // Whoever removes the row has used the code, and every other one goes with it.
    if ((await prisma.passwordReset.deleteMany({ where: { id: row.id } })).count !== 1) return INVALID;
    await prisma.passwordReset.deleteMany({ where: { userId: user.id, channel: CHANNEL } });
    const opened = await openSession(req, user);
    req.body.rememberDevice = true;
    const known = await phones.rememberPhone(req, user, opened.refreshToken);
    logger.info({ userId: user.id, second: checked.second }, '[new-phone] signed in');
    tellAboutNewPhone(app, user.id);
    return { ok: true, answer: { ...opened.answer, ...known } };
}

/** Best effort and after the answer: a missed notice must not undo a sign-in. */
function tellAboutNewPhone(app, userId) {
    setImmediate(async () => {
        try {
            const NotificationService = require('../notificationService');
            await new NotificationService(app.get('prisma'), app.get('socketio')).sendNotification({
                userId,
                title: 'Signed in on a new phone',
                body: `Your Azaman account was opened on a new phone with your PIN and your email. If this was not you, sign out every device in Security and write to ${SUPPORT}.`,
                category: 'SECURITY_ACCOUNT',
                actionPayload: {},
            });
        } catch (err) {
            logger.warn({ userId, code: err.code || err.name }, '[new-phone] could not tell the person');
        }
    });
}

module.exports = { CHANNEL, onKnownPhone, sendApproval, finishOnNewPhone };
