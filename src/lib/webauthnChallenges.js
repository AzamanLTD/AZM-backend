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
// a timer. Every challenge lives exactly as long, so the map, kept in the
// order challenges were made, is also in the order they expire: each new
// challenge first drops the expired ones from the front, and stops at the
// first that is still good. That costs only the entries it removes, however
// many are waiting. Sign-in options are asked for without signing in, so the
// map is also capped: past the cap the oldest challenge is dropped.
// =============================================================================

const TTL_MS = 5 * 60 * 1000;
const MOST = 50_000;

const challenges = new Map();
let looked = 0; // entries the clean-up has looked at, for the tests

function dropExpired(now) {
    for (const [key, entry] of challenges) {
        looked += 1;
        if (entry.expiresAt > now) break;
        challenges.delete(key);
    }
}

/** Keep `challenge` under `key` for five minutes. */
function remember(key, challenge, now = Date.now()) {
    dropExpired(now);
    // A key kept again moves to the back, so the order stays the expiry order.
    challenges.delete(key);
    if (challenges.size >= MOST) challenges.delete(challenges.keys().next().value);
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

module.exports = {
    remember, recall, forget, TTL_MS, MOST,
    _size: () => challenges.size,
    _looked: () => looked,
    _clear: () => { challenges.clear(); looked = 0; },
};
