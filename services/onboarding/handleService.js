'use strict';
// =============================================================================
// Handle availability and the 10-minute hold (14 Dec 2026).
//
// A name is taken when an account has it (any letter case) or when another
// person's unexpired hold has it. The answer to the outside is only free or
// taken: a name held by someone is reported as taken, the same as a name an
// account owns, so the route cannot be used to learn who is signing up.
// A hold is a courtesy to a person partway through sign-up, not ownership: the
// name is theirs only when the account is created (register claims the hold).
// =============================================================================
const crypto = require('crypto');
const { validateHandle, validateNewHandle, suggestionCandidates } = require('./handlePolicy');
const { isAutomaticHandle } = require('../accountNames');
const past = require('./pastUsernames');

const HOLD_MINUTES = 10;
const HOLD_MS = HOLD_MINUTES * 60 * 1000;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

// True when an account uses this handle, in any letter case, or left it lately.
// `exceptFor`: the account asking, which may take back a name of its own.
async function accountHasHandle(prisma, handle, { exceptFor = null, now = new Date() } = {}) {
    const hit = await prisma.user.findFirst({
        where: { username: { equals: handle, mode: 'insensitive' }, ...(exceptFor ? { id: { not: exceptFor } } : {}) },
        select: { id: true },
    });
    if (hit) return true;
    const keeper = await past.keptFor(prisma, handle, { now });
    return keeper !== null && keeper !== exceptFor;
}

// The unexpired hold on this handle, if any.
async function activeHold(prisma, key, now) {
    return prisma.handleHold.findFirst({
        where: { handleKey: key, expiresAt: { gt: now } },
        select: { id: true, deviceId: true, expiresAt: true },
    });
}

/**
 * Is the handle free for this asker? A hold the asker owns (same holdId) does
 * not block them.
 * A name that reads as Azaman staff has the reason RESERVED, which apps already
 * know, and `refusal` with the code and the words for it.
 * @returns {Promise<{status: 'AVAILABLE'|'TAKEN'|'INVALID', reason?: string, refusal?: object, handle: string}>}
 */
async function checkHandle(prisma, raw, { holdId = null, exceptFor = null, current = null, now = new Date() } = {}) {
    const v = validateNewHandle(raw);
    const invalid = { status: 'INVALID', reason: v.reason, refusal: v.refusal, handle: v.handle };
    if (!v.ok && !v.legacyShape) return invalid;
    if (await accountHasHandle(prisma, v.handle, { exceptFor, now })) return { status: 'TAKEN', handle: v.handle };
    const key = v.handle.toLowerCase();
    if (!v.ok && !(exceptFor != null && (current?.toLowerCase() === key ||
        await past.keptFor(prisma, key, { now }) === exceptFor))) return invalid;
    const hold = await activeHold(prisma, key, now);
    if (hold && hold.id !== holdId) return { status: 'TAKEN', handle: v.handle };
    return { status: 'AVAILABLE', handle: v.handle };
}

// Up to three names near the taken one that are free right now.
async function suggestFree(prisma, handle, { now = new Date(), rand } = {}) {
    const candidates = suggestionCandidates(handle, rand);
    if (candidates.length === 0) return [];
    const [users, holds, left] = await Promise.all([
        prisma.user.findMany({
            where: { OR: candidates.map((c) => ({ username: { equals: c, mode: 'insensitive' } })) },
            select: { username: true },
        }),
        prisma.handleHold.findMany({
            where: { handleKey: { in: candidates.map((c) => c.toLowerCase()) }, expiresAt: { gt: now } },
            select: { handleKey: true },
        }),
        prisma.pastUsername.findMany({ where: { nameKey: { in: candidates.map((c) => c.toLowerCase()) } }, select: { nameKey: true } }),
    ]);
    const used = new Set([...users.map((u) => u.username.toLowerCase()), ...holds.map((h) => h.handleKey), ...left.map((n) => n.nameKey)]);
    return candidates.filter((c) => !used.has(c.toLowerCase())).slice(0, 3);
}

/**
 * Hold a handle for HOLD_MINUTES for one device. Server-confirmed: the caller
 * shows "held" only from the returned hold.
 * @returns {Promise<{held: true, holdId, handle, expiresAt} | {held: false, code: 'HANDLE_INVALID'|'HANDLE_TAKEN'|'DEVICE_INVALID', reason?: string}>}
 */
async function holdHandle(prisma, raw, deviceId, { now = new Date() } = {}) {
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) {
        return { held: false, code: 'DEVICE_INVALID' };
    }
    const v = validateNewHandle(raw);
    const invalid = { held: false, code: 'HANDLE_INVALID', reason: v.reason, refusal: v.refusal };
    if (!v.ok && !v.legacyShape) return invalid;
    if (await accountHasHandle(prisma, v.handle, { now })) return { held: false, code: 'HANDLE_TAKEN' };
    if (!v.ok) return invalid;

    const mine = await prisma.handleHold.findFirst({
        where: { deviceId },
        select: { id: true, handleKey: true, expiresAt: true },
    });
    // The same device asking again for the same handle keeps its hold; it does
    // not get a longer one, so a hold cannot be kept forever by repeating.
    if (mine && mine.handleKey === v.key && mine.expiresAt > now) {
        return { held: true, holdId: mine.id, handle: v.handle, expiresAt: mine.expiresAt };
    }
    const other = await activeHold(prisma, v.key, now);
    if (other && other.deviceId !== deviceId) return { held: false, code: 'HANDLE_TAKEN' };

    // One hold per device and per handle: drop this device's old hold and any
    // expired hold on this handle, then write the new one. The unique indexes
    // decide a race: the loser gets HANDLE_TAKEN.
    await prisma.handleHold.deleteMany({
        where: { OR: [{ deviceId }, { handleKey: v.key, expiresAt: { lte: now } }] },
    });
    const expiresAt = new Date(now.getTime() + HOLD_MS);
    try {
        const row = await prisma.handleHold.create({
            data: { id: crypto.randomUUID(), handle: v.handle, handleKey: v.key, deviceId, expiresAt },
            select: { id: true },
        });
        return { held: true, holdId: row.id, handle: v.handle, expiresAt };
    } catch (err) {
        if (err && err.code === 'P2002') return { held: false, code: 'HANDLE_TAKEN' };
        throw err;
    }
}

/**
 * For register: does another person's unexpired hold stand in the way of this
 * handle? A matching holdId (the person's own hold) does not.
 */
async function holdBlocksHandle(prisma, raw, holdId, { now = new Date() } = {}) {
    const v = validateHandle(raw);
    if (!v.ok) return false; // the register validator reports the bad name
    const hold = await activeHold(prisma, v.key, now);
    return Boolean(hold && hold.id !== holdId);
}

// After the account exists: drop the hold on that handle (best effort).
async function releaseHold(prisma, raw) {
    const v = validateHandle(raw);
    if (!v.ok) return;
    await prisma.handleHold.deleteMany({ where: { handleKey: v.key } });
}

const REASONS = Object.freeze({
    HANDLE_REQUIRED: 'Type a username.',
    TOO_SHORT: 'Use at least 5 characters.',
    TOO_LONG: 'Use 24 characters or fewer.',
    BAD_CHARACTERS: 'Start with a letter and use only letters, numbers and _.',
});

/**
 * Whether this person chose their username, and from when they may change it
 * (null: now).
 */
async function handleOf(prisma, userId, { now = new Date() } = {}) {
    const { username } = await prisma.user.findUnique({ where: { id: userId }, select: { username: true } });
    const chosen = !isAutomaticHandle(username);
    const from = chosen ? await past.mayChangeFrom(prisma, userId, { now }) : null;
    return { username, chosen, mayChangeFrom: from };
}

const dayInWords = (date) => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'Africa/Accra' });

/**
 * A member picks a username: the first one, instead of the stand-in an account
 * made with Google or Apple starts with, or a different one later
 * (pastUsernames.js).
 * @returns {Promise<{ok: true, handle} | {ok: false, status, code, message, suggestions?, mayChangeFrom?}>}
 */
async function chooseHandle(prisma, userId, raw, { now = new Date() } = {}) {
    const { username, chosen, mayChangeFrom } = await handleOf(prisma, userId, { now });
    // The name they have, or the answer to a choice whose reply was lost.
    if (chosen && typeof raw === 'string' && raw.trim() === username) return { ok: true, handle: username };
    const choice = validateNewHandle(raw);
    if (chosen && choice.ok && choice.key === username) return { ok: true, handle: username };
    if (mayChangeFrom) {
        return {
            ok: false, status: 409, code: 'HANDLE_CHANGED_LATELY', mayChangeFrom,
            message: `You changed your username lately. You can change it again on ${dayInWords(mayChangeFrom)}.`,
        };
    }
    const check = await checkHandle(prisma, raw, { exceptFor: userId, current: username, now });
    if (check.status === 'INVALID') {
        const refusal = check.refusal || { code: 'HANDLE_INVALID', message: REASONS[check.reason] || 'That username is not available. Choose a different one.' };
        return { ok: false, status: 400, ...refusal };
    }
    const taken = async () => ({
        ok: false, status: 409, code: 'HANDLE_TAKEN', message: 'Somebody has that username. Choose a different one.',
        suggestions: await suggestFree(prisma, check.handle),
    });
    if (check.status === 'TAKEN') return taken();
    const handle = choice.ok ? choice.key : check.handle;
    try {
        const done = chosen
            ? await past.exchange(prisma, userId, username, handle, { now })
            : (await prisma.user.updateMany({ where: { id: userId, username }, data: { username: handle } })).count === 1;
        // Chosen on another phone in the same moment: say what it is now.
        return done ? { ok: true, handle } : chooseHandle(prisma, userId, raw, { now });
    } catch (err) {
        if (err && err.code === 'P2002') return taken();
        throw err;
    }
}

module.exports = {
    chooseHandle, handleOf,
    HOLD_MINUTES, HOLD_MS, DEVICE_ID_RE,
    accountHasHandle, checkHandle, suggestFree, holdHandle, holdBlocksHandle, releaseHold,
};
