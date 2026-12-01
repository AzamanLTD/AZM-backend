// src/lib/webauthnChallenges.js
// =============================================================================
// Pending passkey challenges, each valid for five minutes.
//
// They used to live in Express app settings: req.app.set(key) to keep one,
// req.app.delete(key) to forget it, and a 5-minute setTimeout per challenge.
// On Express 5, app.delete(path) with no handler throws. So every passkey
// registration and sign-in failed at its clean-up step, and every timer threw
// inside setTimeout, where nothing catches it: the uncaught-exception
// handler then stopped the process. A visitor asking for sign-in options
// could take the server down five minutes later.
//
// Here a challenge is a plain map entry with its own expiry. Nothing runs on
// a timer: an expired entry is dropped when it is read, and expired entries
// are swept when new ones are added.
// =============================================================================

const TTL_MS = 5 * 60 * 1000;
const SWEEP_AT = 1000;

const challenges = new Map();

function sweep(now) {
    for (const [key, entry] of challenges) {
        if (entry.expiresAt <= now) challenges.delete(key);
    }
}

/** Keep `challenge` under `key` for five minutes. */
function remember(key, challenge, now = Date.now()) {
    if (challenges.size >= SWEEP_AT) sweep(now);
    challenges.set(key, { challenge, expiresAt: now + TTL_MS });
}

/** The challenge kept under `key`, or undefined if there is none or it has expired. */
function recall(key, now = Date.now()) {
    const entry = challenges.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
        challenges.delete(key);
        return undefined;
    }
    return entry.challenge;
}

/** Forget the challenge under `key`, if any. Never throws. */
function forget(key) {
    challenges.delete(key);
}

module.exports = { remember, recall, forget, TTL_MS, _size: () => challenges.size };
