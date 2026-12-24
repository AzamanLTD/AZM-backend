// services/appUnlockService.js
// =============================================================================
// MEMBER APP UNLOCK — server-managed unlock factors.
//
// A member sees the normal interface on app open without an auth prompt. To
// reveal protected balance/transaction content they tap the Home Plus lock and
// authenticate with a SERVER-MANAGED method: Azaman PIN or authenticator/TOTP.
// Device Face ID / fingerprint / passcode are performed locally by
// `local_auth` and are never represented here — a local biometric success is not
// a backend challenge and is not a transaction authorization.
//
// There is no texted code (owner, 24 Dec 2026): each one costs money and can be
// asked for by anyone holding the phone. A text only proves a phone number.
//
// WHY THIS IS SEPARATE FROM THE EXISTING ENDPOINTS
//   /security/pin/verify       answers "is this pin correct" (200 + verified bool)
//                              with no attempt budget of its own.
//   /security/2fa/verify       ENROLLS the authenticator (sets isTwoFactorEnabled).
//   /security/phone/verify-otp CONFIRMS a phone and mutates phoneNumber /
//                              phoneVerified / the identity hash.
// Reusing any of those as the unlock challenge would conflate enrollment with
// unlock, or let an unlock mutate identity state. This service is purpose-built
// and must never write phone identity or TOTP enrollment state.
//
// UNLOCK GRANTS NOTHING BUT A VERDICT. No session, no token, no refresh — a
// correct PIN unlocks the local screen, not a new login.
// =============================================================================

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const {
    verifyAndClaimTotp,
    TOTP_CODES,
} = require('../src/services/totpStepClaimService');
const { AttemptLimitStore } = require('./attemptLimitStore');
const { whyEasy } = require('./signIn/easyPin');
const logger = require('../src/config/logger');

/**
 * What installed apps that still ask for a texted code are told. They already
 * have their own words for this code: "Text message unlock is not available
 * right now."
 */
const SMS_UNLOCK_GONE = Object.freeze({
    ok: false,
    code: 'SMS_SERVICE_UNAVAILABLE',
    status: 410,
    message: 'Azaman no longer texts codes to unlock the app. Use your PIN.',
});

/** Unlock attempt budgets. Deliberately stricter than a login. */
const PIN_MAX_ATTEMPTS = Number(process.env.APP_UNLOCK_PIN_MAX_ATTEMPTS || 5);
const TOTP_MAX_ATTEMPTS = Number(process.env.APP_UNLOCK_TOTP_MAX_ATTEMPTS || 5);
const TOTP_WINDOW_MS = Number(process.env.APP_UNLOCK_TOTP_WINDOW_MS || 15 * 60 * 1000);
const PIN_WINDOW_MS = Number(process.env.APP_UNLOCK_PIN_WINDOW_MS || 15 * 60 * 1000);
const TOTP_WINDOW_SECONDS = Number(process.env.APP_UNLOCK_TOTP_REPLAY_TTL || 90);

const PIN_ATTEMPT_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return n
`;

const PIN_RESET_LUA = `return redis.call('DEL', KEYS[1])`;

/**
 * WP-D: the security-state authority is unavailable.
 *
 * This is NOT a credential failure. It means the shared store that owns attempt
 * budgets and replay claims cannot be reached, so the service cannot know how
 * many attempts this account has already spent. Guessing (a fresh window, a
 * per-process counter, or "the store is down so let it through") is exactly the
 * failure this code exists to prevent, so the answer is a typed refusal.
 */
const STATE_UNAVAILABLE_CODE = 'APP_UNLOCK_STATE_UNAVAILABLE';

class AppUnlockStateUnavailableError extends Error {
    constructor(message) {
        super(message || 'Security state unavailable');
        this.name = 'AppUnlockStateUnavailableError';
        this.code = STATE_UNAVAILABLE_CODE;
    }
}

/** Attempt counter for development and tests, where no shared store exists. */
const _memoryCounters = new Map();

class AppUnlockService {
    /**
     * @param {object} deps
     * @param {object} deps.prisma       request-scoped Prisma client
     * @param {object} deps.smsService   holds the shared store the attempts are counted in
     */
    constructor({ prisma, smsService }) {
        this.prisma = prisma;
        this.smsService = smsService;
        this._redis = smsService && smsService._redisClient ? smsService._redisClient : null;
        // Without REDIS_URL the texted codes live in PostgreSQL, and so do the
        // budgets. A REDIS_URL that does not work leaves both empty: refuse.
        this._database = !this._redis && smsService && smsService._codeStore
            ? new AttemptLimitStore(smsService._codeStore.prisma) : null;
        // Same rule the SMS OTP store applies: process memory is a development
        // convenience, never a production attempt authority.
        this.isProduction = process.env.NODE_ENV === 'production'
            || Boolean(smsService && smsService.isProduction);
    }

    /**
     * The attempt budget MUST come from one shared, atomic store.
     *
     * - Redis present  -> the atomic INCR+PEXPIRE script is the authority.
     * - No REDIS_URL   -> one row per budget in PostgreSQL is the authority.
     * - Not in prod    -> the synchronous Map is acceptable (single process).
     * - In prod        -> refuse: two instances would otherwise hand the same
     *                     account two independent budgets, and a restart would
     *                     clear a lockout.
     */
    _assertAuthoritativeStore() {
        if (this._redis || this._database) return;
        if (this.isProduction) {
            throw new AppUnlockStateUnavailableError(
                'Authoritative security state unavailable: no shared attempt store is configured.'
            );
        }
    }

    /** Run one store command, converting a driver failure into a typed refusal. */
    async _storeCall(fn) {
        try {
            return await fn();
        } catch (err) {
            logger.error({ err: err && err.message }, '[appUnlock] security state command failed');
            throw new AppUnlockStateUnavailableError();
        }
    }

    // ---------------------------------------------------------------- budgets
    /** Count one attempt and say how many this window has seen. */
    async _bump(key, windowMs) {
        this._assertAuthoritativeStore();
        if (this._redis) {
            return Number(await this._storeCall(() => this._redis.eval(PIN_ATTEMPT_LUA, 1, key, String(windowMs))));
        }
        if (this._database) return this._storeCall(() => this._database.count(key, windowMs));
        const now = Date.now();
        const held = _memoryCounters.get(key);
        const rec = held && now < held.resetAt ? held : { n: 0, resetAt: now + windowMs };
        rec.n += 1;
        _memoryCounters.set(key, rec);
        return rec.n;
    }

    /** A right answer gives the whole budget back. */
    async _clear(key) {
        this._assertAuthoritativeStore();
        if (this._redis) await this._storeCall(() => this._redis.eval(PIN_RESET_LUA, 1, key));
        else if (this._database) await this._storeCall(() => this._database.clear(key));
        else _memoryCounters.delete(key);
    }

    async _attemptsLeft(userId) {
        const key = `appunlock:pin:attempts:${userId}`;
        this._assertAuthoritativeStore();
        let used;
        if (this._redis) used = await this._storeCall(() => this._redis.get(key));
        else if (this._database) used = await this._storeCall(() => this._database.used(key));
        else {
            const rec = _memoryCounters.get(key);
            used = rec && Date.now() < rec.resetAt ? rec.n : 0;
        }
        return Math.max(0, PIN_MAX_ATTEMPTS - Number(used || 0));
    }

    // ----------------------------------------------------------- capabilities
    /**
     * Read-only. Never returns a hash, secret, code or raw phone number. The
     * two sms fields stay for installed apps, which read them: always "no".
     */
    async capabilities(user) {
        const pinConfigured = typeof user.pinHash === 'string' && user.pinHash.length > 0;
        const authenticatorConfigured = user.isTwoFactorEnabled === true
            && typeof user.twoFactorSecret === 'string'
            && user.twoFactorSecret.length > 0;
        const phoneVerified = user.phoneVerified === true;

        return {
            pinConfigured,
            authenticatorConfigured,
            phoneVerified,
            smsUnlockAvailable: false,
            smsUnavailableReason: SMS_UNLOCK_GONE.code,
        };
    }

    // -------------------------------------------------------------------- PIN
    async verifyPin(user, pin) {
        try {
            return await this._verifyPinInner(user, pin);
        } catch (err) {
            if (err && err.code === STATE_UNAVAILABLE_CODE) {
                logger.error({ userId: user && user.id }, '[appUnlock] PIN refused: security state unavailable');
                return { ok: false, code: STATE_UNAVAILABLE_CODE, status: 503 };
            }
            throw err;
        }
    }

    async _verifyPinInner(user, pin) {
        if (typeof pin !== 'string' || pin.length === 0) {
            return { ok: false, code: 'PIN_REQUIRED', status: 400 };
        }
        if (!user.pinHash) {
            // Same shape as a wrong PIN to a caller that only reads `code`;
            // the typed code tells the client the truth without revealing
            // anything about another account.
            return { ok: false, code: 'PIN_NOT_CONFIGURED', status: 409 };
        }

        // Reserve the attempt BEFORE the comparison. A read-then-compare check
        // lets concurrent callers all pass the budget and only charge the
        // failure afterwards, so parallel guesses each get bcrypt work for free.
        // The reservation IS the charge; it is never applied twice.
        const used = await this._bump(`appunlock:pin:attempts:${user.id}`, PIN_WINDOW_MS);
        if (used > PIN_MAX_ATTEMPTS) {
            logger.warn({ userId: user.id, attemptsLeft: 0 }, '[appUnlock] PIN budget exhausted');
            return { ok: false, code: 'PIN_LOCKED', status: 429, attemptsLeft: 0 };
        }

        const match = await bcrypt.compare(pin, user.pinHash);
        if (!match) {
            const remaining = Math.max(0, PIN_MAX_ATTEMPTS - used);
            logger.warn({ userId: user.id, attemptsLeft: remaining }, '[appUnlock] PIN refused');
            return {
                ok: false,
                wrong: true, // compared, unlike a refusal by the lockout
                code: remaining > 0 ? 'PIN_INVALID' : 'PIN_LOCKED',
                status: remaining > 0 ? 401 : 429,
                attemptsLeft: remaining,
            };
        }

        await this._clear(`appunlock:pin:attempts:${user.id}`);
        return { ok: true, code: 'PIN_OK', status: 200 };
    }

    /** Setting a PIN when one already exists requires proof of the current PIN. */
    async setPin(user, { newPin, currentPin }) {
        if (typeof newPin !== 'string' || !/^\d{4}$/.test(newPin)) {
            return { ok: false, code: 'PIN_FORMAT_INVALID', status: 400 };
        }
        if (user.pinHash) {
            // A caller that omits the proof gets a distinct code: "you did not
            // supply the current PIN" is a different situation from "the new
            // PIN is missing", and the client needs to prompt for the right one.
            if (typeof currentPin !== 'string' || currentPin.length === 0) {
                return { ok: false, code: 'PIN_CURRENT_REQUIRED', status: 400 };
            }
        }
        // New PINs only: one that was allowed before keeps working.
        const easy = whyEasy(newPin);
        if (easy) return { ok: false, code: 'PIN_TOO_EASY', status: 400, message: easy };
        if (user.pinHash) {
            const proof = await this.verifyPin(user, currentPin);
            if (!proof.ok) return proof;
        }
        const pinHash = await bcrypt.hash(newPin, 10);
        // Atomic compare-and-swap against the hash we validated. A rotation
        // that raced another one now matches nothing and is refused instead of
        // silently clobbering the winner.
        const swapped = await this.prisma.user.updateMany({
            where: { id: user.id, pinHash: user.pinHash ?? null },
            data: { pinHash },
        });
        if (!swapped || swapped.count !== 1) {
            return { ok: false, code: 'PIN_ROTATION_CONFLICT', status: 409 };
        }
        return { ok: true, code: 'PIN_SET', status: 200 };
    }

    /**
     * A new PIN for someone who proved who they are without the old one
     * (services/signIn/pinReset.js). It ends a lockout of the old PIN.
     */
    async forgetWrongPins(userId) {
        await this._clear(`appunlock:pin:attempts:${userId}`);
    }

    /** One try at an authenticator code, from the same budget as unlocking with it. */
    async takeTotpTry(userId) {
        return (await this._bump(`appunlock:totp:attempts:${userId}`, TOTP_WINDOW_MS)) <= TOTP_MAX_ATTEMPTS;
    }

    /**
     * One try at the PIN from a phone nobody knows, in a budget of its own:
     * strangers must not be able to lock the person out of their own phone.
     */
    async takeStrangerTry(userId) {
        return (await this._bump(`newphone:pin:attempts:${userId}`, PIN_WINDOW_MS)) <= PIN_MAX_ATTEMPTS;
    }

    async forgetStrangerTries(userId) {
        await this._clear(`newphone:pin:attempts:${userId}`);
    }

    /** Removal requires fresh proof of an already-enrolled factor. */
    async removePin(user, { currentPin, totpCode }) {
        if (!user.pinHash) {
            return { ok: false, code: 'PIN_NOT_CONFIGURED', status: 409 };
        }

        let proof;
        if (typeof currentPin === 'string' && currentPin.length > 0) {
            proof = await this.verifyPin(user, currentPin);
        } else if (typeof totpCode === 'string' && totpCode.length > 0) {
            proof = await this.verifyTotp(user, totpCode);
        } else {
            return { ok: false, code: 'PROOF_REQUIRED', status: 400 };
        }
        if (!proof.ok) return proof;

        // Only this user's hash, and only after the proof passed. The write must
        // commit before we report success: the client is told "removed" only
        // when the database says it is gone.
        await this.prisma.user.update({ where: { id: user.id }, data: { pinHash: null } });
        return { ok: true, code: 'PIN_REMOVED', status: 200 };
    }

    // ------------------------------------------------------------------- TOTP
    /**
     * Unlock with the authenticator. Requires enrollment, never touches
     * enrollment state, and refuses a code that has already been used for an
     * unlock inside its validity window (replay guard).
     */
    async verifyTotp(user, token) {
        try {
            return await this._verifyTotpInner(user, token);
        } catch (err) {
            if (err && err.code === STATE_UNAVAILABLE_CODE) {
                logger.error({ userId: user && user.id }, '[appUnlock] TOTP refused: security state unavailable');
                return { ok: false, code: STATE_UNAVAILABLE_CODE, status: 503 };
            }
            throw err;
        }
    }

    async _verifyTotpInner(user, token) {
        if (typeof token !== 'string' || token.trim().length === 0) {
            return { ok: false, code: 'TOTP_REQUIRED', status: 400 };
        }
        if (user.isTwoFactorEnabled !== true || !user.twoFactorSecret) {
            return { ok: false, code: 'TOTP_NOT_CONFIGURED', status: 409 };
        }

        // Reserved up front for the same reason as verifyPin.
        const used = await this._bump(`appunlock:totp:attempts:${user.id}`, TOTP_WINDOW_MS);
        if (used > TOTP_MAX_ATTEMPTS) {
            logger.warn({ userId: user.id, attemptsLeft: 0 }, '[appUnlock] TOTP budget exhausted');
            return { ok: false, code: 'TOTP_LOCKED', status: 429, attemptsLeft: 0 };
        }

        // §WP-F — verification and the single-use claim are ONE call into the
        // shared authority. App-unlock no longer has a private implementation:
        // a code accepted here is spent for require2FA, the 2FA enable/disable
        // routes, saved-MoMo, the payout address and the admin actions too.
        let verdict;
        try {
            verdict = await verifyAndClaimTotp({
                prisma: this.prisma,
                userId: user.id,
                secret: user.twoFactorSecret,
                token: token.trim(),
            });
        } catch (err) {
            if (err && err.code === TOTP_CODES.UNAVAILABLE) {
                return { ok: false, code: STATE_UNAVAILABLE_CODE, status: 503 };
            }
            throw err;
        }

        if (!verdict.ok) {
            if (verdict.code === TOTP_CODES.REPLAYED) {
                logger.warn({ userId: user.id }, '[appUnlock] TOTP replay refused');
                return { ok: false, code: 'TOTP_REPLAYED', status: 409 };
            }
            const remaining = Math.max(0, TOTP_MAX_ATTEMPTS - used);
            logger.warn({ userId: user.id, attemptsLeft: remaining }, '[appUnlock] TOTP refused');
            return {
                ok: false,
                code: remaining > 0 ? 'TOTP_INVALID' : 'TOTP_LOCKED',
                status: remaining > 0 ? 401 : 429,
                attemptsLeft: remaining,
            };
        }

        await this._clear(`appunlock:totp:attempts:${user.id}`);
        return { ok: true, code: 'TOTP_OK', status: 200 };
    }
}

// Test seam: the in-process counters are process-global by design (dev/test
// only). Tests clear them between cases; production uses Redis or PostgreSQL.
AppUnlockService._resetMemoryState = () => { _memoryCounters.clear(); };

module.exports = {
    AppUnlockService, PIN_MAX_ATTEMPTS, STATE_UNAVAILABLE_CODE, SMS_UNLOCK_GONE,
};
