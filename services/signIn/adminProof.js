'use strict';
// =============================================================================
// "Is it really you?" in the admin portal, before the gravest acts: who has
// power, who is banned, whose papers are accepted, where money goes.
//
// An administrator answers once, with the code of their authenticator, or their
// password, or a fresh Google or Apple sign-in, whichever the account has. The
// answer is a signed note that lasts a quarter of an hour, which the portal
// sends with those acts (header X-Admin-Proof, middleware/requireAdminProof).
//
// The note is not a sign-in: it names no `id`, which every sign-in token must.
// It ends early when the password changes or all sessions are ended.
// =============================================================================

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { verifyAndClaimTotp } = require('../../src/services/totpStepClaimService');
const { verifyProviderSignIn } = require('../providerReauth');

const TYPE = 'admin-proof';
const MINUTES = 15;

const SELECT = Object.freeze({
    password: true, isTwoFactorEnabled: true, twoFactorSecret: true, googleId: true, appleId: true,
});

/** How this account can answer: ['code'], or any of 'password', 'google', 'apple'. */
function waysOf(account) {
    if (!account) return [];
    if (account.isTwoFactorEnabled) return ['code'];
    return [account.password && 'password', account.googleId && 'google', account.appleId && 'apple'].filter(Boolean);
}

async function waysFor(prisma, userId) {
    return waysOf(await prisma.user.findUnique({ where: { id: userId }, select: SELECT }));
}

const no = (status, code, message, more) => ({ ok: false, status, code, message, ...more });

/**
 * Checks what was handed in: { totpToken } | { password } | { ssoProvider, ssoIdToken }.
 * { ok: true }, or a refusal. `totp` holds the authenticator's own refusal.
 */
async function check(prisma, userId, given = {}, now = Date.now()) {
    const account = await prisma.user.findUnique({ where: { id: userId }, select: SELECT });
    if (!account) return no(401, 'AUTH_REQUIRED', 'Authentication required.');
    const ways = waysOf(account);

    if (account.isTwoFactorEnabled) {
        if (!given.totpToken) return no(401, '2FA_REQUIRED', 'Enter the code from your authenticator app.', { ways });
        const verdict = await verifyAndClaimTotp({ prisma, userId, secret: account.twoFactorSecret, token: given.totpToken });
        return verdict.ok ? { ok: true } : { ok: false, totp: verdict };
    }
    if (given.password && account.password) {
        if (typeof given.password === 'string' && await bcrypt.compare(given.password, account.password)) return { ok: true };
        return no(401, 'PASSWORD_INVALID', 'That password is not right.', { ways });
    }
    if (given.ssoProvider || given.ssoIdToken) {
        const verdict = await verifyProviderSignIn({
            provider: given.ssoProvider, idToken: given.ssoIdToken, user: account, nowSeconds: Math.floor(now / 1000),
        });
        return verdict.ok ? { ok: true } : no(verdict.status, verdict.code, verdict.message, { ways });
    }
    return no(401, 'PROOF_REQUIRED', account.password
        ? 'Enter your password.'
        : 'Sign in again with Google or Apple to confirm it is you.', { ways });
}

/** @returns {{ proof: string, until: string }} */
function make({ id, tokenVersion }) {
    const until = new Date(Date.now() + MINUTES * 60_000);
    const proof = jwt.sign({ typ: TYPE, tokenVersion: tokenVersion ?? 0 }, process.env.JWT_SECRET, { subject: String(id), expiresIn: MINUTES * 60 });
    return { proof, until: until.toISOString() };
}

/** Is this note this person's, and still good? */
function holds(proof, user) {
    if (typeof proof !== 'string' || !proof || !user?.id) return false;
    try {
        const note = jwt.verify(proof, process.env.JWT_SECRET, { subject: String(user.id) });
        return note.typ === TYPE && note.tokenVersion === (user.tokenVersion ?? 0);
    } catch {
        return false;
    }
}

module.exports = { MINUTES, waysFor, waysOf, check, make, holds };
