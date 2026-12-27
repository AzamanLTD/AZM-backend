// middleware/rateLimitMiddleware.js
// =============================================================================
// AZAMAN V3 — RATE LIMITING (Production Security, multi-instance safe)
//
// Tiered rate limits to prevent:
//   - Brute-force login attacks
//   - Trade spam / financial abuse
//   - DDoS / resource exhaustion
//   - Webhook flooding
//
// WS1 (2026-06-18): replaced the in-memory Map limiter with `express-rate-limit`
// backed by `rate-limit-redis`. The previous limiter kept its counters in a
// per-process Map, so the moment Render auto-scaled to 2+ instances each one had
// its own counter — N instances meant N× the real limit (effectively no limit).
//
// Reuses the same REDIS_URL already used by the Socket.IO adapter (server.js).
// When REDIS_URL is set, all instances share one counter store. When it is NOT
// set (local dev / single-box), it falls back to express-rate-limit's built-in
// memory store with a loud warning — same behaviour class as before, single
// instance only.
//
// HOTFIX (2026-07-25): Added fail-open wrappers around every limiter. When
// the Redis store errors (e.g., Upstash monthly quota exhausted, network
// partition), the limiter logs a warning and lets the request through instead
// of crashing with a 500. This is the standard "fail open" posture for rate
// limiting — it's better to temporarily lose rate-limit protection than to
// take the entire API offline. Rate limiting resumes automatically once Redis
// connectivity is restored.
//
// Thresholds are intentionally kept at the project's existing (stricter) values,
// not loosened. The per-user keying on the financial tier is preserved too.
// =============================================================================

const logger = require('../src/config/logger');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const Redis = require('ioredis');

// ── Shared Redis-backed store factory ────────────────────────────────────────
// One ioredis client, lazily connected, shared by every limiter. If REDIS_URL
// is unset we return undefined so each limiter falls back to the memory store.
let _redisClient = null;
// When the store failed, its requests are not sent to it for a while; after
// STORE_REST_MS one request tries it again. It used to stay marked as failing
// until the connection was made anew, and a store that only refused commands (a
// used-up monthly quota) never reconnects, so the limits stayed off until the
// server was restarted.
const STORE_REST_MS = 30_000;
let _redisFailedAt = 0;
const _storeFailed = () => { _redisFailedAt = Date.now(); };
const _storeResting = () => _redisFailedAt > 0 && Date.now() - _redisFailedAt < STORE_REST_MS;
const _getStore = () => {
    if (!process.env.REDIS_URL) return undefined;
    if (!_redisClient) {
        // Upstash uses rediss:// (TLS). ioredis handles the protocol automatically
        // but needs tls:{} option set explicitly when the URL is rediss://.
        const isTLS = process.env.REDIS_URL.startsWith('rediss://');
        _redisClient = new Redis(process.env.REDIS_URL, {
            maxRetriesPerRequest: 3,
            enableReadyCheck: false,
            lazyConnect: true,
            ...(isTLS ? { tls: {} } : {}),
        });
        _redisClient.on('error', (e) => {
            _storeFailed();
            logger.error({ err: e }, '[RateLimit] Redis error');
        });
        _redisClient.on('ready', () => {
            _redisFailedAt = 0;
        });
        logger.info('[RateLimit] Using Redis store — multi-instance safe' + (isTLS ? ' (TLS/Upstash)' : ''));
    }
    // A fresh RedisStore per limiter (each gets its own key prefix) but they all
    // share the single underlying connection.
    return (prefix) => new RedisStore({
        sendCommand: (...args) => _redisClient.call(...args),
        prefix,
    });
};

const _storeFactory = _getStore();
if (!_storeFactory) {
    logger.warn('[RateLimit] REDIS_URL not set — using in-memory store. OK for dev, NOT for multi-instance production.');
}

// ── Fail-open wrapper (reading, sessions, callbacks) ──────────────────────────────────
// Wraps an express-rate-limit middleware so that if the underlying store
// throws (Redis down, Upstash quota exhausted, etc.), we log and let the
// request through instead of returning a 500. Rate limiting is a protection
// layer, not a critical path — failing open keeps the API alive.
const _failOpen = (limiter) => (req, res, next) => {
    // Fast path: if we already know Redis is erroring, skip the limiter entirely.
    if (_storeFactory && _storeResting()) {
        logger.warn('[RateLimit] Redis unavailable — failing open (rate limiting temporarily disabled)');
        return next();
    }
    limiter(req, res, (err) => {
        if (err) {
            _storeFailed();
            logger.warn({ err: err.message }, '[RateLimit] Store error — failing open');
            return next();
        }
        next();
    });
};

// ── Fail-SAFE wrapper (money, sign-in, and everything that can be guessed) ──
// r15 follow-up: the financial tier previously shared the fail-open posture,
// which DISABLED financial rate limiting entirely for as long as Redis was
// unavailable (quota exhaustion lasted days in practice) — trade/withdraw/
// escrow endpoints became unlimited for attackers. Protection of financial
// endpoints must not be given up merely to keep availability: when the shared
// store is unavailable, the limiter degrades to an IN-PROCESS memory limiter
// with the same thresholds. That restores the per-instance bound (N instances
// → N× the cap — the documented no-Redis posture) instead of an unbounded
// window with NO protection at all.
//
// Each tier gets its own memory limiter, built from its own options. A shared
// one would key one tier's requests with another's key generator and count
// two tiers' requests against one counter. It is built here, when the module
// loads: express-rate-limit expects its limiters to be created up front, not
// during a request (it logs ERR_ERL_CREATED_IN_REQUEST_HANDLER otherwise).
const _failSafe = (label, limiter, opts) => {
    // Same thresholds; explicitly memory store, no Redis store.
    const { store, ...memoryOpts } = opts;
    const memory = rateLimit(memoryOpts);
    return (req, res, next) => {
        const fallback = () => {
            logger.warn(`[RateLimit] ${label} tier degrading to in-process memory limiter (Redis unavailable)`);
            memory(req, res, (err) => {
                // The memory store cannot fail; any error here is a bug — fail
                // open rather than 500 a request over our own protection bug.
                if (err) {
                    logger.error({ err: err.message }, `[RateLimit] ${label} memory limiter error — failing open`);
                    return next();
                }
                next();
            });
        };
        // Fast path: Redis already known erroring → memory limiter directly.
        // (No _storeFactory guard: it is only marked as failing through a
        // real store error or the test hook, and when no Redis is configured
        // at all the limiter is already memory-based — the fallback is
        // equivalent.)
        if (_storeResting()) return fallback();
        limiter(req, res, (err) => {
            if (err) {
                _storeFailed();
                logger.warn({ err: err.message }, `[RateLimit] Store error — ${label} tier degrading to memory limiter`);
                return fallback();
            }
            next();
        });
    };
};

// ── One count per request ────────────────────────────────────────────────────
// The route registry mounts several routers on one prefix (/api/admin,
// /api/storefront, /api/business-os), each behind a limiter. A request that
// fell through one router to the next passed the same limiter again and was
// counted again: a request served by the last Business OS router used three
// of the address's 60 general requests a minute (and, while the money limiter
// sat on the whole prefix, two of the person's 10). Each limiter now counts a
// request at most once, however many mounts it passes through.
const COUNTED = Symbol('rateLimitCounted');
const _countOnce = (name, limiter) => (req, res, next) => {
    if (!req[COUNTED]) req[COUNTED] = new Set();
    if (req[COUNTED].has(name)) return next();
    req[COUNTED].add(name);
    return limiter(req, res, next);
};

// Build the standard options for a limiter, attaching a Redis store (with a
// unique prefix) only when one is available.
const _opts = ({ windowMs, max, message, keyGenerator, prefix }) => ({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message },
    ...(keyGenerator ? { keyGenerator } : {}),
    ...(_storeFactory ? { store: _storeFactory(prefix) } : {}),
});

// The underlying express-rate-limit instance of each tier, by tier name, so a
// test can read how many times a key was counted (__hitsForTest).
const _tiers = new Map();
const _tier = (name, limiter) => {
    _tiers.set(name, limiter);
    return limiter;
};

// ── Who a request is counted against ─────────────────────────────────────────
// The signed-in person when the request carries a valid token, else the
// address. keyGenerator runs BEFORE `protect` sets req.user, so the JWT is
// checked here directly (adminBusinessScope, mounted ahead of most prefixes,
// may already have verified it into req.user).
// r15 follow-up (bucket-poisoning fix): the claim is VERIFIED (signature +
// expiry, same JWT_SECRET `protect` enforces). The previous unverified
// `jwt.decode` let ANY client forge an Authorization header naming a
// victim's id and exhaust the victim's 10/min financial bucket — a targeted
// denial-of-service on someone's withdrawals/trades/savings/escrow. A forged
// or expired token now falls back to the attacker's own IP bucket, never the
// claimed victim's.
const jwt = require('jsonwebtoken');
const _personKey = (req, res) => {
    if (req.user?.id) return `user_${req.user.id}`;
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
        try {
            const decoded = jwt.verify(auth.slice(7), process.env.JWT_SECRET);
            if (decoded?.id) return `user_${decoded.id}`;
        } catch (_) { /* unverified/invalid claim — fall through to the IP key */ }
    }
    // r15 follow-up (v8 API fix): express-rate-limit v8's ipKeyGenerator takes
    // the IP STRING (ipKeyGenerator(ip, ipv6Subnet)), not (req, res). The old
    // call passed the request object, which the function returned unchanged —
    // a fresh unique bucket key per request, so this fallback NEVER limited.
    return ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');
};

// ── AUTH: 5 requests per minute per IP (brute-force protection) ───────────────
// Password attempts only (login, the portals' session logins, register, SSO):
// see src/routes/index.js mountAuth. FAIL-SAFE: an unavailable store must not
// leave passwords open to unlimited guessing.
const authOpts = _opts({
    windowMs: 60_000,
    max: 5,
    prefix: 'rl:auth:',
    message: 'Too many login attempts. Please wait 60 seconds before trying again.',
});
const authLimiter = _countOnce('auth', _failSafe('Sign-in', _tier('auth', rateLimit(authOpts)), authOpts));

// ── SESSION: 60 requests per minute per IP (restore, refresh, sign out) ──────
// Restoring a portal session (each page load), refreshing the app's token and
// signing out are not password attempts: the credential is the refresh token
// itself, a random value no one can guess. They shared the 5-a-minute login
// limiter, so the sixth page load in a minute was refused and the admin
// signed out. They have their own bucket, at the general API rate; the login
// limiter is kept for password attempts.
const sessionLimiter = _countOnce('session', _failOpen(_tier('session', rateLimit(_opts({
    windowMs: 60_000,
    max: 60,
    prefix: 'rl:session:',
    message: 'Too many session requests. Please wait a moment and try again.',
})))));

// ── FINANCIAL: 10 requests per minute per USER (the person's own money) ──────
// Wallet, trades, withdrawals, deposits, savings, escrow, and the payments a
// customer makes from their wallet (a dine-in tab, an invoice).
const financialOpts = _opts({
    windowMs: 60_000,
    max: 10,
    prefix: 'rl:fin:',
    keyGenerator: _personKey,
    message: 'Too many financial requests. Please slow down.',
});
const financialLimiter = _countOnce('financial', _failSafe('Financial', _tier('financial', rateLimit(financialOpts)), financialOpts));

// ── BUSINESS MONEY: 10 requests per minute per USER (a business's money) ─────
// The Business OS requests that move a business's money: till sales and cash
// closes, payroll, earned wage access, refunds, payouts, trip refunds (see
// BUSINESS_OS_MONEY_ROUTES in src/routes/index.js). Same limit and keying as
// the financial tier, in a bucket of its own: they shared the financial
// bucket, so a cashier's sales used up the 10 a minute of their own wallet,
// and the waiter's dine-in screen (all of /api/dine-in, reads included, sat
// on that bucket) used up the till's. Fail-safe like the financial tier.
const businessMoneyOpts = _opts({
    windowMs: 60_000,
    max: 10,
    prefix: 'rl:bizfin:',
    keyGenerator: _personKey,
    message: 'Too many payment requests for this business. Please slow down.',
});
const businessMoneyLimiter = _countOnce('businessMoney', _failSafe('Business money', _tier('businessMoney', rateLimit(businessMoneyOpts)), businessMoneyOpts));

// The basket a till shows the customer while it is rung up: one request for
// every item, four a second at the very most. Moves no money.
const tillLiveOpts = _opts({
    windowMs: 60_000,
    max: 240,
    prefix: 'rl:till-live:',
    keyGenerator: _personKey,
    message: 'One moment, then try again.',
});
const tillLiveLimiter = _countOnce('tillLive', _failSafe('Till', _tier('tillLive', rateLimit(tillLiveOpts)), tillLiveOpts));

// ── GENERAL API: 60 requests per minute per PERSON (per IP when signed out) ──
// Counted against the signed-in person, like the money tiers; a request
// without a valid token is counted against its address. It was counted per
// address only, so everyone behind one address shared one 60: a restaurant
// whose dashboard, kitchen screen and dine-in screen share the venue's
// connection sends about 50 requests a minute between them with nobody
// touching anything, and the next page load was refused.
//
// One address is still held to GENERAL_ADDRESS_CEILING requests a minute,
// signed in or not, so that tokens from many accounts cannot multiply what
// one address may send. The ceiling counts in each instance's memory (no
// Redis store, so it adds no Redis command to every request; N instances →
// N× the ceiling). It sets the standard rate-limit headers, so its 429
// carries Retry-After; on a request it lets through, the person's limit runs
// next and its headers replace the ceiling's, so the person's limit is the
// one a client sees until the ceiling refuses.
const GENERAL_ADDRESS_CEILING = 600;
const _addressKey = (req) => ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');
const generalAddressCeiling = _tier('generalAddress', rateLimit({
    windowMs: 60_000,
    max: GENERAL_ADDRESS_CEILING,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: _addressKey,
    message: { success: false, message: 'Too many requests from this network. Please try again shortly.' },
}));
const generalPerPerson = _failOpen(_tier('general', rateLimit(_opts({
    windowMs: 60_000,
    max: 60,
    prefix: 'rl:gen:',
    keyGenerator: _personKey,
    message: 'Rate limit exceeded. Please try again shortly.',
}))));
const generalLimiter = _countOnce('general', (req, res, next) => generalAddressCeiling(req, res, (err) => {
    // The memory store cannot fail; any error here is a bug — fail open.
    if (err) {
        logger.error({ err: err.message }, '[RateLimit] General address ceiling error — failing open');
    }
    return generalPerPerson(req, res, next);
}));

// ── ONBOARDING: handle check, handle hold, referral code tries (14 Dec 2026) ──
// Handle check and hold are called before anyone has an account, so they are
// counted by network address. The check is called as a person types (after a
// pause), so it gets room; the hold is one call per name chosen. Both stop
// someone walking the whole name space to learn which handles exist.
const handleCheckOpts = _opts({
    windowMs: 60_000,
    max: 30,
    prefix: 'rl:handle-check:',
    keyGenerator: _addressKey,
    message: 'One moment, then try again.',
});
const handleCheckLimiter = _countOnce('handleCheck', _failSafe('Name check', _tier('handleCheck', rateLimit(handleCheckOpts)), handleCheckOpts));
const handleHoldOpts = _opts({
    windowMs: 60_000,
    max: 10,
    prefix: 'rl:handle-hold:',
    keyGenerator: _addressKey,
    message: 'One moment, then try again.',
});
const handleHoldLimiter = _countOnce('handleHold', _failSafe('Name hold', _tier('handleHold', rateLimit(handleHoldOpts)), handleHoldOpts));
// ── EARLY ACCESS: asking to be told when a locked feature opens (15 Dec 2026) ──
// Called signed in or not, so it is counted by person when a valid token is
// sent and by network address otherwise. 10 a minute is room for a person
// choosing several features and not for filling the list with made-up contacts.
const earlyAccessOpts = _opts({
    windowMs: 60_000,
    max: 10,
    prefix: 'rl:early-access:',
    keyGenerator: _personKey,
    message: 'One moment, then try again.',
});
const earlyAccessLimiter = _countOnce('earlyAccess', _failSafe('Early access', _tier('earlyAccess', rateLimit(earlyAccessOpts)), earlyAccessOpts));
// ── ACCOUNT DELETION: the one action that cannot be taken back (15 Dec 2026) ──
// Every try counts, the password and code checks included, so the password
// behind it cannot be guessed: 8 tries per person in 15 minutes.
const accountDeletionOpts = _opts({
    windowMs: 15 * 60_000,
    max: 8,
    prefix: 'rl:account-deletion:',
    keyGenerator: _personKey,
    message: 'Too many tries. Please wait a few minutes.',
});
const accountDeletionLimiter = _countOnce('accountDeletion', _failSafe('Account deletion', _tier('accountDeletion', rateLimit(accountDeletionOpts)), accountDeletionOpts));
// ── THE CURRENT PASSWORD: 8 REFUSED tries per person in 15 minutes ────────────
// Someone holding an open phone could otherwise guess it through the pages that
// ask for it (checking it, changing it). They share this one budget. A right
// answer costs nothing, and it still counts when the shared store is down.
const currentPasswordOpts = {
    ..._opts({
        windowMs: 15 * 60_000,
        max: 8,
        prefix: 'rl:current-password:',
        keyGenerator: _personKey,
        message: 'Too many tries. Please wait a few minutes.',
    }),
    skipSuccessfulRequests: true,
};
const currentPasswordLimiter = _countOnce('currentPassword', _failSafe('Current password', _tier('currentPassword', rateLimit(currentPasswordOpts)), currentPasswordOpts));
// ── PASSWORD RESET: 20 requests in 15 minutes per address (24 Dec 2026) ───────
// Asking for a link or code and handing it in, together. A whole reset takes
// three or four, and many phones can share one address. It comes on top of the
// login limiter, and unlike it still counts when the shared store is down:
// each request can send a message that costs money. What one account can be
// sent is limited in services/signIn/passwordReset.js.
const passwordResetOpts = _opts({
    windowMs: 15 * 60_000,
    max: 20,
    prefix: 'rl:password-reset:',
    keyGenerator: _addressKey,
    message: 'Too many tries. Please wait a few minutes.',
});
const passwordResetLimiter = _countOnce('passwordReset', _failSafe('Password reset', _tier('passwordReset', rateLimit(passwordResetOpts)), passwordResetOpts));
// Signing in with a PIN on a known phone: 30 refused tries for each address in
// 15 minutes. The account and the phone have tighter budgets of their own,
// kept in the database (services/signIn/pinSignIn.js).
const pinSignInOpts = {
    ..._opts({
        windowMs: 15 * 60_000,
        max: 30,
        prefix: 'rl:pin-signin:',
        keyGenerator: _addressKey,
        message: 'Too many tries. Please wait a few minutes.',
    }),
    skipSuccessfulRequests: true,
};
const pinSignInLimiter = _countOnce('pinSignIn', _failSafe('PIN sign-in', _tier('pinSignIn', rateLimit(pinSignInOpts)), pinSignInOpts));
// New accounts: 40 for each address in an hour. Asked for only where an account
// is about to be made, so signing in to one that exists is never held back.
// Many phones share one address (a network, an event), hence not fewer.
const newAccountOpts = _opts({
    windowMs: 60 * 60_000,
    max: 40,
    prefix: 'rl:new-account:',
    keyGenerator: _addressKey,
    message: 'Many new accounts were made from this connection. Please try again in an hour, or use another connection.',
});
const newAccountLimiter = _countOnce('newAccount', _failSafe('New account', _tier('newAccount', rateLimit(newAccountOpts)), newAccountOpts));
/** For a controller: true to go on, false once the person was told to wait. */
const mayMakeAccount = (req, res) => new Promise((resolve) => {
    res.once?.('finish', () => resolve(false));
    newAccountLimiter(req, res, () => resolve(true));
});
// A referral code: 5 FAILED tries per person in 10 minutes (a try that is
// accepted is not counted), so a code cannot be guessed.
const referralAttemptOpts = {
    ..._opts({
        windowMs: 10 * 60_000,
        max: 5,
        prefix: 'rl:referral-try:',
        keyGenerator: _personKey,
        message: 'Too many tries. Please wait a few minutes and try again.',
    }),
    skipSuccessfulRequests: true,
};
const referralAttemptLimiter = _countOnce('referralAttempt', _failSafe('Referral code', _tier('referralAttempt', rateLimit(referralAttemptOpts)), referralAttemptOpts));

// ── E2EE BUNDLE CLAIM: 10 claims per 15 min per (claimant, target) pair ──────
// r40.3 (audit P1 — OPK exhaustion): every successful GET /api/e2ee/keys/:userId
// consumes one of the target's one-time prekeys. The relationship gate in
// keyService.fetchBundle blocks strangers entirely; this limiter bounds a
// MALICIOUS PEER — a user who does share a personal conversation with the
// victim cannot hammer the endpoint to drain their OPK pool. Keyed per pair
// so one abusive relationship never limits a claimant's sessions with OTHER
// peers.
// r40.4 (audit P2 — fail-open was unsafe): OPKs are a CONSUMPTIVE
// cryptographic resource — during a Redis outage, fail-open meant a
// conversation peer could drain a victim's OPK pool without any rate bound.
// This limiter is FAIL-SAFE (same posture as the money tiers): a store error
// degrades to an in-process memory limiter with identical thresholds
// (per-instance bound) instead of unlimited claims.
const e2eeBundleOpts = _opts({
    windowMs: 15 * 60_000,
    max: 10,
    prefix: 'rl:e2ee-bundle:',
    keyGenerator: (req) => `pair_${req.user?.id ?? 'anon'}_${req.params?.userId ?? 'x'}`,
    message: 'Too many key bundle requests for this user. Please wait before retrying.',
});
const e2eeBundleLimiter = _countOnce('e2eeBundle', _failSafe('E2EE bundle', _tier('e2eeBundle', rateLimit(e2eeBundleOpts)), e2eeBundleOpts));

// ── LINK PREVIEWS: 20 per minute per person ──────────────────────────────────
// Each preview can make this server open a connection to an address the person
// chose, so asking is bounded more tightly than the general limit. The app asks
// once per link sent. FAIL-SAFE: an unavailable store must not turn this into
// an unlimited fetcher.
const linkPreviewOpts = _opts({
    windowMs: 60_000,
    max: 20,
    prefix: 'rl:link-preview:',
    keyGenerator: _personKey,
    message: 'Too many link previews. Please wait a moment.',
});
const linkPreviewLimiter = _countOnce('linkPreview', _failSafe('Link preview', _tier('linkPreview', rateLimit(linkPreviewOpts)), linkPreviewOpts));

// ── PEOPLE BY PHONE NUMBER: 3 requests per minute per person ─────────────────
// How many numbers a day is services/dailyAllowance.js.
const discoverOpts = _opts({
    windowMs: 60_000,
    max: 3,
    prefix: 'rl:discover:',
    keyGenerator: _personKey,
    message: 'You have just looked for people. Please wait a minute.',
});
const discoverLimiter = _countOnce('discover', _failSafe('People by phone', _tier('discover', rateLimit(discoverOpts)), discoverOpts));

// ── IDENTITY AND BUSINESS PAPERS: 200 requests per minute ────────────────────
// Per person, or per address when a browser shows a paper as a picture and
// sends no sign-in. A page of 100 applications shows 200 papers at once.
const paperOpts = _opts({
    windowMs: 60_000,
    max: 200,
    prefix: 'rl:papers:',
    keyGenerator: _personKey,
    message: 'Too many papers opened. Please wait a minute.',
});
const paperLimiter = _countOnce('papers', _failSafe('Papers', _tier('papers', rateLimit(paperOpts)), paperOpts));

// ── RIDE SEAT HOLDS: 20 per 10 minutes per person ─────────────────────────────
// A seat hold keeps seats from everyone else for a few minutes, so holding
// is bounded per person (a passenger picking seats needs a handful). FAIL-SAFE
// like the money tiers: a store error degrades to an in-process limiter with
// the same bound instead of unlimited holds. The per-trip cap on fresh holds
// is in services/transitSeatHoldService.
const seatHoldOpts = _opts({
    windowMs: 10 * 60_000,
    max: 20,
    prefix: 'rl:seat-hold:',
    keyGenerator: _personKey,
    message: 'Too many seat holds. Please wait a few minutes, or book the seats you have.',
});
const seatHoldLimiter = _countOnce('seatHold', _failSafe('Seat hold', _tier('seatHold', rateLimit(seatHoldOpts)), seatHoldOpts));

// ── RIDE COUNTER WALLET HOLDS: per agent and per passenger ───────────────────
// A counter agent holds seats in a passenger's name (AZM-ID) and the
// passenger is notified, so it is bounded twice: 30 per 10 minutes per agent,
// and 5 per 10 minutes per passenger whoever the agent is. FAIL-SAFE like the
// seat holds. The per-trip cap is in services/transitSeatHoldService.
const counterHoldAgentOpts = _opts({
    windowMs: 10 * 60_000,
    max: 30,
    prefix: 'rl:counter-hold-agent:',
    keyGenerator: _personKey,
    message: 'Too many seats held for passengers from this account. Please wait a few minutes.',
});
const counterHoldAgentLimiter = _countOnce('counterHoldAgent', _failSafe('Counter hold (agent)', _tier('counterHoldAgent', rateLimit(counterHoldAgentOpts)), counterHoldAgentOpts));
const _passengerKey = (req) => {
    const id = String((req.body && req.body.azamanId) || '').trim().toUpperCase().replace(/\s+/g, '');
    return `azm_${id.slice(0, 32) || 'none'}`;
};
const counterHoldPassengerOpts = _opts({
    windowMs: 10 * 60_000,
    max: 5,
    prefix: 'rl:counter-hold-passenger:',
    keyGenerator: _passengerKey,
    message: 'Seats have been held for this passenger too often just now. Please wait a few minutes, or sell for cash.',
});
const counterHoldPassengerLimiter = _countOnce('counterHoldPassenger', _failSafe('Counter hold (passenger)', _tier('counterHoldPassenger', rateLimit(counterHoldPassengerOpts)), counterHoldPassengerOpts));

// ── WEBHOOK: 30 requests per minute per IP (payment provider callbacks) ───────
const webhookLimiter = _countOnce('webhook', _failOpen(_tier('webhook', rateLimit(_opts({
    windowMs: 60_000,
    max: 30,
    prefix: 'rl:hook:',
    message: 'Webhook rate limit exceeded.',
})))));

// ── STRICT: 3 requests per minute (account deletion, security changes) ────────
const strictOpts = _opts({
    windowMs: 60_000,
    max: 3,
    prefix: 'rl:strict:',
    message: 'This action is rate-limited for security. Please wait.',
});
const strictLimiter = _countOnce('strict', _failSafe('Strict', _tier('strict', rateLimit(strictOpts)), strictOpts));

// Test hook: force the Redis-erroring state to prove the financial tier's
// degraded (memory-limiter) behavior without needing a real failing Redis.
const __setRedisErroringForTest = (v) => { _redisFailedAt = v === true ? Date.now() : 0; };

// Test hook: how many requests a tier has counted against a key in the
// current window (0 when none).
const __hitsForTest = async (tier, key) => {
    const limiter = _tiers.get(tier);
    if (!limiter) throw new Error(`No rate-limit tier named ${tier}`);
    const info = await limiter.getKey(key);
    return info?.totalHits ?? 0;
};

module.exports = {
    __setRedisErroringForTest,
    __hitsForTest,
    TIERS: Object.freeze([..._tiers.keys()]),
    GENERAL_ADDRESS_CEILING,
    authLimiter,
    sessionLimiter,
    financialLimiter,
    businessMoneyLimiter,
    tillLiveLimiter,
    generalLimiter,
    handleCheckLimiter,
    handleHoldLimiter,
    earlyAccessLimiter,
    accountDeletionLimiter,
    currentPasswordLimiter,
    passwordResetLimiter,
    pinSignInLimiter,
    mayMakeAccount,
    referralAttemptLimiter,
    webhookLimiter,
    strictLimiter,
    e2eeBundleLimiter,
    linkPreviewLimiter,
    discoverLimiter,
    paperLimiter,
    seatHoldLimiter,
    counterHoldAgentLimiter,
    counterHoldPassengerLimiter,
};
