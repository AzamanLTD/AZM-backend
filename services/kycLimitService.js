// services/kycLimitService.js
// =============================================================================
// LIMIT-BASED KYC (owner decision, 14 Dec 2026).
//
// An account whose identity is not VERIFIED may use the app and pay or deposit
// in CEDIS up to two admin-set caps. Verification lifts them. Everything else
// stays behind hard KYC exactly as before: payouts and withdrawals, P2P, trades,
// susu, USDC (every USDC-denominated payment) and the seller flows.
//
// The caps are two money settings (src/lib/moneySettingsContract.js):
//   kycUnverifiedPerTransactionGhs   the most ONE payment or deposit may be
//   kycUnverifiedRolling30DayGhs     the most an account may pay (and,
//                                    counted separately, deposit) in any
//                                    rolling 30 days
//
// WHAT COUNTS AS "USED" is read only from the server's own records, never from
// anything the client sent:
//   pay      every debit on the account's cedi wallet account
//            (ghs:user:{id}:liability) in the last 30 days, from the
//            double-entry journal, except withdrawals, deposits and
//            adjustments. A refund is NOT netted off: a cancelled order keeps
//            using the cap for the rest of its 30 days. That is the safe
//            direction; the owner can raise the cap.
//   deposit  every DEPOSIT_FIAT history row of the account that completed in
//            the last 30 days, plus those still pending that were started in
//            the last 24 hours (a deposit nobody approved must not use the cap
//            for a month). The cedi figure is read from the row itself.
//
// WHO IS LIMITED: UNVERIFIED and PENDING. REJECTED stays refused outright (a
// failed check is not "not yet verified"; the owner can relax that). VERIFIED
// and ADMIN are never limited.
//
// RACES: the route middleware checks first so a normal over-cap request is
// refused before any 2FA or idempotency work. The authoritative check runs
// INSIDE the transaction that moves the money (assertFundingAllowedTx): it takes
// a per-account transaction advisory lock, then reads the used total, so two
// concurrent payments for one account run one after the other and the second
// sees the first. Deposits cannot be checked at the money movement (the money
// arrives later through a provider webhook and refusing a credit that already
// arrived would be worse), so a deposit is checked when it is started; see the
// residual risk in the pull request.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const moneySettings = require('./moneySettingsService');
const logger = require('../src/config/logger');

const KEY_PER_TX = 'kycUnverifiedPerTransactionGhs';
const KEY_ROLLING = 'kycUnverifiedRolling30DayGhs';
const WINDOW_DAYS = 30;
const PENDING_DEPOSIT_HOURS = 24;
const DAY_MS = 24 * 60 * 60 * 1000;
// Advisory lock namespace for the per-account limit check (classid half of the
// two-int form; the account id is the other half).
const LOCK_CLASS = 7101;
// Statuses that get the cap. Anything else that is not VERIFIED stays blocked.
const LIMITED_STATUSES = Object.freeze(['UNVERIFIED', 'PENDING']);
// Journal entry types that are not "paying" and never use the pay cap.
const NOT_PAYING_ENTRY_TYPES = Object.freeze(['WITHDRAWAL', 'DEPOSIT', 'ADJUSTMENT']);
// Deposit rows read per account; more than this in the window is itself a
// reason to refuse (the cap would be long gone).
const DEPOSIT_ROW_CAP = 500;
const DEFAULT_KYC_URL = 'azaman://kyc';

const D = (v) => new Prisma.Decimal(String(v));
const ZERO = D(0);
const money = (d) => D(d).toFixed(2);

class KycLimitError extends Error {
    constructor(code, message, { httpStatus = 403, detail = null } = {}) {
        super(message);
        this.name = 'KycLimitError';
        this.code = code;
        this.httpStatus = httpStatus;
        this.kycLimit = detail;
    }
}

/** The JSON body for a refusal, shared by the middleware and the controllers. */
function refusalBody(err) {
    return {
        success: false,
        code: err.code,
        message: err.message,
        retryable: false,
        ...(err.kycLimit || {}),
    };
}

/** Round an amount UP to the pesewa so a sub-pesewa figure can never slip under a cap. */
function toPesewaCeil(value) {
    if (value === null || value === undefined || value === '') return null;
    let d;
    try {
        d = value instanceof Prisma.Decimal ? value : D(value);
    } catch (_) {
        return null;
    }
    if (!d.isFinite() || d.isNegative()) return null;
    return d.toDecimalPlaces(2, Prisma.Decimal.ROUND_UP);
}

/** The two caps now in force (admin value, else the documented conservative default). */
async function readLimits(db, now = new Date()) {
    const out = {};
    for (const [field, key] of [['perTransaction', KEY_PER_TX], ['rolling30Day', KEY_ROLLING]]) {
        const row = await moneySettings.getCurrentSetting(db, key, now);
        const text = row && typeof row.value === 'string' ? row.value : null;
        const dec = text === null ? null : toPesewaCeil(text);
        if (dec === null) {
            // A cap that cannot be read is never guessed: callers fail closed.
            throw new KycLimitError('KYC_LIMIT_UNAVAILABLE', 'The identity limits could not be read. Try again.', { httpStatus: 503 });
        }
        out[field] = dec;
    }
    return out;
}

/** Cedi paid in the last 30 days, from the double-entry journal. */
async function usedPayGhs(db, userId, now = new Date()) {
    const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS);
    const agg = await db.journalEntry.aggregate({
        where: {
            account: `ghs:user:${userId}:liability`,
            debit: { gt: 0 },
            createdAt: { gte: since },
            entryType: { notIn: [...NOT_PAYING_ENTRY_TYPES] },
        },
        _sum: { debit: true },
    });
    const sum = agg && agg._sum && agg._sum.debit != null ? agg._sum.debit : ZERO;
    return D(sum);
}

/** The cedi amount a deposit history row stands for, or null when it cannot be read. */
function depositRowGhs(row) {
    const meta = row && row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
    const candidates = [row && row.amountGhs, meta.amountGhsExact, meta.amountGhs];
    for (const c of candidates) {
        if (c === null || c === undefined || c === '') continue;
        const d = toPesewaCeil(c);
        if (d !== null) return d;
    }
    return null;
}

/** Cedi deposited (completed, plus recently started and pending) in the last 30 days. */
async function usedDepositGhs(db, userId, now = new Date()) {
    const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS);
    const pendingSince = new Date(now.getTime() - PENDING_DEPOSIT_HOURS * 60 * 60 * 1000);
    const rows = await db.transactionHistory.findMany({
        where: {
            userId,
            type: 'DEPOSIT_FIAT',
            OR: [
                { status: 'COMPLETED', createdAt: { gte: since } },
                { status: 'PENDING', createdAt: { gte: pendingSince } },
            ],
        },
        select: { amountGhs: true, metadata: true },
        take: DEPOSIT_ROW_CAP + 1,
    });
    if (rows.length > DEPOSIT_ROW_CAP) return null;
    let total = ZERO;
    for (const row of rows) {
        const ghs = depositRowGhs(row);
        // A row whose cedi figure cannot be read makes the total unknown; the
        // caller refuses rather than guess a smaller number.
        if (ghs === null) return null;
        total = total.plus(ghs);
    }
    return total;
}

async function usedFor(db, kind, userId, now) {
    return kind === 'deposit' ? usedDepositGhs(db, userId, now) : usedPayGhs(db, userId, now);
}

/**
 * Pure decision. `amount` null means "not known yet": the account only needs
 * some room left. Returns { ok:true } or { ok:false, reason, cap, used, remaining }.
 * Exactly AT a cap is allowed; one pesewa over is refused.
 */
function evaluate({ limits, used, amount }) {
    const rollingRemaining = limits.rolling30Day.minus(used);
    const rollingLeft = rollingRemaining.isNegative() ? ZERO : rollingRemaining;
    const mostNow = Prisma.Decimal.min(limits.perTransaction, rollingLeft);
    const base = {
        perTransactionLimit: money(limits.perTransaction),
        rolling30DayLimit: money(limits.rolling30Day),
        used: money(used),
        remaining: money(mostNow),
    };
    if (amount === null) {
        if (mostNow.lte(0)) {
            const perTxBinds = limits.perTransaction.lte(0);
            return { ok: false, reason: perTxBinds ? 'PER_TRANSACTION' : 'ROLLING_30_DAY', cap: perTxBinds ? base.perTransactionLimit : base.rolling30DayLimit, ...base };
        }
        return { ok: true, ...base };
    }
    if (amount.gt(limits.perTransaction)) {
        return { ok: false, reason: 'PER_TRANSACTION', cap: base.perTransactionLimit, ...base };
    }
    if (amount.gt(rollingLeft)) {
        return { ok: false, reason: 'ROLLING_30_DAY', cap: base.rolling30DayLimit, ...base };
    }
    return { ok: true, ...base };
}

function exceededError(verdict, { kind, kycStatus }) {
    const what = kind === 'deposit' ? 'add' : 'pay';
    const message = verdict.reason === 'PER_TRANSACTION'
        ? `Until your identity is verified you can ${what} up to GHS ${verdict.perTransactionLimit} at a time. Verify your identity to go higher.`
        : `You have reached the GHS ${verdict.rolling30DayLimit} you can ${what} in 30 days before your identity is verified (GHS ${verdict.remaining} left). Verify your identity to go higher.`;
    return new KycLimitError('KYC_LIMIT_EXCEEDED', message, {
        detail: {
            kycStatus,
            requiredFor: kind === 'deposit' ? 'deposit' : 'pay',
            currency: 'GHS',
            reason: verdict.reason,
            cap: verdict.cap,
            used: verdict.used,
            remaining: verdict.remaining,
            perTransactionLimit: verdict.perTransactionLimit,
            rolling30DayLimit: verdict.rolling30DayLimit,
            windowDays: WINDOW_DAYS,
            kycUrl: process.env.KYC_URL_HINT || DEFAULT_KYC_URL,
        },
    });
}

/**
 * Check one payment or deposit against the caps. Throws KycLimitError
 * (KYC_LIMIT_EXCEEDED, or KYC_LIMIT_UNAVAILABLE when the used total cannot be
 * established). `amountGhs` null checks only that some room is left.
 */
async function checkLimit(db, { userId, kind, amountGhs = null, kycStatus = 'UNVERIFIED', now = new Date() }) {
    const amount = amountGhs === null ? null : toPesewaCeil(amountGhs);
    if (amountGhs !== null && (amount === null || amount.lte(0))) {
        throw new KycLimitError('INVALID_AMOUNT', 'The amount is not valid.', { httpStatus: 400 });
    }
    const limits = await readLimits(db, now);
    const used = await usedFor(db, kind, userId, now);
    if (used === null) {
        throw new KycLimitError('KYC_LIMIT_UNAVAILABLE', 'Your recent activity could not be totalled. Try again.', { httpStatus: 503 });
    }
    const verdict = evaluate({ limits, used, amount });
    if (!verdict.ok) throw exceededError(verdict, { kind, kycStatus });
    return verdict;
}

/** How an account stands: null kycStatus is UNVERIFIED. */
function standingOf(user) {
    if (!user) return null;
    if (user.role === 'ADMIN') return 'EXEMPT';
    const status = user.kycStatus || 'UNVERIFIED';
    if (status === 'VERIFIED') return 'VERIFIED';
    return LIMITED_STATUSES.includes(status) ? 'LIMITED' : 'BLOCKED';
}

/**
 * The authoritative check, run INSIDE the transaction that moves cedi out of
 * the payer's wallet or funds an escrow. Re-reads the account's identity state
 * (never trusts a token or an earlier read), serialises with any concurrent
 * payment of the same account, then totals what the account already paid.
 *
 *   currency 'GHS'   a limited account must stay inside the caps
 *   anything else    USDC is a customer opt-in that needs a verified identity:
 *                    a limited account is refused here even if a route let it in
 */
async function assertFundingAllowedTx(tx, { userId, currency, amountGhs = null, now = new Date() }) {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { kycStatus: true, role: true } });
    const standing = standingOf(user);
    if (standing === 'VERIFIED' || standing === 'EXEMPT') return { limited: false };
    const kycStatus = (user && user.kycStatus) || 'UNVERIFIED';
    if (standing === null) {
        throw new KycLimitError('USER_GONE', 'Not authorized: User no longer exists.', { httpStatus: 401 });
    }
    if (standing === 'BLOCKED' || currency !== 'GHS') {
        throw new KycLimitError(
            kycStatus === 'PENDING' ? 'KYC_PENDING' : kycStatus === 'REJECTED' ? 'KYC_REJECTED' : 'KYC_REQUIRED',
            currency !== 'GHS'
                ? 'Verify your identity to pay with USDC.'
                : 'Your identity check needs attention before you can pay.',
            { detail: { kycStatus, requiredFor: 'pay' } },
        );
    }
    await lockAccountTx(tx, userId);
    return { limited: true, verdict: await checkLimit(tx, { userId, kind: 'pay', amountGhs, kycStatus, now }) };
}

/**
 * Serialise one account's limited payments and deposits: the second waits here
 * until the first commits, then reads a total that includes it.
 *
 * pg_advisory_xact_lock() returns void, which Prisma cannot deserialize, so the
 * lock is selected FROM (the repo's established pattern, see
 * services/businessOS/shiftService and moneySettingsService).
 *
 * LOCK ORDER: this is the only advisory lock these transactions take (never
 * nested with another), and it is taken before this transaction's first write
 * to the payer's User row (the wallet debit) and before the journal posting.
 * It therefore adds no new wait cycle. The row-lock order between two
 * different payers that pay each other's business at the same instant (debit
 * own row, then credit the other) is older than this check and unchanged.
 */
async function lockAccountTx(tx, userId) {
    await tx.$queryRawUnsafe('SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))', `kyc-limit:${Number(userId)}`);
}

/**
 * The authoritative deposit check, run INSIDE the transaction that records the
 * pending deposit: it takes the same per-account lock, so parallel initiations
 * run one after the other and each sees the pending rows of those before it.
 */
async function assertDepositAllowedTx(tx, { userId, amountGhs, now = new Date() }) {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { kycStatus: true, role: true } });
    const standing = standingOf(user);
    if (standing === 'VERIFIED' || standing === 'EXEMPT') return { limited: false };
    if (standing === null) {
        throw new KycLimitError('USER_GONE', 'Not authorized: User no longer exists.', { httpStatus: 401 });
    }
    const kycStatus = (user && user.kycStatus) || 'UNVERIFIED';
    if (standing === 'BLOCKED') {
        throw new KycLimitError(kycStatus === 'REJECTED' ? 'KYC_REJECTED' : 'KYC_REQUIRED', 'Your identity check needs attention before you can add money.', { detail: { kycStatus, requiredFor: 'deposit' } });
    }
    await lockAccountTx(tx, userId);
    return { limited: true, verdict: await checkLimit(tx, { userId, kind: 'deposit', amountGhs, kycStatus, now }) };
}

/**
 * The limit state for GET /kyc/status. Every field is null when it is not
 * known (never 0). `applies` says whether a cap governs this account at all:
 * false for a verified account (no cap) and for one that is blocked.
 */
async function describeForUser(db, userId, now = new Date()) {
    const unknown = { applies: null, limit: null, used: null, remaining: null, perTransactionLimit: null, rolling30DayLimit: null, windowDays: WINDOW_DAYS, currency: 'GHS' };
    try {
        const user = await db.user.findUnique({ where: { id: userId }, select: { kycStatus: true, role: true } });
        const standing = standingOf(user);
        if (standing === null) return unknown;
        if (standing !== 'LIMITED') return { ...unknown, applies: false };
        const limits = await readLimits(db, now);
        const used = await usedPayGhs(db, userId, now);
        const verdict = evaluate({ limits, used, amount: null });
        return {
            applies: true,
            limit: money(limits.rolling30Day),
            used: money(used),
            remaining: money(Prisma.Decimal.min(limits.rolling30Day.minus(used).isNegative() ? ZERO : limits.rolling30Day.minus(used), limits.perTransaction)),
            perTransactionLimit: money(limits.perTransaction),
            rolling30DayLimit: verdict.rolling30DayLimit,
            windowDays: WINDOW_DAYS,
            currency: 'GHS',
        };
    } catch (err) {
        logger.warn({ err: err && err.message }, '[kycLimit] limit state unreadable; reporting it as unknown');
        return unknown;
    }
}

module.exports = {
    KEY_PER_TX,
    KEY_ROLLING,
    WINDOW_DAYS,
    LIMITED_STATUSES,
    KycLimitError,
    refusalBody,
    toPesewaCeil,
    readLimits,
    usedPayGhs,
    usedDepositGhs,
    evaluate,
    checkLimit,
    standingOf,
    assertFundingAllowedTx,
    assertDepositAllowedTx,
    describeForUser,
};
