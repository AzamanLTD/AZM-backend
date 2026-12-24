'use strict';
// =============================================================================
// Handle rules (14 Dec 2026, owner decision): 3 to 30 characters, letters,
// digits and underscore only (no dots), unique without regard to letter case.
// Pure functions: no database. The same rule the email register route has
// always enforced, now in one place the availability route shares.
// =============================================================================

const { refusalFor, PERSON } = require('../names/namePolicy');

const HANDLE_MIN = 3;
const HANDLE_MAX = 30;
const HANDLE_RE = /^[a-zA-Z0-9_]+$/;

// Names nobody may take: the platform, its roles and the routes people might
// mistake for an official account. Compared lower-case, and with underscores
// removed, so "Az_aman" and "AZAMAN" are both refused.
const RESERVED = Object.freeze([
    'azaman', 'azm', 'admin', 'administrator', 'root', 'system', 'support', 'help',
    'staff', 'team', 'official', 'moderator', 'mod', 'security', 'billing', 'payments',
    'payment', 'wallet', 'api', 'www', 'null', 'undefined', 'me', 'you', 'everyone',
    'here', 'channel', 'settings', 'login', 'logout', 'signup', 'register', 'auth',
    'eat', 'shop', 'stay', 'ride', 'fuel', 'business', 'merchant', 'vendor', 'store',
    'verify', 'verified', 'kyc', 'referral', 'referrals', 'rewards', 'moolre', 'usdc',
]);
const RESERVED_SET = new Set(RESERVED);

const normalizeHandle = (raw) => (typeof raw === 'string' ? raw.trim() : '');
const handleKey = (raw) => normalizeHandle(raw).toLowerCase();

/**
 * @returns {{ok: true, handle: string, key: string} | {ok: false, reason: string, handle: string}}
 * reason: HANDLE_REQUIRED | TOO_SHORT | TOO_LONG | BAD_CHARACTERS | RESERVED
 */
function validateHandle(raw) {
    const handle = normalizeHandle(raw);
    if (!handle) return { ok: false, reason: 'HANDLE_REQUIRED', handle };
    if (handle.length < HANDLE_MIN) return { ok: false, reason: 'TOO_SHORT', handle };
    if (handle.length > HANDLE_MAX) return { ok: false, reason: 'TOO_LONG', handle };
    if (!HANDLE_RE.test(handle)) return { ok: false, reason: 'BAD_CHARACTERS', handle };
    const key = handle.toLowerCase();
    if (RESERVED_SET.has(key) || RESERVED_SET.has(key.replace(/_/g, ''))) {
        return { ok: false, reason: 'RESERVED', handle };
    }
    return { ok: true, handle, key };
}

/**
 * Why a new account may not take this handle: a reserved name, or one that
 * reads as Azaman staff. null when it may, and for a handle that is badly
 * formed, which validateHandle reports. Kept apart from validateHandle, which
 * also reads the handles of accounts that already exist (invite codes).
 * @returns {{code: string, message: string} | null}
 */
function refuseNewHandle(raw) {
    const v = validateHandle(raw);
    if (!v.ok && v.reason === 'RESERVED') return { code: 'NAME_RESERVED', message: 'That username is not available. Choose a different one.' };
    return refusalFor(v.handle, PERSON);
}

// Candidate names to offer when a handle is taken, most natural first. The
// caller keeps only the ones that are free.
function suggestionCandidates(handle, rand = Math.random) {
    const base = handle.replace(/_+$/g, '').slice(0, HANDLE_MAX - 4);
    const out = [];
    const push = (c) => { if (validateHandle(c).ok && !refuseNewHandle(c) && c.toLowerCase() !== handle.toLowerCase() && !out.includes(c)) out.push(c); };
    push(`${base}_gh`);
    push(`${base}_az`);
    for (let i = 0; i < 6; i += 1) push(`${base}${10 + Math.floor(rand() * 90)}`);
    return out;
}

module.exports = { HANDLE_MIN, HANDLE_MAX, RESERVED, normalizeHandle, handleKey, validateHandle, refuseNewHandle, suggestionCandidates };
