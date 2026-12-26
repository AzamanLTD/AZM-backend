'use strict';
// =============================================================================
// Referral codes at sign-up (14 Dec 2026, owner approved).
//
// WHAT THIS FILE DOES NOW: finds the code's owner, refuses abuse, and records
// the link on the referred account (referredByCode, referredByUserId,
// referralAppliedAt). It pays nothing.
//
// RULES
//  - Everyone can invite: a member's code is their username. A code issued by
//    the company (influencerCode) comes first. Either is matched in any letter
//    case. Only an issued code is stored in referredByCode, because fee
//    profiles and commissions read that field; an ordinary invite records who
//    invited (referredByUserId) and nothing that moves money.
//  - One code per account, applied once: a second code is refused.
//  - A code may be added until referralApplyWindowDays (admin-settable, default
//    7) after sign-up.
//  - Self-referral is refused. Today that means: the code is the account's own,
//    or the account's phone (verified hash, or the number given) matches the
//    code owner's. The refusal is vague on
//    purpose (CODE_NOT_USABLE) so the rules are not easy to probe.
//  - The code owner's handle is returned only after a code is accepted, never
//    from a failed try, so codes cannot be used to look people up.
//
// REWARD TRIGGER SPEC (built in a later PR, the voucher phase; NOT here)
//  - Trigger: the referred customer's first PAID order in any of the five
//    verticals, created AFTER referralAppliedAt, with an order total at or
//    above an admin-settable cedi minimum.
//  - Reward: one discount voucher for each side (referrer and referred). Not
//    stored money. Amounts, minimum and the apply window are admin settings.
//  - Held until the order has cleared its refund window; reversed (voucher
//    voided) if the order is refunded or the account is closed for fraud.
//  - One reward per referred account, ever: dedup key "referral:<referredUserId>".
//  - Velocity caps (per referrer per week) are admin settings; a breach is
//    flagged to the admin portal for review, not silently paid.
//  - Still owed for abuse: a device signal (no device column exists on User
//    today) and a per-IP daily cap on new accounts using a code.
// =============================================================================

const { isAutomaticHandle } = require('../accountNames');
const { validateHandle } = require('./handlePolicy');
const { keptFor } = require('./pastUsernames');

const DEFAULT_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const CODE_RE = /^[A-Za-z0-9]{4,16}$/;
const OWNER_SELECT = { id: true, influencerCode: true, username: true, phoneHash: true, phoneNumber: true, isDeleted: true };

const normalizeCode = (raw) => (typeof raw === 'string' ? raw.trim().replace(/\s+/g, '') : '');

/** The code a member hands out, or null until they have picked a username. */
function inviteCodeOf({ influencerCode, username }) {
    if (typeof influencerCode === 'string' && CODE_RE.test(influencerCode)) return influencerCode;
    return validateHandle(username).ok && !isAutomaticHandle(username) ? username : null;
}

/** @returns the code's owner with the `code` in its own spelling, or null. */
async function findCodeOwner(prisma, code) {
    if (CODE_RE.test(code)) {
        const owner = await prisma.user.findFirst({
            where: { influencerCode: { equals: code, mode: 'insensitive' } },
            select: OWNER_SELECT,
        });
        if (owner && owner.influencerCode) return owner.isDeleted ? null : { ...owner, code: owner.influencerCode };
    }
    if (!validateHandle(code).ok || isAutomaticHandle(code)) return null;
    let member = await prisma.user.findFirst({
        where: { username: { equals: code, mode: 'insensitive' } },
        select: OWNER_SELECT,
    });
    // An invitation sent before the person changed their username.
    const before = member ? null : await keptFor(prisma, code);
    if (before) member = await prisma.user.findUnique({ where: { id: before }, select: OWNER_SELECT });
    if (!member || !member.username || member.isDeleted) return null;
    return { ...member, code: member.influencerCode || member.username };
}

/** What to store on the account that was invited. */
const linkTo = (owner, now) => ({
    ...(owner.influencerCode ? { referredByCode: owner.influencerCode } : {}),
    referredByUserId: owner.id,
    referralAppliedAt: now,
});

/**
 * The abuse checks, in one place so a new signal is one more line here.
 * `referred` is the account being referred (id may be null at registration,
 * when it does not exist yet); `owner` is the code owner.
 * @returns {string|null} a reason, or null when the code may be used.
 */
function abuseReason({ owner, referred }) {
    if (referred.id != null && owner.id === referred.id) return 'SELF_REFERRAL';
    if (referred.phoneHash && owner.phoneHash && referred.phoneHash === owner.phoneHash) return 'SAME_PHONE';
    const a = phoneTail(referred.phoneNumber);
    if (a && a === phoneTail(owner.phoneNumber)) return 'SAME_PHONE';
    return null;
}

// The last nine digits of a phone number, so 0244000111, 244000111 and
// +233244000111 are the same number. null when there are too few digits.
function phoneTail(raw) {
    const digits = typeof raw === 'string' ? raw.replace(/\D/g, '') : '';
    return digits.length >= 9 ? digits.slice(-9) : null;
}

async function windowDays(prisma) {
    try {
        const s = await prisma.globalSettings.findUnique({ where: { id: 1 }, select: { referralApplyWindowDays: true } });
        const n = s && s.referralApplyWindowDays;
        return Number.isInteger(n) && n > 0 ? n : DEFAULT_WINDOW_DAYS;
    } catch (_) {
        return DEFAULT_WINDOW_DAYS;
    }
}

/**
 * For a new account being created: what to store, and what to tell the app.
 * Never throws for a bad code; the account is created either way.
 * @returns {Promise<{data: object, referral: object|null}>}
 */
async function referralForNewAccount(prisma, rawCode, { phoneNumber = null, now = new Date() } = {}) {
    const sent = typeof rawCode === 'string' ? rawCode.trim().slice(0, 64) : '';
    if (!sent) return { data: {}, referral: null };
    const owner = await findCodeOwner(prisma, normalizeCode(sent));
    if (!owner) return { data: {}, referral: { code: sent, applied: false, reason: 'UNKNOWN_CODE' } };
    if (abuseReason({ owner, referred: { id: null, phoneNumber } })) {
        return { data: {}, referral: { code: sent, applied: false, reason: 'CODE_NOT_USABLE' } };
    }
    return {
        data: linkTo(owner, now),
        referral: { code: owner.code, applied: true },
    };
}

/**
 * For an existing account adding a code. Server-confirmed: `applied: true` only
 * after the row is written.
 * @returns {Promise<{ok: true, code, referrer: {username}, appliedAt} | {ok: false, status: number, reason: string, windowDays?: number}>}
 */
async function applyCodeToAccount(prisma, userId, rawCode, { now = new Date() } = {}) {
    const code = normalizeCode(rawCode);
    const me = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, createdAt: true, referredByCode: true, referredByUserId: true, phoneHash: true, phoneNumber: true },
    });
    if (!me) return { ok: false, status: 404, reason: 'ACCOUNT_NOT_FOUND' };
    if (me.referredByCode || me.referredByUserId != null) return { ok: false, status: 409, reason: 'ALREADY_HAS_CODE' };

    const days = await windowDays(prisma);
    if (now.getTime() - new Date(me.createdAt).getTime() > days * DAY_MS) {
        return { ok: false, status: 409, reason: 'WINDOW_CLOSED', windowDays: days };
    }

    const owner = await findCodeOwner(prisma, code);
    if (!owner) return { ok: false, status: 404, reason: 'UNKNOWN_CODE' };
    if (abuseReason({ owner, referred: me })) return { ok: false, status: 422, reason: 'CODE_NOT_USABLE' };

    // updateMany with the empty-code guard so two quick taps cannot link twice.
    const done = await prisma.user.updateMany({
        where: { id: me.id, referredByCode: null, referredByUserId: null },
        data: linkTo(owner, now),
    });
    if (!done || done.count !== 1) return { ok: false, status: 409, reason: 'ALREADY_HAS_CODE' };
    return { ok: true, code: owner.code, referrer: { username: owner.username }, appliedAt: now };
}

module.exports = { DEFAULT_WINDOW_DAYS, CODE_RE, normalizeCode, inviteCodeOf, findCodeOwner, abuseReason, referralForNewAccount, applyCodeToAccount };
