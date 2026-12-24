'use strict';
// =============================================================================
// Phones that may sign in to an account with its PIN.
//
// A phone becomes one when it signs in in full, or gives the right PIN while
// signed in, and asks for it (`rememberDevice: true`). It is then given 256
// random bits to keep in its secure storage; only their digest is kept here.
//
// It stops being one when: it is forgotten from the list of devices; its session
// is signed out from there, alone, with the others or everywhere; the password
// changes in any way (the row is tied to it); ten wrong PINs in a row; or the
// account is deleted.
//
// Accounts that can reach the admin portal, the support desk or a business
// never become one: their sign-in opens more than a wallet.
// =============================================================================

const logger = require('../../src/config/logger');
const { digest, isSecret, newSecret } = require('./passwordReset');
const { sessionHandle, currentHandle } = require('../sessionHandle');
const { supportAccount } = require('../support/access');
const { findOwnedBusiness } = require('../ownedBusiness');

const MAX_PHONES = 10;
const MAX_WRONG_PINS = 10;

const passwordDigest = (user) => digest(`trusted-device:${user.password || ''}`);
const cut = (text) => (typeof text === 'string' ? text.slice(0, 300) : null);
const seenOn = (req) => ({ userAgent: cut(req.headers?.['user-agent']), ipAddress: req.ip ?? null, lastUsedAt: new Date() });

/** Accounts that always sign in in full. */
async function needsFullSignIn(prisma, user) {
    if (user.role === 'ADMIN') return true;
    const userId = user.id;
    const found = await Promise.all([
        prisma.azamanTeamRole.findFirst({ where: { userId }, select: { userId: true } }),
        findOwnedBusiness(prisma, userId, { select: { id: true } }),
        prisma.businessEmployee.findFirst({ where: { userId, status: 'ACTIVE' }, select: { id: true } }),
        supportAccount(prisma, userId),
    ]);
    return found.some(Boolean);
}

/**
 * Make the phone a known one, when it asked for it. What it answers belongs in
 * the answer to the phone. Never throws: the sign-in it follows has succeeded.
 * @param {object} user the account, with `role` and `password`
 * @param {string} [refreshToken] of the session just opened; else the request's own
 * @returns {Promise<{deviceToken?: string}>} empty when there is nothing new to keep
 */
async function rememberPhone(req, user, refreshToken) {
    if (req.body?.rememberDevice !== true) return {};
    try {
        const prisma = req.app.get('prisma');
        const session = refreshToken ? sessionHandle(refreshToken) : currentHandle(req);
        const held = isSecret(req.body.device) ? digest(req.body.device) : null;
        if (await needsFullSignIn(prisma, user)) return {};
        if (held) {
            const kept = await prisma.trustedDevice.updateMany({
                where: { secretDigest: held, userId: user.id, passwordDigest: passwordDigest(user) },
                data: { ...seenOn(req), session, wrongPins: 0 },
            });
            if (kept.count === 1) return {};
            // It belonged to another account or an old password.
            await prisma.trustedDevice.deleteMany({ where: { secretDigest: held } });
        }
        const secret = newSecret();
        await prisma.trustedDevice.create({
            data: { userId: user.id, secretDigest: digest(secret), passwordDigest: passwordDigest(user), session, ...seenOn(req) },
        });
        const old = await prisma.trustedDevice.findMany({ where: { userId: user.id }, orderBy: { lastUsedAt: 'desc' }, skip: MAX_PHONES, select: { id: true } });
        if (old.length) await prisma.trustedDevice.deleteMany({ where: { id: { in: old.map((d) => d.id) } } });
        return { deviceToken: secret };
    } catch (err) {
        logger.error({ userId: user.id, code: err.code || err.name }, '[sign-in] could not remember this phone');
        return {};
    }
}

/** The phone this credential belongs to, or null. */
async function findPhone(prisma, secret) {
    return isSecret(secret) ? prisma.trustedDevice.findUnique({ where: { secretDigest: digest(secret) } }) : null;
}

/** One wrong PIN on this phone. After ten in a row it is no longer a known one. */
async function countWrongPin(prisma, phone) {
    await prisma.trustedDevice.updateMany({ where: { id: phone.id }, data: { wrongPins: { increment: 1 } } });
    const gone = await prisma.trustedDevice.deleteMany({ where: { id: phone.id, wrongPins: { gte: MAX_WRONG_PINS } } });
    if (gone.count) logger.warn({ userId: phone.userId }, '[sign-in] phone forgotten after ten wrong PINs');
    return gone.count > 0;
}

/** @returns {Promise<boolean>} false when the phone was forgotten in the meantime */
async function usedPhone(req, phone, refreshToken) {
    const kept = await req.app.get('prisma').trustedDevice.updateMany({
        where: { id: phone.id }, data: { ...seenOn(req), session: sessionHandle(refreshToken), wrongPins: 0 },
    });
    return kept.count === 1;
}

/** Called by every refresh. Best effort: it must not fail one. */
async function followSession(prisma, userId, before, after) {
    try {
        await prisma.trustedDevice?.updateMany({ where: { userId, session: sessionHandle(before) }, data: { session: sessionHandle(after) } });
    } catch (err) {
        logger.warn({ userId, code: err.code || err.name }, '[sign-in] a known phone lost track of its session');
    }
}

/** For the list of devices. null when they cannot be read. */
async function knownPhones(prisma, userId) {
    try {
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } });
        return await prisma.trustedDevice.findMany({
            where: { userId, passwordDigest: passwordDigest(user) },
            select: { id: true, userAgent: true, ipAddress: true, createdAt: true, lastUsedAt: true, session: true },
            orderBy: { lastUsedAt: 'desc' },
        });
    } catch (err) {
        logger.warn({ userId, code: err.code || err.name }, '[sign-in] could not list the known phones');
        return null;
    }
}

const forgetPhone = async (prisma, userId, id) => (await prisma.trustedDevice.deleteMany({ where: { id, userId } })).count > 0;

/** By the phone itself, which need not be signed in. */
async function forgetThisPhone(prisma, secret) {
    if (isSecret(secret)) await prisma.trustedDevice.deleteMany({ where: { secretDigest: digest(secret) } });
}

module.exports = {
    MAX_PHONES, MAX_WRONG_PINS, passwordDigest, needsFullSignIn, rememberPhone, findPhone, countWrongPin, usedPhone,
    followSession, knownPhones, forgetPhone, forgetThisPhone,
};
