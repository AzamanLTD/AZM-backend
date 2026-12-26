'use strict';
// =============================================================================
// A new PIN for someone who forgot theirs. Never by text.
//
//   by email      a link, works once, for 15 minutes. Asked for, limited, kept
//                 and tried exactly as a password link (passwordReset.js), in
//                 the same table, as channel PIN_LINK
//   by provider   signed in, with a fresh Google or Apple sign-in of the account
//
// A link is tied to the PIN the account had when it was sent, so setting a new
// PIN in any way ends every link that is still out. An account with an
// authenticator gives that code as well. Nobody is signed in or out by this.
// =============================================================================

const bcrypt = require('bcryptjs');
const logger = require('../../src/config/logger');
const { resolveOrigin } = require('../../src/config/publicAppUrl');
const emailService = require('../emailService');
const { AppUnlockService } = require('../appUnlockService');
const { verifyProviderSignIn } = require('../providerReauth');
const { checkSignInCode } = require('./signInCode');
const {
    ACCOUNT, INVALID, MINUTE, PLACES, SUPPORT, availableChannels, checkSecond, digest, isOpen, linkEmail, reserve,
    sentToDigest, takeTry,
} = require('./passwordReset');

const CHANNEL = 'PIN_LINK';
const LINK_MINUTES = 15;
const WITH_PIN = { ...ACCOUNT, pinHash: true };

/** Firebase Admin is what checks a Google or Apple sign-in. */
function providersWork() {
    try {
        return require('../../utils/firebaseApp').initializeFirebase();
    } catch (_err) {
        return false;
    }
}

/** What this server can do now for anybody. */
function availableWays(app) {
    const provider = providersWork();
    return { email: availableChannels(app, 'app').email, google: provider, apple: provider };
}

/** What it can do for this account. */
function waysFor(app, user) {
    const can = availableWays(app);
    return { email: can.email && Boolean(user.email), google: can.google && Boolean(user.googleId), apple: can.apple && Boolean(user.appleId) };
}

const boundTo = (user) => `${user.email}:${digest(user.pinHash || '')}`;

/** Runs after the answer has gone, so its outcome is only in the log. */
async function sendLink(app, { email, secret }) {
    const prisma = app.get('prisma');
    const user = await prisma.user.findUnique({ where: { email }, select: WITH_PIN });
    if (!isOpen(user)) return;
    const instead = user.pinHash ? null : 'Your account has no PIN yet. Sign in to Azaman and set one in Security.';
    const row = await reserve(prisma, {
        id: digest(secret), userId: user.id, channel: CHANNEL, codeDigest: null,
        sentToDigest: sentToDigest(secret, boundTo(user)), tokenVersion: user.tokenVersion,
        // A message without a link is kept only to count towards the limits.
        expiresAt: new Date(instead ? 0 : Date.now() + LINK_MINUTES * MINUTE),
    });
    if (!row) {
        logger.warn({ userId: user.id }, '[pin-reset] not sent: this account has been sent enough');
        return;
    }
    const asked = 'Someone asked for a new PIN for your Azaman account.';
    try {
        await emailService.send({
            to: user.email,
            ...linkEmail({
                subject: instead ? 'Your Azaman PIN' : 'Choose a new Azaman PIN',
                says: instead ? [asked, instead]
                    : [`${asked} Open this link on your phone to choose one. It works once, for ${LINK_MINUTES} minutes.`],
                // After the #, so that no server, log or referrer on the way sees it.
                link: instead ? null : `${resolveOrigin(PLACES.app).origin}/reset-pin#${secret}`,
                button: 'Choose a new PIN',
                unasked: 'If you did not ask for this, you can ignore it. Your PIN has not changed.',
            }),
        });
    } catch (err) {
        // Nothing arrived, so it must not count against the person.
        await prisma.passwordReset.deleteMany({ where: { id: row.id } });
        throw err;
    }
}

/** Writes the PIN only while the account is still as it was checked. */
async function writePin(app, user, { newPin, proof, second, ipAddress }) {
    const prisma = app.get('prisma');
    const pinHash = await bcrypt.hash(newPin, 10);
    const done = await prisma.$transaction(async (tx) => {
        const written = await tx.user.updateMany({
            where: {
                id: user.id, pinHash: user.pinHash, tokenVersion: user.tokenVersion, email: user.email,
                isTwoFactorEnabled: user.isTwoFactorEnabled, isDeleted: false, banStatus: user.banStatus,
            },
            data: { pinHash },
        });
        if (written.count !== 1) return false;
        await tx.passwordReset.deleteMany({ where: { userId: user.id, channel: CHANNEL } });
        await tx.auditLog.create({
            data: {
                actorId: user.id, action: 'PIN_RESET', targetType: 'USER', targetId: String(user.id),
                metadata: { proof, second }, ipAddress: ipAddress ?? null,
            },
        });
        return true;
    // Hashing in other requests can hold this process up. Waiting for a turn is
    // not a failure, so it is not answered as one.
    }, { maxWait: 15_000, timeout: 20_000 });
    if (!done) return false;
    logger.warn({ userId: user.id, proof, second }, '[pin-reset] new PIN set');
    try {
        await new AppUnlockService({ prisma, smsService: app.get('smsService') }).forgetWrongPins(user.id);
    } catch (err) {
        // The PIN is set. A lockout that is still held ends by itself in minutes.
        logger.error({ userId: user.id, code: err.code || err.name }, '[pin-reset] could not end the lockout of wrong PINs');
    }
    tellAboutNewPin(app, user.id, user.email);
    return true;
}

/**
 * With the link from the email.
 * @param {{token: string, newPin: string, totpToken?: string, ipAddress?: string}} given
 * @throws {TotpClaimStoreUnavailableError} when an authenticator code cannot be checked now
 */
async function finishByLink(app, given) {
    const prisma = app.get('prisma');
    const reset = await takeTry(prisma, { secret: given.token, channel: CHANNEL });
    if (!reset) return INVALID;
    const user = await prisma.user.findUnique({ where: { id: reset.userId }, select: WITH_PIN });
    if (!isOpen(user) || sentToDigest(given.token, boundTo(user)) !== reset.sentToDigest
        || user.tokenVersion !== reset.tokenVersion) return INVALID;
    const checked = await checkSecond(app, user, given.totpToken);
    if (!checked.ok) return checked;
    const done = await writePin(app, user, { newPin: given.newPin, proof: 'EMAIL_LINK', second: checked.second, ipAddress: given.ipAddress });
    return done ? { ok: true } : INVALID;
}

/**
 * Signed in, with a Google or Apple sign-in of the last five minutes.
 * @returns {Promise<{ok: true}|{ok: false, code: string, status?: number, message?: string}>}
 */
async function finishByProvider(app, { userId, provider, idToken, newPin, totpToken, ipAddress }) {
    const prisma = app.get('prisma');
    const user = await prisma.user.findUnique({ where: { id: userId }, select: WITH_PIN });
    if (!isOpen(user)) return { ok: false, status: 404, code: 'USER_NOT_FOUND', message: 'User not found.' };
    const proof = await verifyProviderSignIn({ provider, idToken, user, nowSeconds: Math.floor(Date.now() / 1000) });
    if (!proof.ok) return proof;

    let second = null;
    if (user.isTwoFactorEnabled) {
        if (!totpToken) return { ok: false, code: 'RESET_TOTP_REQUIRED' };
        const service = new AppUnlockService({ prisma, smsService: app.get('smsService') });
        if (!(await service.takeTotpTry(user.id))) {
            return { ok: false, status: 429, code: 'TOTP_LOCKED', message: 'Too many wrong codes. Wait 15 minutes and try again.' };
        }
        const verdict = await checkSignInCode(app, user, totpToken);
        if (!verdict.ok) return { ok: false, code: 'RESET_TOTP_DENIED' };
        second = verdict.backupCodesLeft === undefined ? 'AUTHENTICATOR' : 'BACKUP_CODE';
    }
    const done = await writePin(app, user, { newPin, proof: provider.toUpperCase(), second, ipAddress });
    return done ? { ok: true }
        : { ok: false, status: 409, code: 'PIN_ROTATION_CONFLICT', message: 'Your account changed at the same moment. Nothing was changed. Try again.' };
}

/** Best effort and after the answer: a missed notice must not undo a new PIN. */
function tellAboutNewPin(app, userId, email = null) {
    const title = 'A new PIN was set';
    const body = `A new PIN was set on your Azaman account. If this was not you, write to ${SUPPORT} now.`;
    const ways = {
        app: async () => {
            const NotificationService = require('../notificationService');
            await new NotificationService(app.get('prisma'), app.get('socketio')).sendNotification({
                userId, title, body, category: 'SECURITY_ACCOUNT', actionPayload: {},
            });
        },
        email: async () => {
            if (!email || emailService.provider === 'mock') return;
            await emailService.send({ to: email, ...linkEmail({ subject: 'A new Azaman PIN was set', says: ['A new PIN was set on your Azaman account.'], link: null, unasked: 'If this was you, there is nothing to do.' }) });
        },
    };
    setImmediate(async () => {
        for (const [way, tell] of Object.entries(ways)) {
            try {
                await tell();
            } catch (err) {
                logger.warn({ userId, way, code: err.code || err.name }, '[pin-reset] could not tell the person this way');
            }
        }
    });
}

module.exports = { CHANNEL, LINK_MINUTES, availableWays, waysFor, sendLink, finishByLink, finishByProvider, tellAboutNewPin };
