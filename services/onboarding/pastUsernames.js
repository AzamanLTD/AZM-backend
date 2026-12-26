// services/onboarding/pastUsernames.js
// =============================================================================
// Changing a username, and what happens to the one before (26 Dec 2026).
//
// People are found, invited and paid by their username, so a name somebody just
// left must not go to a stranger the same day. It stays theirs for KEPT_DAYS:
// nobody else can take it, an invitation with it still reaches them, a search
// for the whole of it finds them, and they can take it back. One change every
// WAIT_DAYS; picking the first one, instead of the stand-in an account starts
// with, does not count.
//
// A lookup reads the living names first and these second. A name moves from one
// to the other in one transaction, so in that order it is never missed.
// =============================================================================
'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
const WAIT_DAYS = 30;
const KEPT_DAYS = 180;

const keyOf = (name) => String(name).trim().toLowerCase();

/** Whose name was this until lately? The user's id, or null. */
async function keptFor(prisma, name, { now = new Date() } = {}) {
    const row = await prisma.pastUsername.findUnique({ where: { nameKey: keyOf(name) }, select: { userId: true, leftAt: true } });
    return row && row.leftAt.getTime() > now.getTime() - KEPT_DAYS * DAY_MS ? row.userId : null;
}

/** From when may this person change their username? null: now. */
async function mayChangeFrom(prisma, userId, { now = new Date() } = {}) {
    const last = await prisma.pastUsername.findFirst({ where: { userId }, orderBy: { leftAt: 'desc' }, select: { leftAt: true } });
    if (!last) return null;
    const from = new Date(last.leftAt.getTime() + WAIT_DAYS * DAY_MS);
    return from > now ? from : null;
}

/** One name for another. False when the old one was already gone. */
function exchange(prisma, userId, from, to, { now = new Date() } = {}) {
    return prisma.$transaction(async (tx) => {
        const { count } = await tx.user.updateMany({ where: { id: userId, username: from }, data: { username: to } });
        if (count !== 1) return false;
        // Taken back, or free again after its time: it is a living name now.
        await tx.pastUsername.deleteMany({ where: { nameKey: keyOf(to) } });
        const left = { userId, name: from, leftAt: now };
        await tx.pastUsername.upsert({ where: { nameKey: keyOf(from) }, create: { nameKey: keyOf(from), ...left }, update: left });
        return true;
    });
}

module.exports = { keptFor, mayChangeFrom, exchange, WAIT_DAYS, KEPT_DAYS };
