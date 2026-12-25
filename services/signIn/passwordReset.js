'use strict';
// =============================================================================
// A new password for someone who forgot theirs.
//
// Proof is a link sent to the account's email, or a code texted to the number
// verified on it. One row for each ("PasswordReset"), named by the digest of a
// 256-bit secret: the one in the link, or the one the asking client was given
// with the code. The link, the code and the address are never stored or logged.
//
//   ask       answers before looking the account up (the controller), so
//             neither the answer nor its speed says whether there is one
//   try       every try takes one of the row's five first, in one UPDATE, so
//             simultaneous guesses cannot share one
//   finish    one transaction writes the password and removes the row. The
//             request that waited finds the account changed
//
// A row also ends when the address it was sent to changes, and when every
// session of the account is ended in another way (tokenVersion).
//
// What may be sent to one account is limited here, in the database, so that no
// number of addresses gets round it.
// =============================================================================

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const logger = require('../../src/config/logger');
const { resolveOrigin } = require('../../src/config/publicAppUrl');
const { hashPhone } = require('../identity/phoneHash');
const { checkSignInCode } = require('./signInCode');
const { recordFailedAttempt } = require('../../middleware/accountLockout');
const emailService = require('../emailService');
const { NO_PHONE } = require('../pushTokens');

const SUPPORT = 'support@azaman.me';
const MINUTE = 60_000;
const LINK_MINUTES = 30;
const CODE_MINUTES = 10;
const CODE_LENGTH = 8;
const TRIES = 5;
/** For each account and channel. */
const LIMITS = Object.freeze({ gapMs: MINUTE, hour: 5, day: 10 });

/** Where a reset can be asked for, and the setting that holds its address. */
const PLACES = Object.freeze({
    app: 'PUBLIC_APP_URL',
    business: 'BUSINESS_PORTAL_URL',
    admin: 'ADMIN_PORTAL_URL',
});

const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');
const newSecret = () => crypto.randomBytes(32).toString('base64url');
const isSecret = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** What this server can really send now, for a reset asked for at `place`. */
function availableChannels(app, place) {
    return {
        email: resolveOrigin(PLACES[place]).ok && emailService.provider !== 'mock',
        text: app.get('smsService')?.unlockDeliverability?.().available === true,
    };
}

const ACCOUNT = {
    id: true, email: true, role: true, password: true, googleId: true, appleId: true, phoneNumber: true,
    phoneVerified: true, tokenVersion: true, isTwoFactorEnabled: true, twoFactorSecret: true, isDeleted: true, banStatus: true,
};
const isOpen = (user) => Boolean(user) && !user.isDeleted && (!user.banStatus || user.banStatus === 'ACTIVE');

async function findAccount(prisma, { channel, email, phoneNumber }) {
    if (channel === 'LINK') return prisma.user.findUnique({ where: { email }, select: ACCOUNT });
    // Two accounts can hold one number, and a code must not choose between them.
    const holders = await prisma.user.findMany({
        where: { phoneHash: hashPhone(phoneNumber), phoneVerified: true, isDeleted: false }, select: ACCOUNT, take: 2,
    });
    return holders.length === 1 ? holders[0] : null;
}

const destinationOf = (user, channel) => (channel === 'LINK' ? user.email : user.phoneVerified ? user.phoneNumber : null);
const sentToDigest = (secret, destination) => digest(`${secret}:${destination}`);

/** Why this account gets no link or code, in words for the person, or null. */
function insteadOfProof(user, channel) {
    if (!user.password) {
        const ways = [user.googleId && 'Google', user.appleId && 'Apple'].filter(Boolean).join(' or ');
        return `Your Azaman account has no password. ${ways ? `Sign in with ${ways} instead.` : `Write to ${SUPPORT} for help.`}`;
    }
    if (channel === 'TEXT' && user.role === 'ADMIN' && !user.isTwoFactorEnabled) {
        return 'This account cannot be reset by text alone. Ask for the email link instead.';
    }
    return null;
}

/** Writes the row, or answers null when the account has been sent enough. */
async function reserve(prisma, row) {
    return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`password-reset:${row.userId}`}, 0))`;
        const now = Date.now();
        await tx.passwordReset.deleteMany({ where: { userId: row.userId, createdAt: { lt: new Date(now - 24 * 60 * MINUTE) } } });
        const sent = await tx.passwordReset.findMany({ where: { userId: row.userId, channel: row.channel }, select: { createdAt: true } });
        const within = (ms) => sent.filter((r) => r.createdAt.getTime() > now - ms).length;
        if (within(LIMITS.gapMs) || within(60 * MINUTE) >= LIMITS.hour || sent.length >= LIMITS.day) return null;
        return tx.passwordReset.create({ data: { ...row, createdAt: new Date(now) } });
    });
}

/**
 * Look the account up and send what it should get. Runs after the answer has
 * gone, so its outcome is only in the log, and never with the address.
 * @param {{channel: 'LINK'|'TEXT', place: string, email?: string, phoneNumber?: string, secret: string, ipAddress?: string}} asked
 */
async function sendProof(app, asked) {
    const { channel, place, secret } = asked;
    const prisma = app.get('prisma');
    const user = await findAccount(prisma, asked);
    const to = isOpen(user) && destinationOf(user, channel);
    if (!to) return;

    const instead = insteadOfProof(user, channel);
    const minutes = channel === 'LINK' ? LINK_MINUTES : CODE_MINUTES;
    const code = channel === 'TEXT' && !instead ? newCode() : null;
    const row = await reserve(prisma, {
        id: digest(secret), userId: user.id, channel,
        codeDigest: code && codeDigest(secret, code),
        sentToDigest: sentToDigest(secret, to),
        tokenVersion: user.tokenVersion,
        // A message without a proof is kept only to count towards the limits.
        expiresAt: new Date(instead ? 0 : Date.now() + minutes * MINUTE),
    });
    if (!row) {
        logger.warn({ userId: user.id, channel }, '[password-reset] not sent: this account has been sent enough');
        return;
    }
    try {
        if (channel === 'LINK') {
            const { origin } = resolveOrigin(PLACES[place]);
            // After the #, so that no server, log or referrer on the way sees it.
            const link = instead ? null : `${origin}/reset-password#${secret}`;
            await emailService.send({ to, ...resetEmail({ link, instead }) });
        } else {
            const sms = app.get('smsService');
            // Texts cost money: held to the server's caps on texted codes, where it has them.
            await sms.allowCodeText?.({ userId: user.id, phoneNumber: to, ipAddress: asked.ipAddress });
            await sms.sendSMS(to, instead ? `Azaman: ${instead}`
                : `Azaman: ${code} is your code to set a new password. It works for ${CODE_MINUTES} minutes. Never share it, not even with us. If you did not ask for it, do nothing.`);
        }
    } catch (err) {
        // Nothing arrived, so it must not count against the person.
        await prisma.passwordReset.deleteMany({ where: { id: row.id } });
        throw err;
    }
}

const paragraph = (text) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.5;color:#15181c">${text}</p>`;
const page = (inside) => `<div style="max-width:480px;margin:0 auto;padding:24px;font-family:system-ui,sans-serif">${inside}</div>`;

/** An email that says something and may carry one link to open. */
function linkEmail({ subject, says, link, button: label, unasked }) {
    const help = `Need help? Write to ${SUPPORT}.`;
    const button = link
        ? `<p style="margin:0 0 24px"><a href="${link}" style="display:inline-block;padding:14px 24px;border-radius:16px;background:#15181c;color:#ffffff;font-size:16px;text-decoration:none">${label}</a></p>` : '';
    return {
        subject,
        text: [...says, ...(link ? [link] : []), unasked, help].join('\n\n'),
        html: page(says.map(paragraph).join('') + button + paragraph(unasked) + paragraph(help)),
    };
}

function resetEmail({ link, instead }) {
    const asked = 'Someone asked for a new password for your Azaman account.';
    const says = instead ? [asked, instead]
        : [`${asked} Open this link to choose one. It works once, for ${LINK_MINUTES} minutes.`];
    return linkEmail({
        subject: instead ? 'How to sign in to Azaman' : 'Choose a new Azaman password',
        says, link, button: 'Choose a new password',
        unasked: 'If you did not ask for this, you can ignore it. Your password has not changed.',
    });
}

const INVALID = Object.freeze({ ok: false, code: 'RESET_INVALID' });

/** Take one of the row's tries, and answer the row, or null when it is over. */
async function takeTry(prisma, { secret, channel }) {
    if (!isSecret(secret)) return null;
    const id = digest(secret);
    const taken = await prisma.passwordReset.updateMany({
        where: { id, channel, attempts: { lt: TRIES }, expiresAt: { gt: new Date() } },
        data: { attempts: { increment: 1 } },
    });
    return taken.count === 1 ? prisma.passwordReset.findUnique({ where: { id } }) : null;
}

const newCode = () => String(crypto.randomInt(10 ** CODE_LENGTH)).padStart(CODE_LENGTH, '0');
const codeDigest = (secret, code) => digest(`${secret}:${code}`);

/** Whether what was typed is the code that belongs to this row. */
function isCode(row, secret, given) {
    const typed = typeof given === 'string' ? given.replace(/\D/g, '') : '';
    const sent = Buffer.from(row.codeDigest || '');
    const tried = Buffer.from(codeDigest(secret, typed));
    return sent.length === tried.length && crypto.timingSafeEqual(sent, tried);
}

/**
 * The authenticator or backup code of an account that has the authenticator on.
 * The lockout is not asked: anyone can lock an account by guessing at its
 * password, and this is the way out of that. The row's five tries bound the
 * guesses here.
 * @returns {Promise<{ok: true, second: string|null}|{ok: false, code: string}>}
 */
async function checkSecond(app, user, totpToken) {
    if (!user.isTwoFactorEnabled) return { ok: true, second: null };
    if (!totpToken) return { ok: false, code: 'RESET_TOTP_REQUIRED' };
    const verdict = await checkSignInCode(app, user, totpToken);
    if (!verdict.ok) {
        if (verdict.guess) await recordFailedAttempt(app.get('prisma'), user.id);
        return { ok: false, code: 'RESET_TOTP_DENIED' };
    }
    return { ok: true, second: verdict.backupCodesLeft === undefined ? 'AUTHENTICATOR' : 'BACKUP_CODE' };
}

/**
 * Check the proof and, when it is enough, set the password.
 * @param {{token?: string, requestId?: string, code?: string, newPassword: string, totpToken?: string, ipAddress?: string}} given
 * @returns {Promise<{ok: true}|{ok: false, code: string}>}
 * @throws {TotpClaimStoreUnavailableError} when an authenticator code cannot be checked now
 */
async function finishReset(app, given) {
    const prisma = app.get('prisma');
    const channel = given.token === undefined ? 'TEXT' : 'LINK';
    const secret = channel === 'LINK' ? given.token : given.requestId;
    const reset = await takeTry(prisma, { secret, channel });
    if (!reset) return INVALID;
    if (channel === 'TEXT' && !isCode(reset, secret, given.code)) return INVALID;

    const user = await prisma.user.findUnique({ where: { id: reset.userId }, select: ACCOUNT });
    const to = isOpen(user) && destinationOf(user, channel);
    if (!to || sentToDigest(secret, to) !== reset.sentToDigest || user.tokenVersion !== reset.tokenVersion) return INVALID;
    if (insteadOfProof(user, channel)) return INVALID;

    const checked = await checkSecond(app, user, given.totpToken);
    if (!checked.ok) return checked;
    const { second } = checked;

    const password = await bcrypt.hash(given.newPassword, 12);
    const done = await prisma.$transaction(async (tx) => {
        // The account first, then its sessions: a sign-in being opened now
        // waits for this row and then sees the new tokenVersion
        // (services/authTokenService.js). Only while the account is still as it
        // was checked, so of two requests with one proof the second stops here.
        const written = await tx.user.updateMany({
            where: {
                id: user.id, tokenVersion: user.tokenVersion, password: user.password, email: user.email,
                phoneNumber: user.phoneNumber, phoneVerified: user.phoneVerified, role: user.role,
                isTwoFactorEnabled: user.isTwoFactorEnabled, isDeleted: false, banStatus: user.banStatus,
            },
            data: { password, tokenVersion: { increment: 1 }, failedLoginAttempts: 0, lockedUntil: null, ...NO_PHONE },
        });
        if (written.count !== 1) return false;
        await tx.passwordReset.deleteMany({ where: { userId: user.id } });
        await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
        await tx.auditLog.create({
            data: {
                actorId: user.id, action: 'PASSWORD_RESET', targetType: 'USER', targetId: String(user.id),
                metadata: { proof: channel, second }, ipAddress: given.ipAddress ?? null,
            },
        });
        return true;
    // Hashing in other requests can hold this process up. Waiting for a turn is
    // not a failure, so it is not answered as one.
    }, { maxWait: 15_000, timeout: 20_000 });
    if (!done) return INVALID;
    logger.warn({ userId: user.id, proof: channel, second }, '[password-reset] password reset, every session ended');
    try {
        app.get('socketio')?.in(`user_${user.id}`).disconnectSockets(true);
    } catch (err) {
        logger.warn({ userId: user.id, err: err.message }, '[password-reset] could not close live connections');
    }
    setImmediate(() => tellAboutReset(app, user));
    return { ok: true };
}

/** On every channel that works. One that fails does not stop the others. */
async function tellAboutReset(app, user) {
    const body = `The password of your Azaman account was changed, and every device was signed out. If this was not you, write to ${SUPPORT} now.`;
    const ways = {
        app: async () => {
            const NotificationService = require('../notificationService');
            await new NotificationService(app.get('prisma'), app.get('socketio')).sendNotification({
                userId: user.id, title: 'Your password was changed', body, category: 'SECURITY_ACCOUNT', actionPayload: {},
            });
        },
        email: async () => {
            if (emailService.provider === 'mock') return;
            await emailService.send({ to: user.email, subject: 'Your Azaman password was changed', text: body, html: page(paragraph(body)) });
        },
        text: async () => {
            if (user.phoneVerified && user.phoneNumber && availableChannels(app, 'app').text) {
                await app.get('smsService').sendSMS(user.phoneNumber, `Azaman: ${body}`);
            }
        },
    };
    for (const [way, tell] of Object.entries(ways)) {
        try {
            await tell();
        } catch (err) {
            logger.warn({ userId: user.id, way, code: err.code || err.name }, '[password-reset] could not tell the person this way');
        }
    }
}

module.exports = {
    availableChannels, sendProof, finishReset, newSecret,
    PLACES, SUPPORT, LINK_MINUTES, CODE_MINUTES, CODE_LENGTH, TRIES, LIMITS,
    // For the forgotten PIN (pinReset.js) and a new phone (pinSignIn.js), which work the same way.
    ACCOUNT, INVALID, MINUTE, digest, isSecret, isOpen, reserve, sentToDigest, takeTry, checkSecond, linkEmail,
    newCode, codeDigest, isCode,
};
