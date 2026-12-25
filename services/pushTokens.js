// services/pushTokens.js
// =============================================================================
// Which phone a person's notices go to.
//
// A push address belongs to a phone, and to the one session signed in on it.
// Saving it for one person takes it from everybody else, and it goes when its
// session ends: signing out, a changed password, a session that was revoked.
//
// User.fcmSession is that session's handle (services/sessionHandle.js). It is
// null for an address saved before the column, or by an access token that does
// not say which session it belongs to.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { sessionHandle } = require('./sessionHandle');

/** The longest address kept. Real ones are under 300. */
const TOKEN_MAX = 1024;

/** What a row holds when no phone gets this person's notices. */
const NO_PHONE = Object.freeze({ fcmToken: null, fcmSession: null });

const live = (userId) => ({ userId, revokedAt: null, expiresAt: { gt: new Date() } });

/** The live refresh token a handle stands for, or null. */
async function liveSession(db, userId, handle) {
    const rows = await db.refreshToken.findMany({ where: live(userId), select: { id: true } });
    return rows.find((r) => sessionHandle(r.id) === handle) || null;
}

/**
 * Keeps this phone's address for this person, and for nobody else.
 * @param {string|null} session the handle of the session that sent it
 * @returns {Promise<boolean>} false when that session has already ended
 */
async function savePushToken(prisma, { userId, token, session = null }) {
    return prisma.$transaction(async (tx) => {
        // One save of an address at a time, and always the same order of rows,
        // so two people on one phone cannot both keep it.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`push:${token}`}))`;
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} OR "fcmToken" = ${token} ORDER BY "id" FOR UPDATE`;
        if (session) {
            const row = await liveSession(tx, userId, session);
            // Held until the end: a sign-out that lands now waits, and then
            // finds the address to take away.
            const held = row && await tx.refreshToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: null } });
            if (!held || held.count !== 1) return false;
        }
        await tx.user.updateMany({ where: { fcmToken: token, id: { not: userId } }, data: NO_PHONE });
        await tx.user.update({ where: { id: userId }, data: { fcmToken: token, fcmSession: session }, select: { id: true } });
        return true;
    });
}

/** The session named `handle` goes on under a new refresh token, and its phone with it. */
async function moveSession(db, userId, handle, refreshToken) {
    if (!handle) return;
    try {
        await db.user.updateMany({ where: { id: userId, fcmSession: handle }, data: { fcmSession: sessionHandle(refreshToken) } });
    } catch (err) {
        logger.warn({ userId, code: err.code || err.name }, '[push] a phone lost track of its session');
    }
}

/**
 * Forgets the person's phone when the session it belongs to is over. Call it
 * once the session has been ended. `keepUnknown` leaves an address whose
 * session was never written down.
 *
 * Never throws: the sign-out it follows already stands.
 */
async function dropEndedPhone(db, userId, { keepUnknown = false } = {}) {
    try {
        const held = await db.user.findUnique({ where: { id: userId }, select: { fcmToken: true, fcmSession: true } });
        if (!held?.fcmToken) return false;
        if (held.fcmSession ? await liveSession(db, userId, held.fcmSession) : keepUnknown) return false;
        // Only what was read: a phone signed in meanwhile keeps its own.
        const { count } = await db.user.updateMany({ where: { id: userId, fcmToken: held.fcmToken, fcmSession: held.fcmSession }, data: NO_PHONE });
        return count > 0;
    } catch (err) {
        logger.error({ userId, code: err.code || err.name }, '[push] a phone could not be forgotten');
        return false;
    }
}

/** Signing out: `refreshToken` is the one that was just revoked. */
async function signedOut(prisma, refreshToken) {
    try {
        const row = await prisma.refreshToken.findUnique({ where: { id: refreshToken }, select: { userId: true, userAgent: true } });
        // A browser never held a phone's address.
        if (row) await dropEndedPhone(prisma, row.userId, { keepUnknown: /^mozilla\//i.test(row.userAgent || '') });
    } catch (err) {
        logger.error({ code: err.code || err.name }, '[push] a signed-out phone could not be forgotten');
    }
}

/** The push service says this address is gone. */
async function dropDeadToken(prisma, token) {
    try {
        await prisma.user.updateMany({ where: { fcmToken: token }, data: NO_PHONE });
    } catch (err) {
        logger.warn({ code: err.code || err.name }, '[push] an address that is gone could not be removed');
    }
}

module.exports = { NO_PHONE, TOKEN_MAX, savePushToken, moveSession, dropEndedPhone, signedOut, dropDeadToken };
