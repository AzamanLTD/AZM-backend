// services/appUnlockService.js
// =============================================================================
// MEMBER APP UNLOCK — server-managed unlock factors.
//
// A member sees the normal interface on app open without an auth prompt. To
// reveal protected balance/transaction content they tap the Home Plus lock and
// authenticate with a SERVER-MANAGED method: Azaman PIN, authenticator/TOTP, or
// SMS OTP. Device Face ID / fingerprint / passcode are performed locally by
// `local_auth` and are never represented here — a local biometric success is not
// a backend challenge and is not a transaction authorization.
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
const logger = require('../src/config/logger');

const PURPOSES = Object.freeze({
    PHONE_VERIFICATION: 'PHONE_VERIFICATION',
    APP_UNLOCK: 'APP_UNLOCK',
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
     * @param {object} deps.smsService   the SMS/OTP service (purpose-aware)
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
     * Read-only. Never returns a hash, secret, code or raw phone number, and
     * never claims SMS is usable because SMS_PROVIDER merely has a value.
     */
    async capabilities(user) {
        const pinConfigured = typeof user.pinHash === 'string' && user.pinHash.length > 0;
        const authenticatorConfigured = user.isTwoFactorEnabled === true
            && typeof user.twoFactorSecret === 'string'
            && user.twoFactorSecret.length > 0;
        const phoneVerified = user.phoneVerified === true;

        let smsUnlockAvailable = false;
        let smsReason = 'PHONE_UNVERIFIED';
        if (phoneVerified && this.smsService && typeof this.smsService.unlockDeliverability === 'function') {
            const d = this.smsService.unlockDeliverability();
            smsUnlockAvailable = d.available === true;
            smsReason = d.reason;
        } else if (phoneVerified) {
            smsReason = 'SMS_SERVICE_UNAVAILABLE';
        }

        return {
            pinConfigured,
            authenticatorConfigured,
            phoneVerified,
            smsUnlockAvailable,
            // Diagnostics for the client, never a secret: why SMS is unavailable.
            smsUnavailableReason: smsUnlockAvailable ? null : smsReason,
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

    // -------------------------------------------------------------------- SMS
    /**
     * Issue an APP_UNLOCK challenge to the ALREADY VERIFIED phone on the
     * authenticated account. No destination is accepted from the request.
     */
    async sendSmsChallenge(user) {
        // A store that cannot be reached must refuse the challenge, not throw a
        // driver error and leave the caller guessing. No code is ever issued
        // without a durable home for it.
        try {
            return await this._sendSmsChallengeInner(user);
        } catch (err) {
            const typed = ['OTP_STORE_UNAVAILABLE', 'SMS_PROVIDER_MISCONFIGURED', 'SMS_PROVIDER_UNSUPPORTED',
                'OTP_RESEND_TOO_SOON', 'OTP_SEND_FAILED'];
            if (err && typed.includes(err.code)) {
                if (err.code === 'OTP_RESEND_TOO_SOON') {
                    return { ok: false, code: 'CHALLENGE_THROTTLED', status: 429, retryAfterMs: err.retryAfterMs };
                }
                if (err.code === 'OTP_SEND_FAILED') {
                    // Provider refused: no challenge survives, and the caller
                    // learns the send failed rather than a store problem.
                    return { ok: false, code: 'CHALLENGE_SEND_FAILED', status: 502 };
                }
                return { ok: false, code: err.code, status: 503 };
            }
            const name = String((err && err.name) || '');
            const msg = String((err && err.message) || '');
            const storeish = /MaxRetries|Connection|ECONNREFUSED|ETIMEDOUT|Cluster|ReplyError/i.test(name + ' ' + msg);
            if (!storeish) {
                // A provider or logic failure: surface it. The inner call has
                // already deleted the challenge, so nothing verifiable survives.
                logger.error({ userId: user && user.id, reason: name }, '[appUnlock] challenge send failed');
                throw err;
            }
            logger.error({ userId: user && user.id, reason: name }, '[appUnlock] challenge store unavailable');
            return { ok: false, code: 'OTP_STORE_UNAVAILABLE', status: 503 };
        }
    }

    async _sendSmsChallengeInner(user) {
        if (user.phoneVerified !== true || !user.phoneNumber) {
            return { ok: false, code: 'PHONE_UNVERIFIED', status: 409 };
        }
        if (!this.smsService) {
            return { ok: false, code: 'SMS_SERVICE_UNAVAILABLE', status: 503 };
        }

        const issued = await this.smsService.issueUnlockChallenge({
            userId: user.id,
            phoneNumber: user.phoneNumber,
            purpose: PURPOSES.APP_UNLOCK,
        });

        return {
            ok: true,
            code: 'CHALLENGE_SENT',
            status: 200,
            data: {
                challengeId: issued.challengeId,
                maskedPhone: issued.maskedPhone,
                expiresAt: issued.expiresAt,
                mocked: issued.mocked === true,
            },
        };
    }

    async verifySmsChallenge(user, { challengeId, code }) {
        if (typeof challengeId !== 'string' || challengeId.length === 0) {
            return { ok: false, code: 'CHALLENGE_REQUIRED', status: 400 };
        }
        if (typeof code !== 'string' || code.length === 0) {
            return { ok: false, code: 'CODE_REQUIRED', status: 400 };
        }
        if (user.phoneVerified !== true || !user.phoneNumber) {
            return { ok: false, code: 'PHONE_UNVERIFIED', status: 409 };
        }

        const verdict = await this.smsService.consumeUnlockChallenge({
            userId: user.id,
            phoneNumber: user.phoneNumber,
            purpose: PURPOSES.APP_UNLOCK,
            challengeId,
            code,
        });

        const map = {
            OK: { ok: true, code: 'UNLOCK_OK', status: 200 },
            NOTFOUND: { ok: false, code: 'CHALLENGE_INVALID', status: 404 },
            EXPIRED: { ok: false, code: 'CHALLENGE_EXPIRED', status: 410 },
            LOCKED: { ok: false, code: 'CHALLENGE_LOCKED', status: 429 },
            WRONG: { ok: false, code: 'CODE_INVALID', status: 401, attemptsLeft: verdict.attemptsLeft },
        };
        return map[verdict.outcome] || { ok: false, code: 'CHALLENGE_INVALID', status: 404 };
    }
}

// Test seam: the in-process counters are process-global by design (dev/test
// only). Tests clear them between cases; production uses Redis or PostgreSQL.
AppUnlockService._resetMemoryState = () => { _memoryCounters.clear(); };

module.exports = {
    AppUnlockService, PURPOSES, PIN_MAX_ATTEMPTS, STATE_UNAVAILABLE_CODE,
};
