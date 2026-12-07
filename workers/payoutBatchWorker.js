// workers/payoutBatchWorker.js
// =============================================================================
// AZAMAN V2 — PAYOUT BATCH WORKER  (Phase Q8 — Admin Autonomous Payouts)
//
// Purpose
// -------
// Automatically processes PENDING fiat withdrawals when:
//   1. Auto-payout is ENABLED in GlobalSettings (master switch)
//   2. SystemFiatPool has sufficient liquidity (>= autoPayoutThresholdUsdc)
//   3. Individual withdrawal amount <= autoPayoutMaxAmountUsdc
//
// Withdrawals that FAIL any gate are flagged as NEEDS_MANUAL_REVIEW so
// admins can see them in a dedicated War Room section.
//
// This worker does NOT replace withdrawalReconciliationWorker — that one
// handles provider settlement status polling. This worker handles the DECISION
// of whether to auto-dispatch vs. flag for manual admin action.
//
// Flow per tick:
//   1. Read GlobalSettings for auto-payout config
//   2. If disabled, skip (log once per disable→enable transition)
//   3. Scan PENDING withdrawals (payoutMethod containing 'MOMO' or fiat)
//   4. For each:
//      a. If amount > autoPayoutMaxAmountUsdc → mark NEEDS_MANUAL_REVIEW
//      b. Resolve the canonical PENDING TransactionHistory row first.
//      c. §P.5-D PER-ROW REGIME: the recorded row decides the liquidity
//         regime — NOT the current global flag. A withdrawal with a
//         FiatLiquidityReservation for its canonical reference is an
//         authority payout (exact reserved GHS, authority headroom gate);
//         a withdrawal with NO reservation row is a legacy payout (legacy
//         SystemFiatPool projection gate) even when the flag is ON.
//      d. Atomically claim the withdrawal as PROCESSING before provider I/O.
//      e. Dispatch using that row's existing txHash as the provider
//         reference — with the EXACT GHS reserved at creation time for
//         authority rows (a later rate change must never mutate the
//         provider payout amount of an existing reservation).
//      f. Reconciliation owns the final transition.
//   5. Emit admin_alert socket events for flagged withdrawals
//
// IMPORTANT: The finance withdrawal flow already creates the canonical
// TransactionHistory row and reserves the user's funds. Auto-payout must never
// create a second financial history row or invent a second provider reference;
// doing so can make reconciliation ambiguous and can double-refund failures.
// =============================================================================

const { Prisma } = require('@prisma/client');
const logger = require('../src/config/logger');
const fiatLiquidity = require('../src/services/fiatLiquidityService'); // §P.5-D
const fiatLiquidityActivation = require('../src/services/fiatLiquidityActivationService'); // §P.5-D latch
const { canonicalProviderName, persistPayoutOwnership } = require('../services/payoutProviderOwnership');
const { recordReconciliationException } = require('../services/reconciliationExceptionService');
const authorityState = require('../src/services/authorityState');
const restrictedObligations = require('../services/restrictedObligationService'); // r17 P0 durable identity
const withdrawalBridge = require('../services/withdrawalBridgeService'); // r18 durable orphan-adoption claim

const DEFAULT_INTERVAL_MS = 120_000;  // 2 minutes
const MAX_BATCH_SIZE      = 25;       // Don't overwhelm the provider in one tick

class PayoutBatchWorker {
    constructor(prisma, io, mtnDisbursementService, notificationService) {
        this.prisma = prisma;
        this.io = io;
        this.mtn = mtnDisbursementService;
        this.notificationService = notificationService;
        this._timer = null;
        this._running = false;
        this._lastEnabledState = null; // Track state transitions for logging
    }

    start() {
        if (this._timer) return;
        logger.info('[PayoutBatchWorker] starting (interval configured via GlobalSettings.autoPayoutIntervalMs).');
        // Initial tick after 10s (let other services boot), then read interval from DB
        this._scheduleNext(10_000);
    }

    stop() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
    }

    /**
     * Public method for manual trigger from admin endpoint.
     * Runs one batch cycle regardless of the autoPayoutEnabled flag.
     * Returns a summary of what was processed/flagged.
     */
    async processNow({ force = false } = {}) {
        const settings = await this._getSettings();
        if (!settings) {
            return { success: false, message: 'GlobalSettings not found.' };
        }

        if (!force && !settings.autoPayoutEnabled) {
            return {
                success: false,
                message: 'Auto-payout is disabled. Pass force=true to override.',
                autoPayoutEnabled: false
            };
        }

        return await this._processBatch(settings, { isManualTrigger: true });
    }

    _scheduleNext(delayMs) {
        this._timer = setTimeout(async () => {
            await this._tick().catch(err => {
                logger.error({ err: err }, '[PayoutBatchWorker] tick error');
            });
            const nextDelay = this._lastIntervalMs || DEFAULT_INTERVAL_MS;
            this._scheduleNext(nextDelay);
        }, delayMs);
    }

    async _tick() {
        if (this._running) return;
        this._running = true;

        try {
            const settings = await this._getSettings();
            if (!settings) return;

            this._lastIntervalMs = settings.autoPayoutIntervalMs || DEFAULT_INTERVAL_MS;

            if (!settings.autoPayoutEnabled) {
                if (this._lastEnabledState !== false) {
                    logger.info('[PayoutBatchWorker] auto-payout DISABLED — sleeping.');
                    this._lastEnabledState = false;
                }
                return;
            }

            if (this._lastEnabledState !== true) {
                logger.info('[PayoutBatchWorker] auto-payout ENABLED — processing.');
                this._lastEnabledState = true;
            }

            await this._processBatch(settings, { isManualTrigger: false });
        } finally {
            this._running = false;
        }
    }

    /**
     * Resolve the transaction already created by financeService.processFiatWithdrawal.
     * Prefer the durable Withdrawal.transactionHistoryId bridge when the additive
     * migration exists. Fall back only when exactly one PENDING fiat transaction
     * matches the withdrawal identity. Ambiguity is never auto-dispatched.
     */
    async _findCanonicalTransaction(withdrawal, client = null) {
        // `client` lets the durable claim transaction RE-RESOLVE the canonical
        // row on its own snapshot instead of trusting a preflight read.
        const db = client || this.prisma;
        if (typeof db.$queryRawUnsafe === 'function') {
            try {
                const linkedRows = await db.$queryRawUnsafe(
                    'SELECT "transactionHistoryId" FROM "Withdrawal" WHERE "id" = $1 LIMIT 1',
                    withdrawal.id
                );
                const linkedId = linkedRows?.[0]?.transactionHistoryId;
                if (linkedId) {
                    const linked = await db.transactionHistory.findUnique({ where: { id: linkedId } });
                    if (linked) return { row: linked, ambiguous: false };
                }
            } catch (err) {
                logger.warn({ err, withdrawalId: withdrawal.id }, '[PayoutBatchWorker] durable transaction link unavailable');
            }
        }

        const createdAt = withdrawal.createdAt instanceof Date
            ? withdrawal.createdAt
            : new Date(withdrawal.createdAt);
        if (Number.isNaN(createdAt.getTime())) {
            return { row: null, ambiguous: false };
        }

        // r17 P0 identity guard: a withdrawal that OWNS its own obligation
        // (durable relation sourceEntity='withdrawal', e.g. the wallet
        // reservation path) has its own economic identity and must never
        // adopt — let alone dispatch — a fiat canonical reservation that
        // belongs to a different withdrawal. Refuse the guess.
        const ownObligation = await restrictedObligations.findActiveForSource(db, 'withdrawal', withdrawal.id);
        if (ownObligation) {
            return { row: null, ambiguous: false };
        }

        const txRowsRaw = await db.transactionHistory.findMany({
            where: {
                userId: withdrawal.userId,
                type: 'WITHDRAWAL_FIAT',
                amountUsdc: withdrawal.amount,
                status: 'PENDING',
                createdAt: {
                    gte: new Date(createdAt.getTime() - 5_000),
                    lte: new Date(createdAt.getTime() + 5_000)
                }
            },
            orderBy: { createdAt: 'desc' },
            take: 10
        });
        // r17 P0: the guessed match may only adopt a GENUINELY ORPHAN
        // canonical — not one durably linked to another Withdrawal row via
        // the bridge. Dispatching a linked canonical here would pay one
        // withdrawal's reservation under another withdrawal's mirror.
        const txRows = await this._excludeBridgeLinked(txRowsRaw);

        if (txRows.length !== 1 || !txRows[0]?.txHash) {
            // r24-CI: candidates EXISTED but every one is durably owned by
            // another withdrawal via the bridge — the same outcome as losing
            // the claim race. Surface it as a lost claim (deterministic,
            // honest) instead of the misleading MISSING_TRANSACTION_REFERENCE.
            if (txRows.length === 0 && txRowsRaw.length > 0) {
                return { row: null, ambiguous: false, claimLost: true };
            }
            return { row: null, ambiguous: txRows.length > 1 };
        }

        // r18: adopting the orphan is a DURABLE OWNERSHIP CLAIM. Two
        // concurrent mirror-only withdrawals can both observe the same
        // orphan canonical; the unique bridge index makes the claim
        // exclusive. A caller that loses the claim NEVER receives the
        // canonical row — it is flagged for manual review instead of
        // proceeding toward provider dispatch under a canonical another
        // withdrawal durably owns.
        const candidate = txRows[0];
        const claim = await withdrawalBridge.claimOrphanCanonical(db, withdrawal.id, candidate.id);
        if (!claim.won) {
            logger.warn({
                withdrawalId: withdrawal.id,
                canonicalId: candidate.id,
                owner: claim.owner,
                reason: claim.reason,
            }, '[PayoutBatchWorker] orphan canonical claim lost — refusing canonical adoption');
            return { row: null, ambiguous: true, claimLost: true };
        }

        return { row: candidate, ambiguous: false };
    }

    /**
     * r17 P0 — drop candidate canonical rows durably linked to ANY Withdrawal
     * row via the transactionHistoryId bridge. The guessed amount±5s
     * fallback may only ever adopt an ORPHAN (pre-bridge legacy) row.
     */
    async _excludeBridgeLinked(candidates) {
        if (!Array.isArray(candidates) || candidates.length === 0) return [];
        if (typeof this.prisma.$queryRawUnsafe !== 'function') return candidates;
        const ids = candidates.map((c) => c.id);
        const linked = await this.prisma.$queryRawUnsafe(
            'SELECT "transactionHistoryId" FROM "Withdrawal" WHERE "transactionHistoryId" = ANY($1::text[])',
            ids
        );
        const linkedSet = new Set((linked || []).map((r) => r.transactionHistoryId));
        return candidates.filter((c) => !linkedSet.has(c.id));
    }

    /**
     * §WP-H: an unprovable authority regime is reported by TWO typed errors,
     * depending on which regime the database is in:
     *   AUTHORITY_STATE_UNAVAILABLE — tri-state (authorityState.requireAuthorityState)
     *   AUTHORITY_MODE_UNKNOWN      — default regime (fiatLiquidityActivation.readMode)
     * Both mean the same thing for money: the unit of the pool is unknown, so no
     * row may be claimed and no provider may be called. Handling only the
     * tri-state code let the default-regime error escape _processBatch entirely,
     * aborting the whole batch instead of recording a refusal per row (measured:
     * wp-h-authority-unknown-at-claim). One predicate, both sites.
     */
    static _isAuthorityUnknown(err) {
        return Boolean(err) && (
            err.code === 'AUTHORITY_STATE_UNAVAILABLE' || err.code === 'AUTHORITY_MODE_UNKNOWN'
        );
    }

    async _processBatch(settings, { isManualTrigger = false } = {}) {
        // §WP-H UNKNOWN: resolve the authority regime BEFORE any other work.
        // An unprovable state parks the batch: no row is claimed, no provider
        // operation identity is minted, nothing is marked definitively failed.
        try {
            await fiatLiquidityActivation.isAuthorityModeActive(this.prisma);
        } catch (authorityErr) {
            if (PayoutBatchWorker._isAuthorityUnknown(authorityErr)) {
                logger.error(
                    { code: authorityErr.code, reason: authorityErr.reason || null, problems: authorityErr.problems || null },
                    '[payoutBatchWorker] authority state UNAVAILABLE — batch PARKED, zero dispatch',
                );
                return { parked: true, parkedReason: authorityErr.code, processed: 0, dispatched: 0 };
            }
            throw authorityErr;
        }
        // §r42.4 — EVERY money comparison on this path is Decimal. These two
        // values decide whether a payout is dispatched or held, so the
        // configured figures are read as Decimals and only their numeric
        // projections (`maxAmount`, `threshold`) are used for messages.
        const maxAmountExact = new Prisma.Decimal(
            settings.autoPayoutMaxAmountUsdc != null ? settings.autoPayoutMaxAmountUsdc : 200
        );
        const thresholdExact = new Prisma.Decimal(
            settings.autoPayoutThresholdUsdc != null ? settings.autoPayoutThresholdUsdc : 500
        );
        const maxAmount = maxAmountExact.toNumber();   // presentation only
        const threshold = thresholdExact.toNumber();   // presentation only

        const globalSettings = await this.prisma.globalSettings.findUnique({ where: { id: 1 } });
        // §r42.2 EXACT RATE. The rate is money on this path: it converts the
        // requested USDC into the GHS the provider is asked to pay. It is kept
        // as a Decimal from the column itself; the old `Number(...)` copy plus
        // `amount * liveRate` + toFixed(2) rounded the BINARY product, which
        // lands a pesewa below the exact decimal product on verified pairs:
        // 0.35 USDC at 12.3 pays 4.30 instead of 4.31, 0.15 at 12.3 → 1.84
        // instead of 1.85, 0.02 at 12.25 → 0.24 instead of 0.25, 0.30 at
        // 12.35 → 3.70 instead of 3.71, 0.42 at 12.25 → 5.14 instead of 5.15.
        // (0.05 at 12.3 happens to round correctly both ways — it is not an
        // example of the defect.) A missing rate still falls back to 12.5.
        const liveRateExact = new Prisma.Decimal(
            globalSettings && globalSettings.liveRetailRate != null ? globalSettings.liveRetailRate : 12.5
        );

        // §P.5-D PER-ROW REGIME: the liquidity regime follows the RECORDED
        // row, never the current global flag. A FiatLiquidityReservation for
        // the withdrawal's canonical reference IS the authority regime for
        // that row; its exact reserved amountGhs is the authoritative payout
        // amount and a later rate change must not mutate it. A row without a
        // reservation predates §P.5-D and keeps the legacy SystemFiatPool
        // regime (compatibility/legacy projection ONLY — never an authority
        // input) even when the flag is ON. The flag only governs whether NEW
        // withdrawals create reservations; it never rewrites the meaning of
        // historical rows.
        //
        // The legacy pool is read LAZILY — only when the first legacy row of
        // the batch actually needs it. Authority-reserved processing never
        // reads SystemFiatPool at all.
        let runningPoolBalance = null; // legacy regime gauge (USDC projection, DECIMAL); null = no legacy row read it yet
        // §P.5-D ONE-WAY LATCH: resolved at most once per batch. Once the
        // authority has been activated, SystemFiatPool is a GHS projection and
        // an unreserved legacy row can never be priced against it.
        let authorityModeActive = null;
        const ensureAuthorityMode = async () => {
            if (authorityModeActive === null) {
                authorityModeActive = await fiatLiquidityActivation.isAuthorityModeActive(this.prisma);
            }
            return authorityModeActive;
        };
        const ensureLegacyPool = async () => {
            if (runningPoolBalance === null) {
                const fiatPool = await this.prisma.systemFiatPool.findUnique({ where: { id: 1 } });
                runningPoolBalance = fiatPool ? new Prisma.Decimal(fiatPool.balance) : new Prisma.Decimal(0);
            }
            return runningPoolBalance;
        };

        const pendingWithdrawals = await this.prisma.withdrawal.findMany({
            where: {
                // P0 (APPROVED dead-end): APPROVED rows are admin-authorized
                // payouts and are dispatch-eligible exactly like PENDING. The
                // dispatch claim below is the same single-winner CAS, so an
                // admin reject racing the worker still yields exactly one
                // owner. Without this, an approved withdrawal was invisible
                // to every consumer and the debited funds stranded forever.
                status: { in: ['PENDING', 'APPROVED'] },
                OR: [
                    { payoutMethod: { contains: 'MOMO' } },
                    { payoutMethod: { contains: 'momo' } },
                    { payoutMethod: 'MTN_MOMO' },
                    { payoutMethod: 'MOBILE_MONEY' },
                    { payoutMethod: 'FIAT' }
                ],
                // §P0-1 NATIVE-GHS ROWS ARE NOT THIS WORKER'S ROWS. Their
                // Withdrawal.amount is the zero-valued USDC mirror; the
                // authoritative figure is amountGhs. Auto-approving them here
                // read a real GHS payout as a $0 withdrawal, and dispatching
                // them would send a GHS payout down the USDC/fiat path. They
                // are claimed and dispatched on their own path.
                AND: [
                    {
                        OR: [
                            { settlementCurrency: null },
                            { settlementCurrency: { not: 'GHS_NATIVE' } }
                        ]
                    }
                ]
            },
            include: {
                user: {
                    select: { id: true, username: true, email: true, phoneNumber: true }
                }
            },
            orderBy: { createdAt: 'asc' },
            take: MAX_BATCH_SIZE
        });

        if (pendingWithdrawals.length === 0) {
            return {
                success: true,
                message: 'No pending fiat withdrawals to process.',
                processed: 0,
                flagged: 0,
                poolBalance: null // legacy projection unread — no rows processed
            };
        }

        const results = {
            processed: [],
            flaggedManualReview: [],
            unknownOutcome: [],
            errors: []
        };

        for (const withdrawal of pendingWithdrawals) {
            // §r42.4 — the row amount is Decimal from the column; the numeric
            // copy exists for messages and evidence payloads only.
            let amountExact = null;
            try {
                amountExact = new Prisma.Decimal(String(withdrawal.amount));
            } catch (_) {
                amountExact = null;
            }
            const amount = amountExact && amountExact.isFinite() ? amountExact.toNumber() : null;

            // Defence in depth for the query above: if a native-GHS row ever
            // reaches this loop, park it — never measure it with the USDC
            // auto-approval limit, whose $0 mirror amount says nothing about a
            // GHS payout's real size.
            if (withdrawal.settlementCurrency === 'GHS_NATIVE') {
                const parked = await this._parkForManualReview(withdrawal, 'NATIVE_GHS_NOT_FIAT_BATCH', {
                    amount,
                    settlementCurrency: withdrawal.settlementCurrency,
                    message: 'Native-GHS payouts are not dispatched by the fiat batch worker; the USDC mirror amount is not their value.',
                });
                if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'NATIVE_GHS_NOT_FIAT_BATCH', amount });
                continue;
            }

            // A zero (or unreadable) USDC amount is not a zero-value payout. It
            // is a row this policy cannot measure, so it cannot be
            // auto-approved by it.
            if (!amountExact || !amountExact.isFinite() || amountExact.lessThanOrEqualTo(0)) {
                const parked = await this._parkForManualReview(withdrawal, 'ZERO_AMOUNT_NOT_AUTO_APPROVABLE', {
                    amount: amount != null && Number.isFinite(amount) ? amount : null,
                    message: 'Withdrawal amount is zero or unreadable; the auto-approve limit cannot measure this payout.',
                });
                if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'ZERO_AMOUNT_NOT_AUTO_APPROVABLE', amount: null });
                continue;
            }

            if (amountExact.greaterThan(maxAmountExact)) {
                const parked = await this._parkForManualReview(withdrawal, 'AMOUNT_EXCEEDS_THRESHOLD', {
                    amount,
                    maxAmount,
                    message: `Withdrawal $${amount} exceeds auto-approve max ($${maxAmount})`
                });
                if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'AMOUNT_EXCEEDS_THRESHOLD', amount });
                continue;
            }

            const canonical = await this._findCanonicalTransaction(withdrawal);
            if (!canonical.row) {
                const reason = canonical.claimLost
                    ? 'ORPHAN_ADOPTION_CLAIM_LOST'
                    : canonical.ambiguous
                        ? 'AMBIGUOUS_TRANSACTION_REFERENCE'
                        : 'MISSING_TRANSACTION_REFERENCE';
                const parked = await this._parkForManualReview(withdrawal, reason, {
                    amount,
                    message: 'Auto-payout refused because the canonical pending withdrawal transaction could not be identified uniquely.'
                });
                if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason, amount });
                continue;
            }

            const recipientPhone = withdrawal.destination;
            if (!recipientPhone || recipientPhone === 'OLD_RECORD') {
                const parked = await this._parkForManualReview(withdrawal, 'MISSING_RECIPIENT_PHONE', {
                    amount,
                    message: 'No recipient phone number on withdrawal record'
                });
                if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'MISSING_RECIPIENT_PHONE', amount });
                continue;
            }

            // §P.5-D PER-ROW REGIME: the recorded row decides the regime.
            // The reservation committed by processFiatWithdrawal at
            // withdrawal-creation time IS the authority record; a row
            // without one is a genuine legacy payout and keeps the legacy
            // pool policy even when the flag is ON. The flag never
            // converts a historical row into an authority reservation and
            // the worker NEVER creates a reservation itself.
            // These start as the PREFLIGHT SCAN's view and are OVERWRITTEN from
            // the durable claim transaction below. The scan is an optimisation;
            // nothing decided here authorises provider I/O.
            let referenceId = String(canonical.row.txHash);
            let reservation = await this.prisma.fiatLiquidityReservation.findUnique({
                where: { reference: referenceId }
            });
            let authorityRecorded = reservation != null;

            if (authorityRecorded) {
                // Authority regime: the payout's exact GHS was ALREADY
                // claimed atomically from FiatLiquidityState.availableGhs at
                // reservation time, so dispatching it consumes NO further
                // available liquidity — the RESERVED → IN_TRANSIT transition
                // moves reservedGhs to inTransitGhs and never touches
                // availableGhs. This gate is therefore purely an OPERATIONAL
                // POLICY (hold back payouts once remaining headroom drops
                // below the configured floor), evaluated in GHS against
                // FiatLiquidityState — never against the legacy USDC pool.
                // It is NOT a capacity claim for this payout: a second
                // availableGhs-vs-withdrawalGhs comparison would double-count
                // the already-reserved amount and could false-hold a fully
                // reserved, fully backed payout.
                const liqState = await this.prisma.fiatLiquidityState.findUnique({ where: { id: 1 } });
                const remainingLiquidityGhs = liqState
                    ? new Prisma.Decimal(liqState.availableGhs)
                    : new Prisma.Decimal(0);
                // Exact pesewa conversion of the USDC-configured threshold.
                // The live rate is used ONLY for this operational threshold
                // comparison — it never mutates the economic amount of an
                // existing reservation.
                const thresholdGhs = fiatLiquidity.toExactGhsDecimal(
                    thresholdExact.times(liveRateExact).toFixed(2)
                );
                if (remainingLiquidityGhs.lt(thresholdGhs)) {
                    const parked = await this._parkForManualReview(withdrawal, 'AUTHORITY_HEADROOM_BELOW_THRESHOLD', {
                        amount,
                        availableGhs: remainingLiquidityGhs.toString(),
                        thresholdGhs: thresholdGhs.toString(),
                        message: `Operational hold: remaining authoritative GHS liquidity (${remainingLiquidityGhs.toFixed(2)}) below the configured payout floor (${thresholdGhs.toFixed(2)})`
                    });
                    if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'AUTHORITY_HEADROOM_BELOW_THRESHOLD', amount, availableGhs: remainingLiquidityGhs.toString() });
                    continue;
                }
            } else {
                // §P.5-D LATCHED REGIME: once the authority has been activated,
                // SystemFiatPool.balance is the GHS projection of availableGhs,
                // NOT the legacy USDC pool. An unreserved row here (a recorded
                // row that predates §P.5-D) may therefore never be priced
                // against it: comparing a 50 USDC row with the 100 USDC
                // threshold against a 600 GHS projection dispatched 650 GHS
                // while the authority held 600. The row is parked durably and
                // no provider is contacted.
                if (await ensureAuthorityMode()) {
                    const parked = await this._parkForManualReview(withdrawal, 'LEGACY_ROW_UNDER_AUTHORITY_REGIME', {
                        amount,
                        amountUsdc: amount,
                        message: 'This payout predates the GHS liquidity authority and has no GHS reservation. '
                            + 'It cannot be priced against the GHS pool projection, so it needs manual settlement.',
                    });
                    if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'LEGACY_ROW_UNDER_AUTHORITY_REGIME', amount });
                    continue;
                }
                // Legacy regime (authority never activated): preserve the
                // historical SystemFiatPool pool/threshold policy. SystemFiatPool
                // is a compatibility / legacy projection ONLY and is never an
                // authority input.
                // DUST-SETTLEMENT GUARD (owner policy on #369, defense in
                // depth): a legacy row converts USDC -> GHS at dispatch with
                // the SAME pesewa quantization as the request-time guards
                // (which refuse dust pre-debit for every NEW withdrawal). A
                // row that predates those guards — or one created by a path
                // they missed — may quantize to 0.00 GHS here: a payout
                // that cannot exist. NEVER dispatch it to the provider; park
                // it for manual resolution so a human decides the refund.
                // (Authority-recorded rows cannot be dust: the reservation
                // was only creatable through the guarded service path.)
                // Exact-rate adaptation: #380 computed this with float arithmetic
                // (`amount * liveRate`), but this branch deliberately replaced
                // that with the §r42.2 exact Decimal rate (`liveRateExact`),
                // because rounding a BINARY product is itself a money defect.
                // The guard is preserved exactly, on the exact rate the worker
                // already uses, and `liveRate` is NOT reintroduced.
                // EXACT-ONLY: computed from `amountExact` (the Decimal column)
                // and `liveRateExact`. The previous version went through `amount`
                // — the Number presentation copy — and then through
                // `Number(...toFixed(2))`, so the dust verdict itself was decided
                // on a binary product. A guard whose job is to stop an impossible
                // payout cannot be the one place that loses exactness.
                let legacyPayoutGhsExact = null;
                let legacyPayoutFailure = null;
                if (!liveRateExact || !liveRateExact.isFinite() || liveRateExact.lessThanOrEqualTo(0)) {
                    legacyPayoutFailure = 'PAYOUT_CALCULATION_NOT_DISPATCHABLE';
                } else {
                    try {
                        legacyPayoutGhsExact = amountExact
                            .times(liveRateExact)
                            .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
                        if (!legacyPayoutGhsExact.isFinite()) {
                            legacyPayoutGhsExact = null;
                            legacyPayoutFailure = 'PAYOUT_CALCULATION_NOT_DISPATCHABLE';
                        }
                    } catch (_) {
                        legacyPayoutGhsExact = null;
                        legacyPayoutFailure = 'PAYOUT_CALCULATION_NOT_DISPATCHABLE';
                    }
                }

                // A payout this code cannot MEASURE must never reach the
                // provider. It is not proven dust (that would mislabel the
                // failure), so it parks under its own reason and a human decides.
                if (legacyPayoutFailure) {
                    const parked = await this._parkForManualReview(withdrawal, legacyPayoutFailure, {
                        amountExact: amountExact.toString(),
                        liveRateExact: liveRateExact ? liveRateExact.toString() : null,
                        message: 'The GHS payout for this row could not be computed exactly (rate unusable or product non-finite); nothing was dispatched.'
                    });
                    if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: legacyPayoutFailure, amount });
                    continue;
                }

                // Only a PROVEN exact zero parks as dust, and the evidence is the
                // exact decimal product plus the exact rate and amount that made it.
                if (legacyPayoutGhsExact.lessThanOrEqualTo(0)) {
                    const parked = await this._parkForManualReview(withdrawal, 'DUST_SETTLEMENT', {
                        amount,
                        amountExact: amountExact.toString(),
                        liveRate: liveRateExact.toString(),
                        liveRateExact: liveRateExact.toString(),
                        // `payoutGhs` is the historical evidence key. It now
                        // carries EXACT text ("0.00") instead of a double, so
                        // existing readers keep working and lose no precision.
                        payoutGhs: legacyPayoutGhsExact.toFixed(2),
                        payoutGhsExact: legacyPayoutGhsExact.toFixed(2),
                        message: `Dust settlement: ${amountExact.toString()} USDC quantizes to 0.00 GHS at the current rate — never dispatched, parked for manual resolution`
                    });
                    if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'DUST_SETTLEMENT', amount });
                    continue;
                }
                const poolBalanceNow = await ensureLegacyPool();
                if (poolBalanceNow.lessThan(thresholdExact) || poolBalanceNow.lessThan(amountExact)) {
                    const parked = await this._parkForManualReview(withdrawal, 'INSUFFICIENT_POOL_LIQUIDITY', {
                        amount,
                        poolBalance: poolBalanceNow.toFixed(2),
                        poolBalanceExact: poolBalanceNow.toFixed(8),
                        threshold,
                        message: `Fiat pool ($${poolBalanceNow.toFixed(2)}) below threshold ($${threshold}) or insufficient for $${amount}`
                    });
                    if (parked) results.flaggedManualReview.push({ id: withdrawal.id, reason: 'INSUFFICIENT_POOL_LIQUIDITY', amount, poolBalance: poolBalanceNow.toNumber(), poolBalanceExact: poolBalanceNow.toFixed(8) });
                    continue;
                }
            }

            // Claim the withdrawal before any provider I/O. Multiple worker
            // instances may read the same PENDING row; only one can transition
            // it to PROCESSING. If the process dies after this point, the
            // reconciliation worker can safely resume from PROCESSING using the
            // canonical provider reference.
            // §WP-H CLAIM SERIALISATION. The batch-level authority read above is
            // an optimisation, not the authorisation for this row: the regime
            // that governs the durable claim is re-read INSIDE the transaction
            // that makes the claim, holding the same shared advisory lock the
            // activation path takes exclusively. Provider I/O stays outside.
            let claimOutcome;
            try {
                claimOutcome = await this.prisma.$transaction(async (tx) => {
                    // ── THE CLAIM TRANSACTION MAKES THE AUTHORISATION DECISION ──
                    // The preflight scan above is an optimisation. Everything that
                    // authorises provider I/O is decided here, on this transaction's
                    // own reads, under the canonical shared authority lock that the
                    // activation path takes exclusively. A regime or reservation that
                    // changed after the scan cannot leak into the dispatch.
                    await authorityState.lockAuthorityShared(tx);
                    // Tri-state: UNKNOWN throws AUTHORITY_STATE_UNAVAILABLE, which the
                    // caller turns into "park nothing, dispatch nothing".
                    const mode = await fiatLiquidityActivation.readMode(tx);

                    const fresh = await tx.withdrawal.findUnique({
                        where: { id: withdrawal.id },
                        select: {
                            id: true, status: true, amount: true, destination: true,
                            network: true, userId: true, settlementCurrency: true, createdAt: true,
                        },
                    });
                    if (!fresh || !['PENDING', 'APPROVED'].includes(fresh.status)) {
                        return { claimed: false, reason: 'WITHDRAWAL_ALREADY_CLAIMED' };
                    }

                    // (4)(5) Re-resolve the canonical linked transaction and the
                    // EXACT reservation on this snapshot. The preflight objects are
                    // never used to authorise money.
                    const freshCanonical = await this._findCanonicalTransaction(fresh, tx);
                    if (!freshCanonical.row) {
                        const reason = freshCanonical.claimLost
                            ? 'ORPHAN_ADOPTION_CLAIM_LOST'
                            : freshCanonical.ambiguous
                                ? 'AMBIGUOUS_TRANSACTION_REFERENCE'
                                : 'MISSING_TRANSACTION_REFERENCE';
                        const parkedNow = await this._parkWithinTransaction(tx, fresh.id, reason, { canonicalResolution: reason });
                        return { claimed: false, parkReason: reason, parked: parkedNow };
                    }
                    const freshReferenceId = String(freshCanonical.row.txHash);
                    const freshReservation = await tx.fiatLiquidityReservation.findUnique({
                        where: { reference: freshReferenceId },
                    });

                    // (8) AUTHORITY ACTIVE + NO VALID GHS RESERVATION ⇒ NEVER legacy-dispatch.
                    // This is the race the preflight scan could not see: the regime
                    // flipped to ACTIVE after the scan read it as legacy. Paying this
                    // row through the legacy pool would spend USDC-derived value for a
                    // payout the authority regime has not reserved.
                    if (mode.active && !freshReservation) {
                        const parkedNow = await this._parkWithinTransaction(tx, fresh.id, 'AUTHORITY_ACTIVE_WITHOUT_RESERVATION', {
                            referenceId: freshReferenceId,
                            canonicalTransactionId: String(freshCanonical.row.id),
                            authorityMode: 'ACTIVE',
                            message: 'Authority became active after the preflight scan; a row without a GHS reservation must not be dispatched through the legacy pool.',
                        });
                        return { claimed: false, parkReason: 'AUTHORITY_ACTIVE_WITHOUT_RESERVATION', parked: parkedNow };
                    }

                    if (freshReservation) {
                        // (9) The reservation must be internally valid before it
                        // authorises anything, and its ORIGINAL reserved GHS is the
                        // amount paid — never a later FX rate.
                        let reservedExact = null;
                        try {
                            reservedExact = new Prisma.Decimal(String(freshReservation.amountGhs));
                        } catch (_) {
                            reservedExact = null;
                        }
                        const reservationInvalid = !freshReservation.reference
                            || String(freshReservation.reference) !== freshReferenceId
                            || !reservedExact
                            || !reservedExact.isFinite()
                            || reservedExact.lessThanOrEqualTo(0);
                        if (reservationInvalid) {
                            const parkedNow = await this._parkWithinTransaction(tx, fresh.id, 'AUTHORITY_RESERVATION_INVALID', {
                                referenceId: freshReferenceId,
                                reservationId: freshReservation.id,
                                reservedAmountGhs: freshReservation.amountGhs == null ? null : String(freshReservation.amountGhs),
                            });
                            return { claimed: false, parkReason: 'AUTHORITY_RESERVATION_INVALID', parked: parkedNow };
                        }
                    }

                    // (11) single-winner claim, in the same commit as the decision.
                    const claim = await tx.withdrawal.updateMany({
                        where: { id: fresh.id, status: { in: ['PENDING', 'APPROVED'] } },
                        data: { status: 'PROCESSING' },
                    });
                    if (claim.count !== 1) {
                        return { claimed: false, reason: 'WITHDRAWAL_ALREADY_CLAIMED' };
                    }

                    // (12) immutable dispatch descriptor: everything downstream
                    // (provider call, IN_TRANSIT, gauges) is driven by THIS, not by
                    // the preflight objects.
                    const regime = freshReservation ? 'AUTHORITY' : 'LEGACY';
                    const amountGhsExact = freshReservation
                        ? new Prisma.Decimal(String(freshReservation.amountGhs))
                            .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
                        : new Prisma.Decimal(String(fresh.amount))
                            .times(liveRateExact)
                            .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

                    return {
                        claimed: true,
                        descriptor: {
                            regime,
                            authorityMode: mode.active ? 'ACTIVE' : 'INACTIVE',
                            referenceId: freshReferenceId,
                            canonicalTransactionId: String(freshCanonical.row.id),
                            destination: fresh.destination,
                            network: fresh.network || 'MTN',
                            amountGhsExact,
                            reservation: freshReservation
                                ? {
                                    id: freshReservation.id,
                                    reference: freshReservation.reference,
                                    amountGhs: freshReservation.amountGhs,
                                }
                                : null,
                        },
                    };
                });
            } catch (claimErr) {
                if (PayoutBatchWorker._isAuthorityUnknown(claimErr)) {
                    // UNKNOWN: claim nothing, create no provider identity.
                    results.errors.push({ id: withdrawal.id, reason: claimErr.code });
                    results.parked = true;
                    results.parkedReason = results.parkedReason || claimErr.code;
                    continue;
                }
                throw claimErr;
            }
            if (!claimOutcome.claimed) {
                if (claimOutcome.parkReason) {
                    // Refused BY THE CLAIM TRANSACTION. `parked` is false only when a
                    // concurrent worker or an admin already moved the row, in which
                    // case the evidence rolled back with the losing CAS.
                    if (claimOutcome.parked) {
                        results.flaggedManualReview.push({ id: withdrawal.id, reason: claimOutcome.parkReason, amount });
                        if (this.notificationService) {
                            // Same contract as _flagForManualReview: `body`, not
                            // `message` (a missing body means no row ever persists).
                            await this.notificationService.sendNotification({
                                userId: withdrawal.userId,
                                title: 'Withdrawal Under Review',
                                body: 'Your withdrawal is being reviewed by our team. This usually takes less than 24 hours.',
                                category: 'GENERAL',
                                actionPayload: {
                                    action: 'WITHDRAWAL_STATUS',
                                    type: 'WITHDRAWAL_REVIEW',
                                    withdrawalId: String(withdrawal.id),
                                    status: 'NEEDS_MANUAL_REVIEW'
                                }
                            }).catch(() => {});
                        }
                        logger.info(`[payoutBatchWorker] flagged withdrawal #${withdrawal.id} → NEEDS_MANUAL_REVIEW (${claimOutcome.parkReason})`);
                    } else {
                        results.errors.push({ id: withdrawal.id, reason: `${claimOutcome.parkReason}:ROW_OWNED_BY_CONCURRENT_TRANSITION` });
                    }
                    continue;
                }
                results.errors.push({ id: withdrawal.id, reason: claimOutcome.reason || 'WITHDRAWAL_ALREADY_CLAIMED' });
                continue;
            }

            // ── THE COMMIT IS THE AUTHORISATION ────────────────────────────────
            // Adopt the descriptor's regime, reference and reservation. The
            // preflight values above are never consulted again, so a regime flip or
            // a cancelled reservation between scan and commit cannot reach the wire.
            referenceId = claimOutcome.descriptor.referenceId;
            authorityRecorded = claimOutcome.descriptor.regime === 'AUTHORITY';
            reservation = claimOutcome.descriptor.reservation;

            try {
                // §P.5-D EXACT RESERVED AMOUNT: for an authority-recorded
                // withdrawal the provider is paid EXACTLY what
                // processFiatWithdrawal durably reserved at creation time —
                // the current live rate must NEVER mutate the GHS amount of
                // an existing reservation. Only genuine legacy rows convert
                // USDC → GHS at the current live rate, as they always did.
                // §r42.2 EXACT PROVIDER AMOUNT. Both branches produce an exact
                // 2-dp GHS DECIMAL and hand the provider a 2-dp STRING — the
                // amount is never turned back into a JS double on its way out.
                // Rounding is ROUND_HALF_UP on the decimal value, which is the
                // intent the old binary toFixed(2) was approximating.
                // Computed INSIDE the claim transaction from the fresh rows: an
                // authority reservation keeps the GHS it durably reserved (never a
                // later FX rate), a legacy row converts as it always did.
                const amountGhsExact = claimOutcome.descriptor.amountGhsExact;
                const amountGhs = amountGhsExact.toFixed(2);

                const dispatchResult = await this.mtn.initiateTransfer({
                    referenceId,
                    amountGhs,
                    recipientPhone,
                    network: withdrawal.network || 'MTN',
                    externalId: `auto_payout_${withdrawal.id}`,
                    payerMessage: 'Azaman withdrawal',
                    payeeNote: `Payout #${withdrawal.id} (${withdrawal.network || 'MTN'})`
                });

                // §P.5-D OUTBOUND EVIDENCE + dispatch claim. The provider has
                // ACCEPTED the payout — cash is already moving. If the durable
                // evidence or the IN_TRANSIT claim fails here, the money CANNOT
                // be recalled by silently swallowing the failure, and it also
                // must NOT be auto-refunded (the provider will still pay it out
                // — a refund would double-spend). The withdrawal is flagged for
                // manual review with the failure retained as an exception row;
                // the reservation stays RESERVED (funds held, not spendable).
                // r15 follow-up (audit P0): the ACTUAL provider that accepted
                // this payout (dispatchResult._provider — the PaymentFailover
                // tag, e.g. 'mtn' after a moolre → mtn failover) is persisted
                // durably into the canonical TransactionHistory metadata
                // (payoutProvider) so the reconciliation worker queries the
                // OWNER rail only, and the evidence records name the real
                // provider, never a hardcoded rail.
                // r15 hardening (audit P0, 2026-09-20): derive the ACTUAL
                // accepting provider's identity from dispatch facts ONLY —
                // never a hardcoded rail fallback. The failover tag is the
                // authority; the accepting adapter's own self-identification
                // (dispatchResult.provider — both adapters report it) is the
                // direct-adapter identity. NO identity at all is FAIL-CLOSED.
                const actualProviderTag = dispatchResult?._provider || null;
                const tagCanonicalName = actualProviderTag ? canonicalProviderName(actualProviderTag) : null;
                const actualProviderName = tagCanonicalName
                    || (dispatchResult?.provider ? String(dispatchResult.provider).toUpperCase() : null);

                if (!actualProviderName) {
                    logger.error({ referenceId, withdrawalId: withdrawal.id },
                        '[payoutBatchWorker] CRITICAL: accepted dispatch carries NO provider identity — parking, never guessing a rail');
                    await this._flagForManualReview(withdrawal, 'DISPATCH_IDENTITY_UNKNOWN', {
                        amount, referenceId, dispatched: true,
                        message: 'accepted dispatch carries no provider identity — manual review required.'
                    });
                    results.errors.push({ id: withdrawal.id, reason: 'DISPATCH_IDENTITY_UNKNOWN', referenceId });
                    continue;
                }

                if (tagCanonicalName && dispatchResult?.provider
                        && String(dispatchResult.provider).toUpperCase() !== tagCanonicalName) {
                    logger.error({ referenceId, withdrawalId: withdrawal.id, tagCanonicalName, selfIdentified: dispatchResult.provider },
                        '[payoutBatchWorker] CRITICAL: dispatch identity contradiction — parking, never guessing a rail');
                    await this._flagForManualReview(withdrawal, 'DISPATCH_IDENTITY_CONTRADICTION', {
                        amount, referenceId, dispatched: true,
                        failoverTag: actualProviderTag,
                        tagCanonicalName,
                        selfIdentifiedProvider: dispatchResult?.provider ? String(dispatchResult.provider) : null,
                        message: 'dispatch identity contradiction — manual review required.'
                    });
                    results.errors.push({ id: withdrawal.id, reason: 'DISPATCH_IDENTITY_CONTRADICTION', referenceId });
                    continue;
                }

                // r15 hardening (audit P0, 2026-09-20): ORDERED post-dispatch
                // bookkeeping. The durable dispatch observation is written
                // FIRST — it is the fallback authority reconciliation uses to
                // recover the owner when the canonical ownership write fails
                // after the provider already accepted the money.
                try {
                    await fiatLiquidity.recordProviderEvent(this.prisma, {
                        provider: actualProviderName,
                        rail: 'MOMO',
                        direction: 'OUTBOUND',
                        status: String(dispatchResult?.status || 'DISPATCH_ACCEPTED'),
                        providerRef: dispatchResult?.data?.reference || dispatchResult?.providerRef || null,
                        dedupKey: `event:payout-dispatch:${actualProviderName}:${referenceId}`,
                        amountGhs,
                        relatedReference: referenceId,
                        raw: { externalId: `auto_payout_${withdrawal.id}`, recipientPhone, network: withdrawal.network || 'MTN', actualProvider: actualProviderTag },
                    });
                } catch (evidenceErr) {
                    // The dispatch observation IS the fallback owner
                    // authority; its failure leaves no durable owner
                    // knowledge. Park for manual review — the payout is in
                    // flight, so NEVER auto-refund.
                    logger.error({ err: evidenceErr, referenceId },
                        '[payoutBatchWorker] §P.5-D post-dispatch dispatch evidence failed — flagging for manual review (NO auto-refund after a real dispatch)');
                    await this._flagForManualReview(withdrawal, 'POST_DISPATCH_BOOKKEEPING_FAILED', {
                        amount,
                        referenceId,
                        stage: 'DISPATCH_EVIDENCE',
                        provider: actualProviderName,
                        error: evidenceErr.message
                    });
                    results.errors.push({ id: withdrawal.id, reason: 'POST_DISPATCH_BOOKKEEPING_FAILED', referenceId });
                    continue;
                }

                if (actualProviderTag) {
                    try {
                        await persistPayoutOwnership(this.prisma, {
                            reference: referenceId,
                            failoverTag: actualProviderTag,
                            intendedProvider: 'MOOLRE_DISBURSEMENT',
                            providerRef: dispatchResult?.data?.reference || dispatchResult?.providerRef || null,
                        });
                    } catch (ownershipErr) {
                        // The canonical ownership write failed AFTER the
                        // provider accepted. The dispatch observation above
                        // durably names the owner, so reconciliation recovers
                        // the identity from evidence and the payout stays
                        // protected. Keep the withdrawal scannable (NO
                        // NEEDS_MANUAL_REVIEW flag — that would strand it
                        // from auto-recovery); record the failure loudly as
                        // a durable exception row instead.
                        logger.error({ err: ownershipErr, referenceId, code: ownershipErr.code },
                            '[payoutBatchWorker] canonical payout ownership write failed after dispatch acceptance — evidence retains the owner, NOT flagging out of auto-recovery');
                        try {
                            await recordReconciliationException(this.prisma, {
                                entityType: 'WITHDRAWAL',
                                entityId: String(withdrawal.id),
                                reference: referenceId,
                                reason: 'POST_DISPATCH_OWNERSHIP_WRITE_FAILED',
                                details: {
                                    provider: actualProviderName,
                                    failoverTag: actualProviderTag,
                                    code: ownershipErr.code || null,
                                    error: ownershipErr.message,
                                },
                            });
                        } catch (excErr) {
                            logger.error({ err: excErr, referenceId },
                                '[payoutBatchWorker] failed to record the ownership-write-failure exception');
                        }
                    }
                }

                try {
                    await fiatLiquidity.inTransitIfRecorded(this.prisma, {
                        reference: referenceId,
                        providerRef: dispatchResult?.data?.reference || dispatchResult?.providerRef || null,
                    });
                } catch (inTransitErr) {
                    logger.error({ err: inTransitErr, referenceId },
                        '[payoutBatchWorker] §P.5-D post-dispatch IN_TRANSIT transition failed — flagging for manual review (NO auto-refund after a real dispatch)');
                    await this._flagForManualReview(withdrawal, 'POST_DISPATCH_BOOKKEEPING_FAILED', {
                        amount,
                        referenceId,
                        stage: 'IN_TRANSIT',
                        provider: actualProviderName,
                        error: inTransitErr.message
                    });
                    results.errors.push({ id: withdrawal.id, reason: 'POST_DISPATCH_BOOKKEEPING_FAILED', referenceId });
                    continue;
                }

                // Track remaining liquidity in the row's regime unit.
                // Authority-recorded rows: NO gauge decrement — the GHS was
                // already removed from availableGhs at reservation time and
                // IN_TRANSIT moves reservedGhs → inTransitGhs without
                // touching availableGhs. Legacy rows keep the historical
                // USDC pool projection gauge.
                if (!authorityRecorded) {
                    // The gauge is USDC only because the branch above refused
                    // every legacy row once the projection became GHS.
                    if (!(await ensureAuthorityMode())) runningPoolBalance = runningPoolBalance.minus(amountExact);
                }

                results.processed.push({
                    id: withdrawal.id,
                    amount,
                    amountGhs,
                    referenceId,
                    network: withdrawal.network || 'MTN',
                    mtnStatus: dispatchResult.status,
                    provider: actualProviderName,
                    providerFailoverTag: actualProviderTag
                });

                logger.info(`[PayoutBatchWorker] dispatched withdrawal #${withdrawal.id}: $${amount} → GHS ${amountGhs} (network: ${withdrawal.network || 'MTN'}, ref: ${referenceId})`);
            } catch (dispatchErr) {
                logger.error(`[PayoutBatchWorker] provider dispatch failed for withdrawal #${withdrawal.id}:`, dispatchErr.message);

                // P0 unknown-outcome semantics: once PENDING -> PROCESSING is
                // claimed and provider I/O has begun, a thrown error is NOT
                // automatically a rejection. The request may already have
                // reached MTN (client timeout after transmission, connection
                // reset, ambiguous 5xx gateway response). Only errors the
                // adapter classifies as NOT_DISPATCHED (provider provably
                // never invoked) or DEFINITIVE_REJECTION (provider explicitly
                // refused) are safe to move out of the pipeline — anything
                // else, including UNCLASSIFIED errors from other adapters, is
                // conservatively UNKNOWN and must stay in PROCESSING, the
                // durable "provider outcome unresolved" state the
                // WithdrawalReconciliationWorker scans (PENDING+PROCESSING)
                // and settles or reverses by polling getTransferStatus(ref).
                // Blindly flagging NEEDS_MANUAL_REVIEW here would strand an
                // ambiguous live payout outside normal reconciliation.
                const outcome = dispatchErr && dispatchErr.providerOutcome;
                if (outcome === 'NOT_DISPATCHED' || outcome === 'DEFINITIVE_REJECTION') {
                    await this._flagForManualReview(withdrawal, 'DISBURSEMENT_DISPATCH_FAILED', {
                        amount,
                        error: dispatchErr.message,
                        providerOutcome: outcome,
                        message: `Disbursement dispatch failed: ${dispatchErr.message}`
                    }, 'DISPATCH_FAILED_PROVEN');
                    results.flaggedManualReview.push({ id: withdrawal.id, reason: 'DISBURSEMENT_DISPATCH_FAILED', amount, error: dispatchErr.message });
                    continue;
                }

                // UNKNOWN provider outcome — leave the withdrawal in PROCESSING
                // (already claimed above) for the reconciliation worker. The
                // batch legacy pool gauge treats the funds as in flight, same
                // as a successful dispatch, so the rest of the batch cannot
                // over-dispatch the remaining pool headroom. Authority-
                // recorded rows have no batch gauge to decrement.
                if (!authorityRecorded) {
                    // The gauge is USDC only because the branch above refused
                    // every legacy row once the projection became GHS.
                    // Same invariant as the site above: never subtract a USDC amount
            // from a gauge that holds GHS.
            if (!(await ensureAuthorityMode())) runningPoolBalance = runningPoolBalance.minus(amountExact);
                }
                results.unknownOutcome.push({
                    id: withdrawal.id,
                    amount,
                    reason: 'DISBURSEMENT_OUTCOME_UNKNOWN',
                    providerOutcome: outcome || 'UNKNOWN_OUTCOME',
                    error: dispatchErr.message
                });
            }
        }

        const summary = {
            success: true,
            message: `Batch complete: ${results.processed.length} dispatched, ${results.flaggedManualReview.length} flagged for review, ${results.unknownOutcome.length} pending provider reconciliation.`,
            processed: results.processed.length,
            flagged: results.flaggedManualReview.length,
            unknownOutcome: results.unknownOutcome.length,
            // poolBalance is the LEGACY SystemFiatPool projection gauge
            // (USDC), null when no legacy row was processed. It is NOT
            // authoritative GHS liquidity — under §P.5-D the authority
            // figure lives in FiatLiquidityState and is never projected
            // here.
            poolBalance: runningPoolBalance == null ? null : runningPoolBalance.toNumber(),
            details: isManualTrigger ? results : undefined
        };

        if (results.flaggedManualReview.length > 0) {
            this._alertAdmins({
                type: 'PAYOUTS_NEED_MANUAL_REVIEW',
                count: results.flaggedManualReview.length,
                items: results.flaggedManualReview,
                timestamp: new Date().toISOString()
            });
        }

        // Observability for ambiguous dispatches: the funds may be in flight
        // at the provider. The withdrawal stays PROCESSING and reconciliation
        // owns the outcome — this alert only tells admins a payout is being
        // reconciled, it does NOT request manual state changes.
        if (results.unknownOutcome.length > 0) {
            this._alertAdmins({
                type: 'PAYOUTS_PENDING_PROVIDER_RECONCILIATION',
                count: results.unknownOutcome.length,
                items: results.unknownOutcome,
                timestamp: new Date().toISOString()
            });
        }

        return summary;
    }

    // An operational alert to the admins' room. It is sent after the batch's
    // money work is done and recorded, so it must never be able to fail the
    // run: without a socket server that can address a room it is logged
    // instead, and a delivery error is logged, never thrown.
    _alertAdmins(alert) {
        const io = this.io;
        if (!io || typeof io.to !== 'function') {
            logger.warn({ alert: alert.type, count: alert.count }, '[PayoutBatch] admin alert not sent: no socket room available');
            return;
        }
        try {
            io.to('admin_ops_room').emit('admin_alert', alert);
        } catch (err) {
            logger.error({ err, alert: alert.type }, '[PayoutBatch] admin alert could not be sent');
        }
    }

    // §r41 — AUTHORITATIVE PARKING CLAIM (final-audit: stale manual-review
    // writer). Parking a withdrawal for manual review is a CONDITIONAL claim
    // on the withdrawal row, never an unconditional write: the scan that
    // selected the row is a stale snapshot, and a second worker may have
    // claimed the row PROCESSING (or a terminal state may have committed)
    // since. Terminal states are NEVER stale-overwritten — the claim simply
    // loses and does nothing (the row's real owner keeps authority).
    //
    // P0 (NEEDS_MANUAL_REVIEW dead-end) — DURABLE PHASE EVIDENCE, FAIL-CLOSED:
    // the parking reason and phase are recorded as an OPEN
    // ReconciliationException BEFORE the status claim. A parked row without
    // this evidence is unresolvable: the operator cannot prove whether
    // provider dispatch occurred (provably-not-dispatched rows may be
    // refunded/resumed; rows where the provider may have paid may only be
    // escalated to the reconciliation authority). If the evidence write
    // fails the row is NOT parked — a PENDING/APPROVED row stays scannable
    // by this worker and a PROCESSING row stays owned by the
    // reconciliation worker, so an existing authority always keeps it.
    // Returns true when the flag landed.
    async _claimForManualReview(withdrawal, reason, metadata = {}, claimableStatuses, phase = 'PRE_DISPATCH') {
        // §WP-H D2 — EVIDENCE AND STATUS ARE ONE DECISION.
        // The exception row and the status CAS used to be two independent
        // operations: evidence could commit against a row another worker then
        // dispatched, and a losing CAS left the evidence behind pointing at a
        // park that never happened. They now run in ONE transaction under the
        // shared authority lock, so a losing CAS rolls its evidence back and a
        // parking decision cannot race an activation. No provider I/O here.
        let claimed = false;
        try {
            claimed = await this.prisma.$transaction(async (tx) => {
                await authorityState.lockAuthorityShared(tx);
                await recordReconciliationException(tx, {
                    entityType: 'WITHDRAWAL',
                    entityId: String(withdrawal.id),
                    reference: metadata.referenceId || null,
                    reason,
                    details: { ...metadata, phase, claimedFrom: claimableStatuses },
                });
                const claim = await tx.withdrawal.updateMany({
                    where: { id: withdrawal.id, status: { in: claimableStatuses } },
                    data: { status: 'NEEDS_MANUAL_REVIEW' }
                });
                // A stale scan must never overwrite PROCESSING or a terminal
                // state: count 0 rolls the evidence write back with it.
                return claim.count === 1;
            });
        } catch (evidenceErr) {
            logger.error({ err: evidenceErr, reason, withdrawalId: withdrawal.id },
                '[payoutBatchWorker] parking evidence/claim transaction failed — NOT parking; the existing status authority keeps the row');
            return false;
        }

        if (!claimed) {
            const current = await this.prisma.withdrawal.findUnique({
                where: { id: withdrawal.id },
                select: { status: true }
            }).catch(() => null);
            logger.info(
                `[payoutBatchWorker] skip flag #${withdrawal.id} (${reason}) — row is ` +
                `${current ? current.status : 'GONE'}, not ${claimableStatuses.join('/')} ` +
                `(a concurrent worker or terminal state owns it — stale scan does nothing)`
            );
            return false;
        }

        if (this.notificationService) {
            // The service signature takes `body`, not `message`: the old call
            // passed `message`, leaving `body` undefined, so the Notification
            // create always failed (required column) and the catch swallowed it.
            // The user was never told their withdrawal went to manual review.
            // The canonical WITHDRAWAL_STATUS action/keys (see adminController)
            // carry the event; `type` rides inside actionPayload.
            await this.notificationService.sendNotification({
                userId: withdrawal.userId,
                title: 'Withdrawal Under Review',
                body: 'Your withdrawal is being reviewed by our team. This usually takes less than 24 hours.',
                category: 'GENERAL',
                actionPayload: {
                    action: 'WITHDRAWAL_STATUS',
                    type: 'WITHDRAWAL_REVIEW',
                    withdrawalId: String(withdrawal.id),
                    status: 'NEEDS_MANUAL_REVIEW'
                }
            }).catch(() => {});
        }

        logger.info(`[payoutBatchWorker] flagged withdrawal #${withdrawal.id} → NEEDS_MANUAL_REVIEW (${reason})`);
        return true;
    }

    // PRE-DISPATCH eligibility parking — PENDING/APPROVED only. The row was
    // selected from the PENDING/APPROVED scan; if another worker already
    // claimed it PROCESSING,
    // or it reached any other state, this parking does NOTHING (no
    // notification either — the user's withdrawal is being handled by its
    // real owner, and a stale reviewer must not tell them otherwise).
    /**
     * §WP-H AUTHORITY AUTHORISATION — park INSIDE the caller's transaction.
     *
     * The claim transaction must be able to refuse a row and durably park it in
     * the SAME commit that would otherwise have released it for dispatch. A park
     * that ran in a second transaction could lose to a concurrent worker that
     * claims the row in between, leaving evidence for a park that never happened
     * (or a park whose evidence vanished). Evidence and the conditional status
     * transition therefore travel together, under the authority lock the caller
     * already holds. No provider I/O, no notification inside the transaction.
     */
    async _parkWithinTransaction(tx, withdrawalId, reason, metadata = {}, claimableStatuses = ['PENDING', 'APPROVED']) {
        await recordReconciliationException(tx, {
            entityType: 'WITHDRAWAL',
            entityId: String(withdrawalId),
            reference: metadata.referenceId || null,
            reason,
            details: { ...metadata, phase: 'PRE_DISPATCH', claimedFrom: claimableStatuses, authoritativeClaimTransaction: true },
        });
        const claim = await tx.withdrawal.updateMany({
            where: { id: withdrawalId, status: { in: claimableStatuses } },
            data: { status: 'NEEDS_MANUAL_REVIEW' },
        });
        return claim.count === 1;
    }

    async _parkForManualReview(withdrawal, reason, metadata = {}) {
        // PENDING and APPROVED are both pre-dispatch states (the dispatch
        // claim is the only writer of PROCESSING before provider I/O), so an
        // APPROVED row failing an eligibility gate parks with the same
        // provably-not-dispatched phase evidence.
        return this._claimForManualReview(withdrawal, reason, metadata, ['PENDING', 'APPROVED'], 'PRE_DISPATCH');
    }

    // POST-DISPATCH exception parking — PROCESSING → NEEDS_MANUAL_REVIEW
    // stays intentionally allowed: the claim was won, provider I/O ran, and
    // a post-dispatch failure must park the row for humans. Terminal states
    // (COMPLETED/FAILED/...) can never be stale-overwritten by this path.
    async _flagForManualReview(withdrawal, reason, metadata = {}, phase = 'POST_ACCEPT') {
        return this._claimForManualReview(withdrawal, reason, metadata, ['PROCESSING'], phase);
    }

    async _getSettings() {
        try {
            return await this.prisma.globalSettings.findUnique({ where: { id: 1 } });
        } catch (err) {
            logger.error({ err: err }, '[PayoutBatchWorker] failed to read GlobalSettings');
            return null;
        }
    }
}

module.exports = PayoutBatchWorker;
