// controllers/withdrawalController.js
// =============================================================================
// AZAMAN V2 — WITHDRAWAL CONTROLLER
// Delegates all business logic to finance.service.js.
// V2 FIX: All SystemLedger references replaced with the correct V2 singleton
// models: SystemProfitFees and SystemFiatPool.
//
// Phase A (May 2026) — Money correctness pass
//   • fiatWithdrawal now actually invokes the MTN MoMo disbursement service
//     after the ACID ledger commit. On gateway rejection the entire ledger
//     mutation is unwound via financeService.reverseFiatWithdrawal.
//   • cryptoWithdrawal now hard-fails the user request when the Tatum
//     broadcast call rejects, instead of debiting the user and pretending
//     the on-chain transfer succeeded.
// =============================================================================

const logger = require('../src/config/logger');
const fraudService = require('../services/fraudDetectionService');
const payoutRiskGate = require('../src/services/payoutRiskGate');
const ledger = require('../services/ledgerService'); // §P.4 authoritative ledger (shadow journalIntegration no longer used on this path)
const restrictedObligations = require('../services/restrictedObligationService');
const financeService          = require('../services/finance.service');
const { runDoubleCheck }      = require('../utils/securityCheck');
const fiatLiquidity           = require('../src/services/fiatLiquidityService'); // §P.5-D
const { canonicalProviderName, persistPayoutOwnership } = require('../services/payoutProviderOwnership');
const { recordReconciliationExceptionLoud } = require('../services/reconciliationExceptionService');
const axios                   = require('axios');
const { randomUUID }          = require('crypto');
const { audit }               = require('../utils/audit');
const { FEE_DISCOUNT_TIERS } = require('../services/azmSpendService');
const { Prisma } = require('@prisma/client');
const savedBankBeneficiaryService = require('../src/services/savedBankBeneficiaryService');

const POLYGON_GAS_FEE_MATIC   = 0.05;  // V2 Blueprint: 100% of network gas is borne by user
const FIAT_POOL_ALERT_THRESH  = financeService.FIAT_POOL_ALERT_THRESH;

// Phase L2: Large-withdrawal SMS threshold (USDC). Withdrawals at or above
// this amount trigger a fire-and-forget SMS confirmation to verified phones.
const SMS_LARGE_WITHDRAWAL_THRESHOLD = parseFloat(
    process.env.SMS_LARGE_WITHDRAWAL_THRESHOLD || '100'
);

// =============================================================================
// POST /api/withdraw/fiat   (CANONICAL — the /api/finance/withdraw/fiat alias
// in routes/financeRoutes.js routes here too, with the same authority)
// Authenticated user requests a fiat withdrawal.
//
// r42 WAVE-2 RESPONSE/ECONOMIC BOUNDARY CONTRACT:
//   • The FinancialOperation claim commits INSIDE the reservation transaction
//     (debit + fee economics + liquidity reservation + TransactionHistory +
//     Withdrawal mirror + ledger reservation + restricted obligation + claim,
//     all atomic). Its stored response is the deterministic ACCEPTED / PENDING
//     fact set — true BEFORE any provider I/O; it never claims dispatch or
//     settlement.
//   • The HTTP response (202 Accepted) is sent AT the commit boundary and is
//     byte-identical to what a same-key replay returns. The client tracks the
//     final settlement state through the Withdrawal/reconciliation state
//     machine (GET /api/withdraw/status/:reference, withdrawal_progress
//     socket events, settlement webhooks).
//   • Provider dispatch runs AFTER the response, res-silently: outcomes
//     (definitive reversal, ambiguous parking, IN_TRANSIT bookkeeping) are
//     durable state, never HTTP statuses.
//
// Flow:
//   1. financeService.processFiatWithdrawal — debits the user, captures the
//      arbitrage spread, splits the exit fee, debits SystemFiatPool, writes
//      a TransactionHistory row stamped with `reference` (UUID v4 used as
//      the Moolre transfer idempotency key).
//   2. DB dispatch claim — the Withdrawal mirror atomically moves
//      PENDING -> DISPATCHING. This conditional transition is the single
//      authority that decides between admin rejection and dispatch:
//      both paths claim the same PENDING row, the database serializes
//      them, and the loser NEVER touches the provider or the money.
//   3. payoutDispatcher.initiateTransfer (Moolre, the only current fiat
//      provider) — dispatches the GHS payout to the user's MoMo wallet using
//      the same `reference` plus the selected destination network (MTN /
//      TELECEL / AIRTELTIGO channels under Moolre). Settlement is async;
//      the Moolre settlement webhook arrives later.
//   4. On synchronous rejection from Moolre, financeService.reverseFiatWithdrawal
//      atomically refunds the user, unwinds SystemMasterCrypto / SystemFiatPool,
//      and marks the TransactionHistory row FAILED.
//
// r16b P0-A topology note: the dispatcher resolved below is Moolre-only
// (PaymentFailoverService production registry). MTN/Telecel/AirtelTigo are
// destination networks under Moolre, passed as `network` data — never as
// provider choices.
// =============================================================================
exports.fiatWithdrawal = async (req, res) => {
    const prisma                  = req.app.get('prisma');
    const io                      = req.app.get('socketio');
    const emitBalanceUpdate       = req.app.get('emitBalanceUpdate');
    const paymentFailoverService  = req.app.get("paymentFailoverService");
    // r16b P0-A: Moolre is the ONLY production fiat provider — this is the
    // canonical Moolre-backed payout dispatcher (the historical
    // `mtnDisbursementService` app key deliberately aliases the Moolre
    // instance in baseServices). Network selection is destination data
    // under Moolre, not a provider choice.
    const payoutDispatcher = paymentFailoverService || req.app.get("mtnDisbursementService"); // failover-aware
    const emailService            = req.app.get('emailService');
    const smsService              = req.app.get('smsService');

    try {
        const { amount, payoutMethod, recipientPhone, destination, savedAccountId } = req.body;
        const userId = req.user.id;

        // ── Saved MoMo account verification (r42 WAVE-2, ported from the old
        // /finance/withdraw/fiat surface this canonical controller replaced).
        // If the client passes a savedAccountId (the saved-momo account the
        // user selected as the payout destination), verify it belongs to the
        // user AND that isVerified === true before proceeding with the payout.
        // This prevents withdrawals to unverified / name-not-resolved numbers.
        if (savedAccountId) {
            const savedAccount = await prisma.savedMomoAccount.findUnique({
                where: { id: savedAccountId },
            });
            if (!savedAccount || savedAccount.userId !== userId) {
                res.locals.financialClaimRelease = true; // pre-economics guard
                return res.status(404).json({
                    success: false,
                    message: 'Saved payout account not found.'
                });
            }
            if (!savedAccount.isVerified) {
                res.locals.financialClaimRelease = true; // pre-economics guard
                return res.status(400).json({
                    success: false,
                    code: 'ACCOUNT_NOT_VERIFIED',
                    message: 'This payout account has not been verified. Please verify the number before withdrawing.'
                });
            }
        }

        // r16b P0-A: the destination MoMo network is DATA under the single
        // Moolre provider contract — never a provider choice. VODAFONE is a
        // legacy compatibility alias for Telecel; Moolre's NETWORK_TO_CHANNEL
        // mapping (MTN=1, TELECEL=6, AIRTELTIGO=7) remains the authority.
        let networkChoice = (req.body.network || 'MTN').toString().toUpperCase();
        if (!['MTN', 'TELECEL', 'VODAFONE', 'AIRTELTIGO'].includes(networkChoice)) {
            res.locals.financialClaimRelease = true; // pre-economics guard
            return res.status(400).json({
                success: false,
                message: 'network must be one of: MTN, TELECEL, or AIRTELTIGO.'
            });
        }
        if (networkChoice === 'VODAFONE') networkChoice = 'TELECEL';

        if (!amount || Number(amount) <= 0) {
            res.locals.financialClaimRelease = true; // pre-economics guard
            return res.status(400).json({ success: false, message: 'Invalid withdrawal amount.' });
        }

        // Fraud detection check
        const accountAgeMs = Date.now() - new Date(req.user.createdAt || req.user.created_at || Date.now()).getTime();
        const accountAgeHours = accountAgeMs / (1000 * 60 * 60);
        const fraudResult = await fraudService.evaluate({
            userId: req.user.id,
            type: 'WITHDRAWAL',
            amount: parseFloat(amount),
            accountAgeHours,
        });
        if (!fraudResult.allowed) {
            logger.warn({ userId: req.user.id, rules: fraudResult.triggeredRules }, '[fiatWithdrawal] Blocked by fraud detection');
            res.locals.financialClaimRelease = true; // pre-economics guard
            return res.status(403).json({
                success: false,
                message: 'Transaction blocked by security checks. Please contact support.',
                code: 'FRAUD_BLOCKED',
                triggeredRules: fraudResult.triggeredRules,
            });
        }

        // recipientPhone is required for Moolre MoMo dispatch — fall back to the
        // legacy `destination` field if older clients are still sending it.
        const phone = recipientPhone || destination;
        if (!phone || typeof phone !== 'string' || phone.length < 9) {
            res.locals.financialClaimRelease = true; // pre-economics guard
            return res.status(400).json({
                success: false,
                message: 'recipientPhone is required for MoMo withdrawal.'
            });
        }

        // Pre-allocate a UUID that will serve as the canonical idempotency
        // key across (a) the TransactionHistory row, (b) the Moolre transfer
        // reference, and (c) any reversal lookups.
        const reference = randomUUID();

        // Phase L1: pre-fetch recipient identity once so any synchronous
        // reversal branch below can fire a refund-notice receipt without a
        // second DB hit. The fiat-success path doesn't email here — that
        // happens from withdrawalReconciliationWorker once MoMo settles.
        let recipient = null;
        try {
            recipient = await prisma.user.findUnique({
                where:  { id: userId },
                select: { id: true, email: true, username: true, phoneNumber: true, phoneVerified: true }
            });
        } catch (_) { /* non-fatal — receipt simply won't fire */ }

        // Step 1 — Debit user + ledger writes (ACID).
        // P0 financial integrity: if the user opts to spend AZM for a fee
        // discount, the AZM debit now runs INSIDE the canonical withdrawal
        // transaction (via the reservation callback below) on the same tx as
        // the fiat pool reservation, the USDC debit and the TransactionHistory
        // row. A failed reservation can therefore never leave a committed AZM
        // spend behind, and a provider reversal restores it exactly once.
        let feeDiscountTier = null;
        const feeDiscountTierId = req.body.feeDiscountTierId; // optional: 'tier_25' | 'tier_50' | 'tier_100'
        const azmSpendService = req.app.get('azmSpendService');
        if (feeDiscountTierId) {
            if (!azmSpendService) {
                res.locals.financialClaimRelease = true; // pre-economics guard
                return res.status(400).json({
                    success: false,
                    code: 'AZM_SPEND_FAILED',
                    message: 'Fee discounts are temporarily unavailable.'
                });
            }
            // Validate the tier against the existing catalog BEFORE entering
            // the transaction. The catalog stays the single source of truth;
            // the client-supplied multiplier is never trusted as authority.
            feeDiscountTier = FEE_DISCOUNT_TIERS.find(t => t.id === feeDiscountTierId) || null;
            if (!feeDiscountTier) {
                res.locals.financialClaimRelease = true; // pre-economics guard
                return res.status(400).json({
                    success: false,
                    code: 'AZM_SPEND_FAILED',
                    message: `Invalid fee discount tier: ${feeDiscountTierId}`
                });
            }
        }

        // r39/P1 — the AUTHORITATIVE amount is the raw client value parsed
        // by the service through the canonical exact-decimal parser (never a
        // binary float). parseFloat mirrors below are NON-authoritative
        // (fraud scoring, SMS/alert thresholds, receipt display).
        // r42 WAVE-2: built once inside the economic transaction, sent as the
        // original HTTP response and replayed byte-identically on same-key
        // retry — one stable meaning: ACCEPTED / PENDING, never a provider fact.
        let acceptedResponse = null;

        const data = await financeService.processFiatWithdrawal(
            prisma,
            userId,
            amount,
            {
                reference,
                feeDiscountMultiplier: feeDiscountTier?.discount || 0,
                reserveFeeDiscountInTransaction: feeDiscountTier && azmSpendService
                    ? (tx) => azmSpendService.applyFeeDiscountInTransaction(
                        tx, userId, feeDiscountTierId, reference
                    )
                    : null,
                // §P.5-D: INTENDED route identity for the GHS liquidity
                // reservation (no-ops while the authority flag is OFF). The
                // intent is the primary rail of the disbursement failover
                // chain (Moolre primary since r15); the ACTUAL accepting
                // provider is recorded separately, post-dispatch, in the
                // canonical TransactionHistory metadata (payoutProvider) and
                // the dispatch evidence — the two identities must never be
                // conflated (r15 follow-up, audit P0).
                liquidityRoute: { provider: 'MOOLRE_DISBURSEMENT', rail: 'MOMO', destination: phone },
                // r15 hardening (audit P0, 2026-09-20): the Withdrawal
                // reconciliation record is created INSIDE the authoritative
                // reservation transaction, durably linked to the canonical
                // TransactionHistory row via the raw-SQL transactionHistoryId
                // bridge. Failure rolls back the ENTIRE reservation (no
                // debit, no canonical row) — the controller can never reach
                // provider I/O with a committed withdrawal that has no
                // reconciliation record for the worker to discover.
                // r42 WAVE-2 — the durable operation claim commits WITH the
                // reservation economics. The FinancialOperation represents
                // the ACCEPTED WITHDRAWAL REQUEST / internal reservation, NOT
                // the external provider settlement: its stored response is
                // the deterministic accepted/pending fact set, true BEFORE any
                // provider I/O (no dispatch status, no provider refs, no
                // final outcome). Same-key retries replay these exact bytes
                // and can NEVER start a second withdrawal.
                commitOperationClaimInTransaction: async (tx, facts) => {
                    acceptedResponse = {
                        success: true,
                        status: 'PENDING',
                        message: 'Withdrawal request accepted. The payout is being processed — track it with this reference.',
                        // Top-level `reference` so the Flutter WithdrawalProgressSheet
                        // can open immediately and subscribe to withdrawal_progress /
                        // poll GET /api/withdraw/status/:reference without parsing.
                        reference,
                        data: {
                            reference,
                            status: 'PENDING',
                            withdrawalId: facts.withdrawalRecord?.id ?? null,
                            transactionId: facts.txRecord.id,
                            amount: facts.amount.toFixed(8),            // exact
                            exitFee: facts.exitFee.toFixed(8),          // exact
                            totalDeducted: facts.totalDeduct.toFixed(8), // exact
                            payoutGhs: facts.payoutGhs.toFixed(2),      // exact (2dp pesewas)
                            retailRate: facts.retailRate.toString(),
                            network: networkChoice,
                            destination: phone,
                            newBalance: facts.newUserBalance.toFixed(8), // post-reservation balance
                        },
                    };
                    const operation = res.locals?.financialOperation || null;
                    if (!operation) return; // authority not mounted (direct drives) — economics unchanged
                    const committed = await tx.financialOperation.updateMany({
                        where: { id: operation.id, status: 'IN_PROGRESS' },
                        data: {
                            status: 'COMMITTED',
                            statusCode: 202,
                            // WIRE text (TEXT column): replay re-emits these exact bytes.
                            responseBody: JSON.stringify(acceptedResponse),
                        },
                    });
                    if (committed.count !== 1) {
                        const err = new Error('Idempotency operation state conflict.');
                        err.code = 'IDEMPOTENCY_STATE_CONFLICT';
                        throw err;
                    }
                },
                createWithdrawalRecordInTransaction: async (tx, txRecord) => {
                    const rows = await tx.$queryRawUnsafe(
                        'INSERT INTO "Withdrawal" ' +
                        '("userId", "amount", "payoutMethod", "network", "destination", "status", "transactionHistoryId", "createdAt", "updatedAt") ' +
                        'VALUES ($1, $2::numeric, $3, $4, $5, $6, $7, now(), now()) ' +
                        'RETURNING "id", "userId", "amount", "payoutMethod", "network", "destination", "status"',
                        userId,
                        // r39/P1: exact money — the reconciliation record
                        // mirrors the committed TransactionHistory amount
                        // (the txRecord the service hands this callback),
                        // never a float of it. Raw parameters cannot carry a
                        // Prisma.Decimal reliably (the engine rejects the
                        // nested decimal JSON value), so the exact value is
                        // serialized here as a fixed-8 string; Postgres casts
                        // it to the numeric column with no float mirror.
                        String(txRecord.amountUsdc.toFixed ? txRecord.amountUsdc.toFixed(8) : txRecord.amountUsdc),
                        // Legacy payout-method discriminator kept for worker
                        // discovery compatibility — NOT provider identity.
                        payoutMethod || 'MTN_MOMO',
                        // Destination network (MTN|TELECEL|AIRTELTIGO) under
                        // Moolre; the rail is MoMo, the provider is Moolre.
                        networkChoice,
                        phone,
                        'PENDING',
                        txRecord.id
                    );
                    return rows?.[0] || null;
                }
            }
        );

        // ── r42 WAVE-2: respond at the COMMIT BOUNDARY ────────────────────────
        // The reservation (and the FinancialOperation claim) committed above.
        // From the economic boundary's point of view the request is DONE: the
        // withdrawal is durably accepted/reserved. The external provider
        // dispatch happens AFTER this response — it must never be represented
        // in the committed claim, and the HTTP response must be byte-identical
        // to what a same-key replay returns (the stored accepted/pending
        // response). Final settlement state remains owned by the Withdrawal
        // reconciliation state machine (GET /api/withdraw/status/:reference,
        // withdrawal_progress socket events, settlement callbacks).
        res.status(202).json(acceptedResponse);

        // ── post-response dispatch phase (res-silent by design) ────────────
        // Everything below happens AFTER the accepted response is on the wire.
        // No path may touch the HTTP response again: outcomes are recorded in
        // the durable Withdrawal/reconciliation state (mirror status, ledger
        // reversal, exception rows, admin alerts, receipts). A `res.status()`
        // below is a NO-OP shield kept only to preserve the existing early-exit
        // control flow — the meaningful record of each branch is the database.
        const _shield = {
            locals: res.locals,
            status() { return _shield; },
            json()   { return _shield; },
            setHeader() { return _shield; },
        };
        try {
            await (async (res) => {
        // P0: emit the AZM spend realtime update exactly once, POST-COMMIT.
        // The debit already committed inside the withdrawal transaction, so
        // this event can never surface for a rolled-back withdrawal.
        if (data.azmFeeDiscount?.debited && azmSpendService) {
            azmSpendService.emitFeeDiscountSpend(
                userId,
                data.azmFeeDiscount.newBalance,
                data.azmFeeDiscount.azmSpent,
                `${feeDiscountTier.label} fee discount on withdrawal (-${feeDiscountTier.cost} AZM)`
            );
        }

        // Real-time balance push — user's UI updates while MTN settles async.
        if (emitBalanceUpdate) await emitBalanceUpdate(userId);

        // Step 2 — the Withdrawal reconciliation record was created INSIDE
        // the reservation transaction above (r15 hardening, audit P0
        // 2026-09-20). It is no longer a post-commit best-effort mirror:
        // a committed withdrawal without a reconciliation worker record is
        // now structurally impossible — if the record could not be created,
        // the whole reservation rolled back and provider dispatch never
        // started. The TransactionHistory.txHash remains the idempotency
        // key; the row is durably linked to the canonical row through the
        // transactionHistoryId bridge (no timestamp/amount matching).
        const withdrawalRow = data.withdrawalRecord || null;

        // B-11: notify admins of a large pending withdrawal (fire-and-forget,
        // never blocks the payout). Guarded by the service's own threshold.
        if (withdrawalRow) {
            const alertService = req.app.get('adminAlertService');
            if (alertService && alertService.isLargeWithdrawal(parseFloat(amount))) {
                setImmediate(() => alertService.emit('LARGE_WITHDRAWAL_PENDING', {
                    withdrawalId: withdrawalRow.id,
                    userId,
                    amount: parseFloat(amount),
                    destination: phone,
                }));
            }
        }

        // Step 3 — Dispatch payout through Moolre. On synchronous failure, fully
        // reverse the ledger so the user is not silently debited.
        if (!payoutDispatcher) {
            logger.error('[fiatWithdrawal] payout dispatcher is not bound to the app context.');
            await financeService.reverseFiatWithdrawal(prisma, reference, {
                reason: 'mtn_service_unavailable'
            });
            if (emitBalanceUpdate) await emitBalanceUpdate(userId);

            // Phase L1: refund-notice receipt (fire-and-forget).
            if (emailService && recipient && recipient.email) {
                const r = recipient;
                const amt = parseFloat(amount);
                setImmediate(() => {
                    emailService.sendWithdrawalReceipt(r, {
                        kind:           'fiat_failure',
                        amount:         amt,
                        currency:       'USDC',
                        reference,
                        refundedAmount: amt,
                        reason:         'Payout gateway is currently unavailable.'
                    }).catch(() => { /* swallowed inside service */ });
                });
            }

            // Phase L2: refund SMS (fire-and-forget, only for verified phones + large amounts).
            if (smsService && recipient && recipient.phoneNumber && recipient.phoneVerified
                && parseFloat(amount) >= SMS_LARGE_WITHDRAWAL_THRESHOLD) {
                const ph = recipient.phoneNumber;
                const amt = parseFloat(amount);
                setImmediate(() => {
                    smsService.sendWithdrawalConfirmation(ph, {
                        kind:   'fiat_refunded',
                        amount: amt,
                        reason: 'Payout gateway is currently unavailable.'
                    }).catch(() => {});
                });
            }

            return res.status(503).json({
                success: false,
                message: 'Payout gateway is unavailable. Your balance has been restored.'
            });
        }

        // ── r16c P0-A: DB-AUTHORITATIVE DISPATCH CLAIM ─────────────────────
        // The reservation transaction above created the Withdrawal mirror
        // PENDING. Admin rejection (adminController.rejectWithdrawal) claims
        // that same row with a conditional PENDING -> REJECTED transition
        // inside its reversal transaction, and the payout worker claims it
        // with PENDING -> PROCESSING. This conditional PENDING -> DISPATCHING
        // claim is therefore mutually exclusive with BOTH: the database
        // serializes the contenders, exactly one wins, and only the winner
        // may touch the provider or the money.
        //
        // If the claim loses, the winner (admin rejection) has ALREADY
        // reversed the reservation and restored the user — this request
        // must not call the provider and must not reverse anything again.
        if (!withdrawalRow) {
            // No reconciliation row was created for this reservation — a
            // payout without a DB claim surface cannot be protected, so
            // fail closed before any provider I/O.
            logger.error({ reference, userId }, '[fiatWithdrawal] no Withdrawal mirror row — refusing unclaimable dispatch');
            await financeService.reverseFiatWithdrawal(prisma, reference, { reason: 'no_withdrawal_mirror_row' });
            if (emitBalanceUpdate) await emitBalanceUpdate(userId);
            return res.status(503).json({
                success: false,
                message: 'Payout could not be recorded safely. Your balance has been restored.'
            });
        }
        const dispatchClaim = await prisma.withdrawal.updateMany({
            where: { id: withdrawalRow.id, status: 'PENDING' },
            data:  { status: 'DISPATCHING' },
        });
        if (dispatchClaim.count !== 1) {
            // Admin rejection or the payout worker won the race; the mirror
            // is already finalized/claimed and the reservation was reversed
            // by the winner. Protected response, no provider I/O.
            logger.warn({ reference, withdrawalId: withdrawalRow.id },
                '[fiatWithdrawal] dispatch claim lost — withdrawal claimed concurrently, payout NOT dispatched');
            return res.status(409).json({
                success: false,
                code: 'WITHDRAWAL_CLAIMED_CONCURRENTLY',
                message: 'Withdrawal was claimed concurrently (admin action or payout worker). It is protected and was not dispatched. Refresh to see its final state.',
                data: { withdrawalId: withdrawalRow.id, protected: true },
            });
        }

        // r16 P0-C: durable DISPATCH_INTENT evidence written BEFORE any
        // provider I/O. Admin rejection (and any future reversal path) treats
        // ANY outbound evidence for this reference — intent included — as
        // "dispatch may be in flight" and fails closed: cash position unknown
        // means no auto-refund, ever. If this intent write fails, we do NOT
        // start the provider I/O (a dispatch that cannot be proven would be
        // exactly the unprovable state the reject path must refuse).
        try {
            await fiatLiquidity.recordProviderEvent(prisma, {
                provider: 'AZM_DISPATCHER',
                rail: 'MOMO',
                direction: 'OUTBOUND',
                status: 'DISPATCH_INTENT',
                dedupKey: `event:payout-dispatch-intent:${reference}`,
                amountGhs: data.payoutGhs || data.withdrawalAmount || null,
                relatedReference: reference,
                raw: { externalId: reference, recipientPhone: phone, network: networkChoice, stage: 'PRE_PROVIDER_IO' },
            });
        } catch (intentErr) {
            logger.error({ err: intentErr, reference },
                '[fiatWithdrawal] dispatch-intent evidence failed — NOT starting provider I/O');
            await financeService.reverseFiatWithdrawal(prisma, reference, {
                reason: 'dispatch_intent_evidence_failed'
            });
            // The dispatch claim above moved the mirror to DISPATCHING; the
            // reservation is now reversed, so the mirror must follow.
            try {
                await prisma.withdrawal.update({ where: { id: withdrawalRow.id }, data: { status: 'FAILED' } });
            } catch (_) {/* non-fatal */}
            if (emitBalanceUpdate) await emitBalanceUpdate(userId);
            return res.status(503).json({
                success: false,
                message: 'Payout gateway could not be engaged safely. Your balance has been restored.'
            });
        }

        let dispatch = null;
        // r15 hardening: the ACTUAL accepting-provider identity is derived
        // from dispatch facts ONLY (failover tag, then the adapter's own
        // self-identification) — declared here so the post-dispatch failure
        // paths in the catch below can name the rail honestly instead of a
        // hardcoded one.
        let actualProviderTag = null;
        let actualProviderName = null;
        try {
            // If initiateTransfer throws, `dispatch` stays null and the catch
            // below reverses the reservation — cash never left. Any failure
            // AFTER a successful dispatch hits the double-spend guard there.
            dispatch = await payoutDispatcher.initiateTransfer({
                referenceId:    reference,
                amountGhs:      data.payoutGhs || data.withdrawalAmount,  // GHS amount derived by service if available
                recipientPhone: phone,
                externalId:     reference,
                // r16b P0-A: destination network propagated into the canonical
                // Moolre dispatch payload — Telecel/AirtelTigo payouts must
                // ride the correct Moolre channel, not default to MTN.
                network:        networkChoice,
                payerMessage:   `Azaman withdrawal ref ${reference}`,
                payeeNote:      `Withdrawal ${reference}`
            });

        // §P.5-D POST-DISPATCH BOOKKEEPING: the provider HAS the payout — cash
        // is moving. Durable outbound evidence + the RESERVED → IN_TRANSIT
        // claim + the ACTUAL provider ownership write must all succeed, but if
        // they fail the payout can NOT be recalled by the catch below
        // (auto-refunding a dispatched payout double-spends: the provider
        // still pays it out). Fail loudly instead: exception row + alert,
        // reservation stays RESERVED (held, not spendable), and the
        // settlement webhook/recon worker still settles the canonical
        // TransactionHistory row.
        //
        // r15 follow-up (audit P0): the dispatch result carries the ACTUAL
        // provider that accepted the payout (dispatch._provider — the
        // PaymentFailoverService tag, e.g. 'moolre' or 'mtn' after a
        // failover). That identity is now BOTH durable (canonical
        // TransactionHistory.metadata.payoutProvider — reconciliation reads
        // it to query the owner rail ONLY) and used in the evidence records
        // (the observation names the provider that really holds the payout,
        // never a hardcoded rail). Direct (non-failover) adapters without a
        // _provider tag keep their historical evidence identity.
        // r15 hardening (audit P0, 2026-09-20): derive the ACTUAL accepting
        // provider's identity from dispatch facts ONLY — never a hardcoded
        // rail fallback.
        //   - the failover tag (dispatch._provider) is the authority,
        //     mapped to the canonical adapter identity
        //   - the accepting adapter's own self-identification
        //     (dispatch.provider — both adapters report it and the failover
        //     spreads it) is the direct-adapter identity
        //   - NO tag and NO adapter identity is FAIL-CLOSED: writing
        //     evidence or ownership under an invented rail would defeat the
        //     ownership system, so the payout is parked loudly instead.
        actualProviderTag = dispatch?._provider || null;
        const tagCanonicalName = actualProviderTag ? canonicalProviderName(actualProviderTag) : null;
        actualProviderName = tagCanonicalName
            || (dispatch?.provider ? String(dispatch.provider).toUpperCase() : null);

        if (!actualProviderName) {
            logger.error({ reference },
                '[fiatWithdrawal] CRITICAL: accepted dispatch carries NO provider identity — parking, never guessing a rail');
            await recordReconciliationExceptionLoud(prisma, {
                entityType: 'TRANSACTION',
                entityId: reference,
                reference,
                reason: 'DISPATCH_IDENTITY_UNKNOWN',
                details: { dispatched: true, error: 'no failover tag and no adapter identity on an accepted dispatch' },
            }, {
                escalate: async () => {
                    if (io) io.to('admin_ops_room').emit('admin_alert', {
                        type: 'WITHDRAWAL_DISPATCH_IDENTITY_UNKNOWN',
                        reference,
                        timestamp: new Date().toISOString(),
                    });
                }
            });
            return res.status(503).json({
                success: false,
                message: 'Withdrawal dispatched but the accepting provider could not be identified. The payout is in flight; support has been alerted. Do not retry.'
            });
        }

        if (tagCanonicalName && dispatch?.provider
                && String(dispatch.provider).toUpperCase() !== tagCanonicalName) {
            // The failover tag and the adapter's self-identification
            // disagree about who holds the money. Never guess which one is
            // right — park for operator review (no refund: the payout is
            // in flight on ONE of them).
            logger.error({ reference, tagCanonicalName, selfIdentified: dispatch.provider },
                '[fiatWithdrawal] CRITICAL: dispatch identity contradiction — parking, never guessing a rail');
            await recordReconciliationExceptionLoud(prisma, {
                entityType: 'TRANSACTION',
                entityId: reference,
                reference,
                reason: 'DISPATCH_IDENTITY_CONTRADICTION',
                details: {
                    dispatched: true,
                    failoverTag: actualProviderTag,
                    tagCanonicalName,
                    selfIdentifiedProvider: String(dispatch.provider),
                },
            }, {
                escalate: async () => {
                    if (io) io.to('admin_ops_room').emit('admin_alert', {
                        type: 'WITHDRAWAL_DISPATCH_IDENTITY_CONTRADICTION',
                        reference,
                        timestamp: new Date().toISOString(),
                    });
                }
            });
            return res.status(503).json({
                success: false,
                message: 'Withdrawal dispatched but the accepting provider identity is contradictory. The payout is in flight; support has been alerted. Do not retry.'
            });
        }

        // r15 hardening (audit P0, 2026-09-20): ORDERED post-dispatch
        // bookkeeping. The durable dispatch observation is written FIRST —
        // it is the fallback authority reconciliation uses to recover the
        // owner when the canonical ownership write fails AFTER the provider
        // already accepted the money. The ownership write is fail-closed
        // (missing canonical row / conflicting durable owner both throw)
        // but its failure no longer erases the identity evidence: the
        // dispatch observation names the owner, reconciliation resolves
        // the identity from that evidence, and the failure stays loudly
        // visible as an exception row.
        try {
            await fiatLiquidity.recordProviderEvent(prisma, {
                provider: actualProviderName,
                rail: 'MOMO',
                direction: 'OUTBOUND',
                status: String(dispatch?.status || 'DISPATCH_ACCEPTED'),
                providerRef: dispatch?.data?.reference || dispatch?.providerRef || null,
                dedupKey: `event:payout-dispatch:${actualProviderName}:${reference}`,
                amountGhs: data.payoutGhs || data.withdrawalAmount || null,
                relatedReference: reference,
                raw: { externalId: reference, recipientPhone: phone, actualProvider: actualProviderTag },
            });
        } catch (evidenceErr) {
            // The dispatch observation IS the fallback owner authority. Its
            // failure is a hard park: no refund (the provider has the
            // money), the reservation stays held, and the DURABLE exception
            // below is what stops reconciliation from cross-rail guessing
            // on a dispatch whose owner bookkeeping failed entirely.
            logger.error({ err: evidenceErr, reference },
                '[fiatWithdrawal] CRITICAL: §P.5-D post-dispatch dispatch evidence failed — NOT auto-refunding a dispatched payout');
            await recordReconciliationExceptionLoud(prisma, {
                entityType: 'TRANSACTION',
                entityId: reference,
                reference,
                reason: 'POST_DISPATCH_BOOKKEEPING_FAILED',
                details: { stage: 'DISPATCH_EVIDENCE', provider: actualProviderName, error: evidenceErr.message },
            }, {
                escalate: async () => {
                    if (io) io.to('admin_ops_room').emit('admin_alert', {
                        type: 'RECONCILIATION_EVIDENCE_WRITE_FAILED',
                        timestamp: new Date().toISOString(),
                    });
                }
            });
            return res.status(503).json({
                success: false,
                message: 'Withdrawal dispatched but a bookkeeping step failed. The payout is in flight; support has been alerted. Do not retry.'
            });
        }

        if (actualProviderTag) {
            try {
                await persistPayoutOwnership(prisma, {
                    reference,
                    failoverTag: actualProviderTag,
                    intendedProvider: 'MOOLRE_DISBURSEMENT',
                    providerRef: dispatch?.data?.reference || dispatch?.providerRef || null,
                });
            } catch (ownershipErr) {
                // The canonical ownership write failed AFTER acceptance.
                // The dispatch observation above durably names the owner,
                // so reconciliation recovers the identity from evidence
                // (resolvePayoutOwner) and the payout stays protected —
                // no refund, lifecycle continues, and the failure stays
                // loudly visible as an exception row + admin alert.
                logger.error({ err: ownershipErr, reference, code: ownershipErr.code },
                    '[fiatWithdrawal] CRITICAL: canonical payout ownership write failed after dispatch acceptance — evidence retains the owner, NOT refunding');
                await recordReconciliationExceptionLoud(prisma, {
                    entityType: 'TRANSACTION',
                    entityId: reference,
                    reference,
                    reason: 'POST_DISPATCH_OWNERSHIP_WRITE_FAILED',
                    details: {
                        provider: actualProviderName,
                        failoverTag: actualProviderTag,
                        code: ownershipErr.code || null,
                        error: ownershipErr.message,
                    },
                }, {
                    escalate: async () => {
                        if (io) io.to('admin_ops_room').emit('admin_alert', {
                            type: 'WITHDRAWAL_OWNERSHIP_WRITE_FAILED',
                            reference,
                            provider: actualProviderName,
                            timestamp: new Date().toISOString(),
                        });
                    }
                });
            }
        }

        try {
            await fiatLiquidity.inTransitIfRecorded(prisma, {
                reference,
                providerRef: dispatch?.data?.reference || dispatch?.providerRef || null,
            });
        } catch (inTransitErr) {
            // The reservation must be moved to IN_TRANSIT for the §P.5-D
            // settlement state machine; failure leaves it RESERVED (held,
            // not spendable) — park loudly, never refund an in-flight payout.
            logger.error({ err: inTransitErr, reference },
                '[fiatWithdrawal] CRITICAL: §P.5-D post-dispatch IN_TRANSIT transition failed — NOT auto-refunding a dispatched payout');
            await recordReconciliationExceptionLoud(prisma, {
                entityType: 'TRANSACTION',
                entityId: reference,
                reference,
                reason: 'POST_DISPATCH_BOOKKEEPING_FAILED',
                details: { stage: 'IN_TRANSIT', provider: actualProviderName, error: inTransitErr.message },
            }, {
                escalate: async () => {
                    if (io) io.to('admin_ops_room').emit('admin_alert', {
                        type: 'RECONCILIATION_EVIDENCE_WRITE_FAILED',
                        timestamp: new Date().toISOString(),
                    });
                }
            });
            return res.status(503).json({
                success: false,
                message: 'Withdrawal dispatched but a bookkeeping step failed. The payout is in flight; support has been alerted. Do not retry.'
            });
        }

            // Low-liquidity admin alert (post-dispatch so the user is not blocked).
            if (data.fiatPoolLow) {
                const alertMsg =
                    `AI LIQUIDITY FLAG: SYSTEM_FIAT_POOL dropped to ` +
                    `$${data.fiatPoolBalance.toFixed(2)} ` +
                    `(threshold: $${FIAT_POOL_ALERT_THRESH}). Immediate replenishment required.`;
                logger.warn(`[LIQUIDITY ALERT] ${alertMsg}`);
                try {
                    // Phase N2: route through notificationService for DB + socket + FCM
                    const NotificationService = require('../services/notificationService');
                    const notifSvc = new NotificationService(prisma, io);
                    await notifSvc.sendNotification({
                        userId,
                        title: 'Liquidity Alert',
                        body: alertMsg,
                        category: 'ADMIN_SYSTEM',
                        actionPayload: { action: 'OPEN_WAR_ROOM', fiatPool: data.fiatPoolBalance }
                    });
                    if (io) {
                        io.to('admin_ops_room').emit('admin_alert', {
                            type:      'LIQUIDITY_LOW',
                            fiatPool:  data.fiatPoolBalance,
                            threshold: FIAT_POOL_ALERT_THRESH,
                            timestamp: new Date().toISOString()
                        });
                    }
                } catch (alertErr) {
                    logger.error({ err: alertErr }, '[fiatWithdrawal] liquidity alert emit failed');
                }
            }

            // Phase L2: large-withdrawal SMS confirmation (fire-and-forget).
            // Only fires if recipient has a verified phone and amount meets threshold.
            if (smsService && recipient && recipient.phoneNumber && recipient.phoneVerified
                && parseFloat(amount) >= SMS_LARGE_WITHDRAWAL_THRESHOLD) {
                const ph = recipient.phoneNumber;
                const amt = parseFloat(amount);
                setImmediate(() => {
                    smsService.sendWithdrawalConfirmation(ph, {
                        kind:        'fiat_dispatched',
                        amount:      amt,
                        destination: phone,
                        reference
                    }).catch(() => {});
                });
            }

            await audit(prisma, {
                actorId: userId, actorName: req.user.username,
                action: 'WITHDRAWAL_FIAT_INITIATED', targetType: 'TRANSACTION',
                targetId: String(withdrawalRow?.id || reference),
                metadata: { amountGhs: amount, provider: payoutMethod, reference }, ipAddress: req.ip,
            });

            return res.status(200).json({
                success: true,
                message: `Withdrawal dispatched to ${actualProviderName === 'MOOLRE_DISBURSEMENT' ? 'Moolre' : 'the payout provider'}. Reference: ${reference}`,
                // Top-level `reference` so the Flutter WithdrawalProgressSheet can
                // open immediately and subscribe to withdrawal_progress / poll
                // GET /api/withdraw/status/:reference without parsing the message.
                reference,
                data: {
                    ...data,
                    reference,
                    withdrawalId: withdrawalRow ? withdrawalRow.id : null,
                    dispatch
                }
            });
        } catch (mtnErr) {
            if (dispatch) {
                // §P.5-D double-spend guard: the provider ALREADY accepted
                // this payout — a failure in any post-dispatch step must
                // NEVER auto-refund it (the provider will still pay it out;
                // a refund would pay twice). Fail loudly: exception row +
                // admin alert, reservation stays held, settlement still
                // arrives via the provider callback / recon worker.
                logger.error({ err: mtnErr, reference },
                    '[fiatWithdrawal] CRITICAL: post-dispatch failure — payout in flight, NOT refunding');
                await recordReconciliationExceptionLoud(prisma, {
                    entityType: 'TRANSACTION',
                    entityId: reference,
                    reference,
                    reason: 'POST_DISPATCH_FAILURE_NO_REFUND',
                    details: { provider: actualProviderName || null, error: mtnErr.message, dispatched: true },
                }, {
                escalate: async () => {
                    if (io) io.to('admin_ops_room').emit('admin_alert', {
                        type: 'RECONCILIATION_EVIDENCE_WRITE_FAILED',
                        timestamp: new Date().toISOString(),
                    });
                }
            });
                if (io) {
                    io.to('admin_ops_room').emit('admin_alert', {
                        type: 'WITHDRAWAL_POST_DISPATCH_FAILURE',
                        reference,
                        userId,
                        error: mtnErr.message,
                        timestamp: new Date().toISOString()
                    });
                }
                return res.status(503).json({
                    success: false,
                    message: 'Withdrawal dispatched but a bookkeeping step failed. The payout is in flight; support has been alerted. Do not retry.'
                });
            }
            // ── r15 R15-D: outcome-classified dispatch failure.
            // A thrown error is NOT proof the provider refused. On
            // UNKNOWN_OUTCOME / DUPLICATE_REFERENCE the payout may STILL be
            // in flight — auto-refunding here double-spends (the provider
            // pays out AND the user's balance is restored). The ledger is
            // unwound ONLY on provably-safe outcomes; anything ambiguous
            // keeps the withdrawal PENDING under its reference and resolves
            // by the settlement callback / recon worker.
            const dispatchOutcome = mtnErr.providerOutcome || null;
            const SAFE_TO_UNWIND = dispatchOutcome === 'NOT_DISPATCHED' || dispatchOutcome === 'DEFINITIVE_REJECTION';

            if (!SAFE_TO_UNWIND) {
                logger.error({ err: mtnErr, outcome: dispatchOutcome, reference },
                    '[fiatWithdrawal] dispatch outcome UNKNOWN — NOT refunding; payout may be in flight');
                await recordReconciliationExceptionLoud(prisma, {
                    entityType: 'TRANSACTION',
                    entityId: reference,
                    reference,
                    reason: 'DISPATCH_OUTCOME_UNKNOWN_NO_REFUND',
                    // The throwing rail is the failover chain as a whole —
                    // WHICH rail took the request is exactly what is unknown
                    // here, so the label is honest about that (r15 hardening:
                    // never assert a rail identity the system does not have).
                    details: { provider: 'DISBURSEMENT_FAILOVER', outcome: dispatchOutcome || 'UNCLASSIFIED', error: mtnErr.message },
                }, {
                escalate: async () => {
                    if (io) io.to('admin_ops_room').emit('admin_alert', {
                        type: 'RECONCILIATION_EVIDENCE_WRITE_FAILED',
                        timestamp: new Date().toISOString(),
                    });
                }
            });
                if (io) {
                    io.to('admin_ops_room').emit('admin_alert', {
                        type: 'WITHDRAWAL_DISPATCH_OUTCOME_UNKNOWN',
                        reference,
                        userId,
                        error: mtnErr.message,
                        timestamp: new Date().toISOString()
                    });
                }
                return res.status(202).json({
                    success: false,
                    code: dispatchOutcome === 'DUPLICATE_REFERENCE' ? 'MOOLRE_DUPLICATE_REFERENCE' : 'DISPATCH_OUTCOME_UNKNOWN',
                    retryable: false,
                    message: 'The payout provider has not confirmed the outcome yet. Your withdrawal stays pending and will be resolved automatically — do NOT retry it.',
                    reference,
                });
            }

            // Provably no disbursement happened — unwinding the ledger is safe.
            logger.error({ err: mtnErr, outcome: dispatchOutcome }, '[fiatWithdrawal] MTN dispatch failed (provably safe) — unwinding ledger');
            let reversalSucceeded = false;
            try {
                await financeService.reverseFiatWithdrawal(prisma, reference, {
                    reason: `mtn_dispatch_failed: ${mtnErr.message}`
                });
                reversalSucceeded = true;
            } catch (reverseErr) {
                // If the reversal itself fails the system is in an
                // inconsistent state — flag loudly so an admin investigates.
                logger.error({ err: reverseErr }, '[fiatWithdrawal] CRITICAL: reversal failed after MTN error');
                if (io) {
                    io.to('admin_ops_room').emit('admin_alert', {
                        type:       'WITHDRAWAL_REVERSAL_FAILED',
                        reference,
                        userId,
                        mtnError:   mtnErr.message,
                        reverseError: reverseErr.message,
                        timestamp:  new Date().toISOString()
                    });
                }
            }

            // Mark mirror row FAILED for admin visibility.
            if (withdrawalRow) {
                try {
                    await prisma.withdrawal.update({
                        where: { id: withdrawalRow.id },
                        data:  { status: 'FAILED' }
                    });
                } catch (_) {/* non-fatal */}
            }

            if (emitBalanceUpdate) await emitBalanceUpdate(userId);

            // Phase L1: refund-notice receipt (fire-and-forget). Only fired
            // on the success-of-reversal path. If the reversal itself
            // failed (caught above) the admin alert takes over because the
            // system is in an inconsistent state.
            if (reversalSucceeded && emailService && recipient && recipient.email) {
                const r = recipient;
                const amt = parseFloat(amount);
                const errMsg = mtnErr.message;
                setImmediate(() => {
                    emailService.sendWithdrawalReceipt(r, {
                        kind:           'fiat_failure',
                        amount:         amt,
                        currency:       'USDC',
                        reference,
                        refundedAmount: amt,
                        reason:         `The MoMo gateway rejected the disbursement: ${errMsg}`
                    }).catch(() => { /* swallowed inside service */ });
                });
            }

            // Phase L2: refund SMS (fire-and-forget, gated on reversal success + verified phone + threshold).
            if (reversalSucceeded && smsService && recipient && recipient.phoneNumber && recipient.phoneVerified
                && parseFloat(amount) >= SMS_LARGE_WITHDRAWAL_THRESHOLD) {
                const ph = recipient.phoneNumber;
                const amt = parseFloat(amount);
                const errMsg = mtnErr.message;
                setImmediate(() => {
                    smsService.sendWithdrawalConfirmation(ph, {
                        kind:   'fiat_refunded',
                        amount: amt,
                        reason: errMsg
                    }).catch(() => {});
                });
            }

            return res.status(502).json({
                success: false,
                message: 'Payout gateway rejected the withdrawal. Your balance has been restored.',
                data:    { reference, gatewayError: mtnErr.message }
            });
        }
            })(_shield);
        } catch (phaseErr) {
            // Unexpected failure in the post-response phase. The reservation
            // committed and the client already holds the accepted response —
            // nothing here may masquerade as an HTTP outcome. The durable
            // Withdrawal row stays discoverable (PENDING/DISPATCHING) for the
            // payout worker / reconciliation machinery, and the failure is
            // recorded loudly for operators.
            logger.error({ err: phaseErr, reference }, '[fiatWithdrawal] post-response phase failure — withdrawal stays durable, operators alerted');
            try {
                await recordReconciliationExceptionLoud(prisma, {
                    entityType: 'TRANSACTION',
                    entityId: reference,
                    reference,
                    reason: 'FIAT_POST_RESPONSE_PHASE_FAILURE',
                    details: { error: phaseErr.message, stage: 'POST_RESPONSE_DISPATCH_PHASE' },
                }, {
                    escalate: async () => {
                        if (io) io.to('admin_ops_room').emit('admin_alert', {
                            type: 'WITHDRAWAL_POST_RESPONSE_PHASE_FAILURE',
                            reference,
                            timestamp: new Date().toISOString(),
                        });
                    },
                });
            } catch (recordErr) {
                logger.error({ err: recordErr }, '[fiatWithdrawal] post-response exception record failed');
            }
        }
        return;

    } catch (error) {
        logger.error({ err: error }, '[fiatWithdrawal] error');

        // If the Double-Check threw, freeze the transaction record and return 403.
        if (error.message.includes('[DoubleCheck]')) {
            try {
                await prisma.transactionHistory.create({
                    data: {
                        userId:     req.user.id,
                        type:       'WITHDRAWAL_FIAT',
                        amountUsdc: parseFloat(req.body.amount) || 0,
                        feeUsdc:    0,
                        status:     'FROZEN_DISPUTE'
                    }
                });
            } catch (freezeErr) {
                logger.error({ err: freezeErr }, '[fiatWithdrawal] Failed to write freeze record');
            }

            return res.status(403).json({
                success: false,
                message: 'Withdrawal frozen: Ledger inconsistency detected. Your request has been flagged for review.',
                data:    { status: 'FROZEN_DISPUTE' }
            });
        }

        // r15 hardening (audit P0, 2026-09-20): the reconciliation record
        // could not be established — the ENTIRE reservation rolled back
        // BEFORE any provider I/O (no debit, no canonical row). A
        // server-side failure must not masquerade as a client error.
        if (error.code === 'WITHDRAWAL_RECORD_CREATION_FAILED') {
            return res.status(503).json({
                success: false,
                code:   'WITHDRAWAL_RECORD_CREATION_FAILED',
                message: 'The withdrawal could not be recorded. Nothing was deducted and no payout was sent. Please try again or contact support.'
            });
        }

        // P0: the AZM fee-discount debit now runs inside the withdrawal
        // transaction — surface insufficient-AZM failures with the same
        // AZM_SPEND_FAILED contract the FE already handles.
        if (error.code === 'AZM_SPEND_FAILED') {
            // Thrown INSIDE the reservation transaction — the whole withdrawal
            // rolled back. Provably pre-economics: the key stays reusable.
            res.locals.financialClaimRelease = true;
            return res.status(400).json({
                success: false,
                code: 'AZM_SPEND_FAILED',
                message: error.message
            });
        }

        // DUST-SETTLEMENT GUARD (owner policy on #369): honest verdicts for
        // the two pre-economics refusals finance.service can throw. A missing
        // rate is server state (503, retryable, nothing deducted); dust is a
        // client-amount verdict (400, with the payable minimum so the client
        // can self-correct). Neither may surface as the generic internal
        // error — the user could not tell an amount fix from a retry.
        if (error.code === 'FIAT_RATE_UNAVAILABLE') {
            return res.status(503).json({
                success: false,
                code:    'FIAT_RATE_UNAVAILABLE',
                message: 'Current USDC/GHS retail exchange rate is unavailable. Nothing was deducted and no payout was created. Please try again shortly.',
                retryable: true
            });
        }
        if (error.code === 'DUST_SETTLEMENT') {
            return res.status(400).json({
                success: false,
                code:    'DUST_SETTLEMENT',
                message: error.message,
                data:    { minAmountUsdc: error.minAmountUsdc || null }
            });
        }

        // r42 WAVE-2: with the accepted response sent AT the commit boundary
        // and the post-response phase fully shielded above, an error reaching
        // THIS catch is provably PRE-COMMIT: the reservation transaction rolled
        // back, nothing was debited, no canonical row exists and no provider
        // I/O happened. The route's idempotency({ failurePolicy: 'RELEASE' })
        // disposition releases the claim, so the client may retry safely with
        // the SAME key; money can never move twice on it either way.
        return res.status(500).json({
            success: false,
            code:    'WITHDRAWAL_INTERNAL_ERROR',
            message: 'The withdrawal could not be completed. Nothing was deducted — please try again.',
        });
    }
};

// =============================================================================
// POST /api/withdraw/crypto
// Authenticated user withdraws USDC to an on-chain Polygon address.
//
// V2 Blueprint Mandate: The user bears 100% of the MATIC/POL network gas fee.
// The fee is deducted FROM the withdrawal amount so the user's availableBalance
// is debited by the full requested `amount`, but only `amount - gasFeeUsdc` is
// actually sent on-chain. The fee equivalent in USDC is computed using a live
// MATIC/USDC oracle rate (CoinGecko) with a safe fallback.
//
// V2 FIX: uses SystemHotWallet singleton instead of the removed SystemLedger.
// =============================================================================
exports.cryptoWithdrawal = async (req, res) => {
    const prisma             = req.app.get('prisma');
    const io                 = req.app.get('socketio');
    const emitBalanceUpdate  = req.app.get('emitBalanceUpdate');
    const emailService       = req.app.get('emailService');
    const smsService         = req.app.get('smsService');

    // §P.2: KMS-capable custody execution boundary. The ONLY external crypto
    // execution path — no raw Tatum payloads are constructed here, no fake tx
    // hashes exist, and the withdrawal may only reach COMPLETED on real chain
    // evidence (verified by the custody execution service, not by an HTTP 200).
    const custody = require('../services/tatumCustodyExecutionService');
    const { CustodyExecutionError } = require('../services/custodyExecutionErrors');

    try {
        const { amount, destination, network } = req.body;
        const userId = req.user.id;

        if (!amount || Number(amount) <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid withdrawal amount.' });
        }
        if (!destination) {
            return res.status(400).json({ success: false, message: 'Destination wallet address is required.' });
        }
        // Strict destination validation through the custody boundary (also
        // rejects zero address / token contract / hot wallet as destinations).
        const destAddress = custody.validateDestination(String(destination));

        // EXACT monetary amounts: the authoritative representation is integer
        // base units; every customer-facing Decimal below is derived from the
        // exact base units via an exact string (never binary floating point).
        // Floats that remain (fraud heuristics, alert thresholds, messages)
        // are non-authoritative risk-scoring/display semantics only.
        const amountBase = custody.toBaseUnits(amount); // throws on >6 decimals/NaN/negative/zero
        const amountFloat = parseFloat(amount); // NON-AUTHORITATIVE: fraud scoring/alerts only
        const amountExact = custody.baseUnitsToDecimalString(amountBase); // "100.123456"

        // Fraud detection check (non-blocking for alerts, blocking for BLOCK severity)
        const accountAgeMs = Date.now() - new Date(req.user.createdAt || req.user.created_at || Date.now()).getTime();
        const accountAgeHours = accountAgeMs / (1000 * 60 * 60);
        const fraudResult = await fraudService.evaluate({
            userId: req.user.id,
            type: 'WITHDRAWAL',
            amount: amountFloat,
            accountAgeHours,
        });
        if (!fraudResult.allowed) {
            logger.warn({ userId: req.user.id, rules: fraudResult.triggeredRules }, '[cryptoWithdrawal] Blocked by fraud detection');
            return res.status(403).json({
                success: false,
                message: 'Transaction blocked by security checks. Please contact support.',
                code: 'FRAUD_BLOCKED',
                triggeredRules: fraudResult.triggeredRules,
            });
        }

        // Double-Check before touching any balances
        await runDoubleCheck(prisma, userId);

        // ── Gas fee PRODUCT POLICY (unchanged: 100% user-borne estimate) ─────
        // This is a customer CHARGE, not a realized network cost. Actual
        // on-chain gas is recorded from chain evidence only (§P.2); the
        // estimate below never becomes "realized gas revenue".
        let maticUsdcRate = 0.55; // Safe fallback
        try {
            const oracleRes = await axios.get(
                'https://api.coingecko.com/api/v3/simple/price',
                { params: { ids: 'matic-network', vs_currencies: 'usd' }, timeout: 5000 }
            );
            maticUsdcRate = oracleRes.data?.['matic-network']?.usd || 0.55;
        } catch {
            logger.warn('[cryptoWithdrawal] Oracle unreachable — using fallback MATIC rate 0.55 USD');
        }

        const gasFeeUsdc = parseFloat((POLYGON_GAS_FEE_MATIC * maticUsdcRate).toFixed(6));
        const feeBaseUnits  = custody.toBaseUnits(gasFeeUsdc.toFixed(6));
        const payoutBaseUnits = amountBase - feeBaseUnits;
        if (payoutBaseUnits <= 0n) {
            return res.status(400).json({
                success: false,
                message: `Withdrawal amount (${amountExact} USDC) is too low to cover the Polygon network gas fee (~${gasFeeUsdc} USDC).`
            });
        }
        // EXACT net payout derived from base units — no Number()/1e6, no BigInt
        // division truncation, no binary floating point anywhere authoritative.
        const netPayoutExact = custody.baseUnitsToDecimalString(payoutBaseUnits);
        const feeExact = custody.baseUnitsToDecimalString(feeBaseUnits);

        // ── §P.2 EXECUTION GATE — fail closed BEFORE any debit ───────────────
        // Real broadcasting requires TATUM_PROVIDER=LIVE + TATUM_KMS_ENABLED
        // + TATUM_CRYPTO_EXECUTION_ENABLED. Absent any flag: no broadcast, no
        // fake success, no fake tx hash, and NO customer debit.
        const gate = custody.executionGateStatus();
        if (!gate.enabled) {
            return res.status(503).json({
                success: false,
                code: 'CRYPTO_EXECUTION_NOT_ENABLED',
                message: 'On-chain crypto execution is not enabled on this deployment. No funds were debited.'
            });
        }
        // Non-destructive capability preflight (signer identity, master hot
        // wallet configuration, treasury/hot consistency, canonical asset).
        const pre = await custody.preflight(prisma);
        if (!pre.readyForLiveExecution) {
            return res.status(503).json({
                success: false,
                code: 'CRYPTO_EXECUTION_NOT_CONFIGURED',
                message: 'On-chain crypto execution is misconfigured on this deployment. No funds were debited.',
                data: { checks: pre.checks }
            });
        }

        const hotWalletAddress = custody.getConfig().hotWalletAddress;

        // r42 WAVE-2: built once inside the reservation transaction; the original
        // response and any same-key replay are the same bytes (accepted/pending).
        let acceptedResponse = null;

        // ── ACID reservation: customer debit EXACTLY ONCE + durable execution ──
        // The ledger row starts PENDING with NO tx hash (hashes only ever come
        // from real provider/chain evidence). The CustodyExecution idempotency
        // key is derived from the ledger row, making the pair durable and
        // unique — a duplicate request can never double-debit.
        const result = await prisma.$transaction(async (tx) => {
            const user = await tx.user.findUnique({ where: { id: userId } });
            if (!user) throw new Error('User not found.');

            // EXACT decimal comparison/decrement — binary floating point is
            // never the authoritative financial quantity on this path.
            const requiredExact = new Prisma.Decimal(amountExact);

            // r25 — ATOMIC BALANCE CLAIM: the exact-Decimal pre-read above is
            // a fast-fail convenience, NOT the authority. A conditional
            // decrement on the SAME exact quantity makes the race against a
            // concurrent debit from any other financial endpoint deterministic:
            // exactly one winner per available USDC, and the loser rolls back
            // the ENTIRE transaction — no ledger row, no execution, no
            // history, no obligation, and never two custody executions that
            // together exceed the customer's available projection.
            const debit = await tx.user.updateMany({
                where: { id: userId, availableBalance: { gte: requiredExact } },
                data:  { availableBalance: { decrement: requiredExact } }
            });
            if (debit.count !== 1) {
                const err = new Error(
                    `Insufficient balance. Required: ${amountExact} USDC, ` +
                    `available: ${user.availableBalance.toFixed(6)} USDC.`
                );
                err.code = 'INSUFFICIENT_BALANCE';
                throw err;
            }

            // Synthetic treasury bookkeeping is intentionally unchanged (§P.3
            // will formalize custody accounting). The CustodyExecution record
            // is what later reconciles this against real chain evidence.
            //
            // The treasury debit is a CONDITIONAL, CHECK-armor-safe decrement.
            // Postgres evaluates CHECK constraints on the proposed INSERT row
            // BEFORE ON CONFLICT arbitration, so an upsert whose create branch
            // proposes a negative balance fails even when the singleton exists
            // (SystemHotWallet_balance_nonneg is live drift-remediation
            // armor). A never-funded or overdrawn synthetic treasury must
            // refuse the payout — the customer debit rolls back with it —
            // instead of manufacturing unbacked treasury debt.
            const treasuryDebit = await tx.systemHotWallet.updateMany({
                where: { id: 1, balance: { gte: new Prisma.Decimal(netPayoutExact) } },
                data:  { balance: { decrement: new Prisma.Decimal(netPayoutExact) } },
            });
            if (treasuryDebit.count !== 1) {
                throw new Error(
                    `Treasury hot wallet cannot cover the payout. Required: ${netPayoutExact} USDC.`
                );
            }
            await tx.systemProfitFees.upsert({
                where:  { id: 1 },
                update: { balance: { increment: new Prisma.Decimal(feeExact) } },
                create: { id: 1, balance: new Prisma.Decimal(feeExact) }
            });

            // PENDING — NO txHash. COMPLETED happens only on verified chain
            // evidence via the custody execution service.
            const txRecord = await tx.transactionHistory.create({
                data: {
                    userId:     userId,
                    type:       'WITHDRAWAL_CRYPTO',
                    amountUsdc: new Prisma.Decimal(netPayoutExact), // exact, from base units
                    feeUsdc:    new Prisma.Decimal(feeExact),       // exact, from base units
                    txHash:     null,
                    status:     'PENDING'
                }
            });

            const execution = await custody.createWithdrawalExecution(tx, {
                idempotencyKey: `withdrawal:${txRecord.id}`,
                transactionHistoryId: txRecord.id,
                userId,
                fromAddress: hotWalletAddress,
                toAddress: destAddress,
                amountBaseUnits: payoutBaseUnits,
                feeChargeBaseUnits: feeBaseUnits,
                metadata: {
                    customerDebitBaseUnits: String(amountBase),
                    netPayoutBaseUnits: String(payoutBaseUnits),
                    withdrawalAmountExact: amountExact,
                    gasFeeExact: feeExact,
                    netPayoutExact,
                },
            });

            // Estimated gas charge audit trail (customer charge policy, NOT a
            // realized network cost claim).
            await tx.adminProfitLog.create({
                data: {
                    amountUsdc:  new Prisma.Decimal(feeExact),
                    source:      'GAS_FEE_REVENUE',
                    relatedTxId: `crypto_withdraw_charge_${txRecord.id}`
                }
            });

            // §P.4 AUTHORITATIVE ACCOUNTING — inside the SAME reservation
            // transaction as the customer debit, the PENDING ledger row and
            // the CustodyExecution:
            //   D user:{id}:liability  — customer owed less (full amount)
            //   C restricted:reserves  — funds reserved for the pending
            //                            external execution
            // The restricted obligation is persisted and LINKED to the
            // execution identity. It is released ONLY on verified settlement
            // (settleExecution) or definitive pre-broadcast failure refund.
            // AMBIGUOUS outcomes stay RECONCILIATION_REQUIRED — the
            // obligation is NEVER auto-refunded.
            const withdrawalReservation = await ledger.post(tx, {
                idempotencyKey: `ledger:withdrawal:crypto:execution:${execution.id}`,
                entryType: 'CUSTODY_WITHDRAWAL',
                description: 'Crypto withdrawal reservation (customer debit; external execution pending)',
                reference: `custody-exec:${execution.id}`,
                userId,
                relatedEntity: 'custodyExecution',
                relatedEntityId: execution.id,
                metadata: { status: 'PENDING', transactionHistoryId: txRecord.id },
                lines: [
                    { account: `user:${userId}:liability`, debit: amountExact },
                    { account: 'restricted:reserves', credit: amountExact },
                ],
            });
            await restrictedObligations.createForPendingWithdrawal(tx, {
                sourceType: 'PENDING_CRYPTO_WITHDRAWAL',
                reference: `withdrawal:crypto:${execution.id}`,
                userId,
                amount: amountExact,
                asset: 'USDC',
                network: 'POLYGON',
                sourceEntity: 'custodyExecution',
                sourceEntityId: execution.id,
                ledgerTransactionId: withdrawalReservation.transaction.id,
                domainStateRef: {
                    custodyExecutionId: execution.id,
                    transactionHistoryId: txRecord.id,
                    customerDebitBaseUnits: String(amountBase),
                    netPayoutBaseUnits: String(payoutBaseUnits),
                    feeChargeBaseUnits: String(feeBaseUnits),
                },
            });

            // r42 WAVE-2 — the durable claim commits WITH the custody
            // reservation: customer debit + PENDING TransactionHistory +
            // CustodyExecution + ledger reservation + restricted obligation +
            // the COMMITTED FinancialOperation all land atomically. The stored
            // response is the deterministic accepted/pending fact set — TRUE
            // BEFORE any KMS/Tatum I/O (no submission status, no tx hash, no
            // provider outcome). KMS execution happens strictly after this
            // commit; same-key retries replay these exact bytes and can never
            // create a second debit, a second CustodyExecution, or a second
            // provider submission.
            acceptedResponse = {
                success: true,
                status: 'PENDING',
                message: 'Withdrawal accepted. The on-chain transfer is being processed and will complete once confirmed on Polygon.',
                data: {
                    status:            'PENDING',
                    executionId:       execution.id,
                    transactionId:     txRecord.id,
                    withdrawalAmount:  amountExact,      // exact, from base units
                    gasFeeMatic:       POLYGON_GAS_FEE_MATIC,
                    maticUsdcRate,
                    gasFeeUsdc,
                    netPayout:         netPayoutExact,   // exact, from base units
                    gasFeePolicy:      'USER_BEARS_100_PERCENT',
                    destination,
                    network:           network || 'Polygon',
                    newBalance:        user.availableBalance.minus(new Prisma.Decimal(amountExact)).toFixed(6),
                },
            };
            const _cryptoOperation = res.locals?.financialOperation || null;
            if (_cryptoOperation) {
                const committed = await tx.financialOperation.updateMany({
                    where: { id: _cryptoOperation.id, status: 'IN_PROGRESS' },
                    data: {
                        status: 'COMMITTED',
                        statusCode: 202,
                        responseBody: JSON.stringify(acceptedResponse), // WIRE text
                    },
                });
                if (committed.count !== 1) {
                    const err = new Error('Idempotency operation state conflict.');
                    err.code = 'IDEMPOTENCY_STATE_CONFLICT';
                    throw err;
                }
            }

            return { user, txRecord, execution };
        });

        // ── r42 WAVE-2: respond at the COMMIT BOUNDARY ──────────────────────
        // The custody reservation (and the FinancialOperation claim) committed.
        // External KMS/Tatum execution happens strictly AFTER this response:
        // the claim must never represent the provider submission, and the HTTP
        // response must be byte-identical to the stored replay. Final state is
        // owned by the CustodyExecution lifecycle + custodyRecoveryWorker +
        // chain-evidence settlement (status surface, receipts).
        res.status(202).json(acceptedResponse);

        // ── post-response external-execution phase (res-silent) ────────────
        // Outcomes below are recorded in durable custody state (RECONCILIATION_
        // REQUIRED marking, exactly-once refund, receipts) — never in HTTP.
        const _shield = {
            locals: res.locals,
            status() { return _shield; },
            json()   { return _shield; },
            setHeader() { return _shield; },
        };
        try {
            await (async (res) => {
        // ── Four-eye: durable pre-validation of the EXACT intended transfer ──
        // Verifies destination, token contract, exact base-unit amount, source
        // signer, and the customer withdrawal reference against the stored
        // execution before anything can be submitted to KMS.
        await custody.approveKmsRequest(prisma, {
            executionId: result.execution.id,
            expected: {
                kind:           'CUSTOMER_WITHDRAWAL',
                refId:          String(result.txRecord.id),
                userId,
                fromAddress:    hotWalletAddress,
                toAddress:      destAddress,
                contractAddress: custody.CANONICAL.contractAddress,
                amountBaseUnits: payoutBaseUnits,
            },
        });

        // ── Async external execution via KMS ─────────────────────────────────
        try {
            const submission = await custody.submitExecution(prisma, { executionId: result.execution.id });

            if (emitBalanceUpdate) await emitBalanceUpdate(userId);

            await audit(prisma, {
                userId,
                action: 'WITHDRAWAL_CRYPTO_INITIATED',
                targetType: 'USER',
                targetId: String(userId),
                ipAddress: req.ip,
                metadata: {
                    executionId: result.execution.id,
                    destination,
                    network: network || 'Polygon',
                    amountUsdc: amountFloat,
                    status: submission.status,
                },
            });

            // NO success/completion claim here: the transfer is in flight. No
            // receipt is sent until settlement produces real chain evidence.
            return res.status(202).json({
                success: true,
                message: 'Withdrawal accepted. The on-chain transfer is being processed and will complete once confirmed on Polygon.',
                data: {
                    status:            'PENDING',
                    executionId:       result.execution.id,
                    transactionId:     result.txRecord.id,
                    withdrawalAmount:  amountExact,      // exact, from base units
                    gasFeeMatic:       POLYGON_GAS_FEE_MATIC,
                    maticUsdcRate,
                    gasFeeUsdc,
                    netPayout:         netPayoutExact,   // exact, from base units
                    gasFeePolicy:      'USER_BEARS_100_PERCENT',
                    destination,
                    network:           network || 'Polygon',
                    newBalance:        result.user.availableBalance.minus(new Prisma.Decimal(amountExact)).toFixed(6),
                }
            });
        } catch (execErr) {
            // ── Ambiguous external outcome (timeout/network/5xx/unusable
            // evidence): the service already marked the execution
            // RECONCILIATION_REQUIRED. NEVER auto-refund — reconciliation must
            // first prove no transfer happened. The customer's funds stay
            // reserved against the PENDING ledger row.
            if (!(execErr instanceof CustodyExecutionError) || !execErr.definitivePreBroadcast) {
                logger.error({ err: execErr.message, executionId: result.execution.id },
                    '[cryptoWithdrawal] AMBIGUOUS execution outcome — reconciliation required, NO auto-refund');
                if (io) {
                    io.to('admin_ops_room').emit('admin_alert', {
                        type: 'CRYPTO_WITHDRAWAL_RECONCILIATION_REQUIRED',
                        userId,
                        executionId: result.execution.id,
                        transactionId: result.txRecord.id,
                        detail: 'Provider outcome unknown — funds stay reserved until reconciliation proves what happened.',
                        timestamp: new Date().toISOString()
                    });
                }
                if (emitBalanceUpdate) await emitBalanceUpdate(userId);
                return res.status(202).json({
                    success: true,
                    message: 'Withdrawal accepted and is being verified with the network. You will be notified once the transfer is confirmed.',
                    data: {
                        status: 'PENDING',
                        reconciliationRequired: true,
                        transactionId: result.txRecord.id,
                        destination
                    }
                });
            }

            // ── DEFINITIVE pre-broadcast failure: exactly-once refund, atomic
            // with the execution's FAILED transition (conditional transition
            // guarantees a retry/repeat can never double-refund).
            const fail = await custody.failWithdrawalExecution(prisma, {
                executionId: result.execution.id,
                errorClass: execErr.errorClass,
                errorMessage: execErr.message,
                refund: async (tx) => {
                    // EXACT refund amounts derived from the same base units
                    // that produced the debit — no floating-point drift.
                    await tx.user.update({
                        where: { id: userId },
                        data:  { availableBalance: { increment: new Prisma.Decimal(amountExact) } }
                    });
                    // §P.4 authoritative reversal — atomic with the refund
                    // projection credit and the FAILED execution transition.
                    // Applies ONLY when the §P.4 reservation exists (legacy
                    // executions have no ledger truth to reverse):
                    //   D restricted:reserves — reservation returns
                    //   C user:{id}:liability — customer owed the refund
                    // Exactly-once: the reservation posting cannot exist
                    // twice, and the obligation cancel is a conditional
                    // single-winner claim.
                    const reservation = await tx.restrictedObligation.findFirst({
                        where: { reference: `withdrawal:crypto:${result.execution.id}`, status: 'ACTIVE' },
                    });
                    if (!reservation) return; // legacy execution — no ledger truth to reverse
                    const reversal = await ledger.post(tx, {
                        idempotencyKey: `ledger:withdrawal:crypto:refund:${result.execution.id}`,
                        entryType: 'CUSTODY_WITHDRAWAL',
                        description: 'Crypto withdrawal refund — definitive pre-broadcast failure',
                        reference: `custody-exec:${result.execution.id}`,
                        userId,
                        relatedEntity: 'custodyExecution',
                        relatedEntityId: result.execution.id,
                        metadata: { status: 'REFUNDED' },
                        lines: [
                            { account: 'restricted:reserves', debit: amountExact },
                            { account: `user:${userId}:liability`, credit: amountExact },
                        ],
                    });
                    await restrictedObligations.cancelOnReversal(tx, {
                        reference: `withdrawal:crypto:${result.execution.id}`,
                        releaseLedgerTransactionId: reversal.transaction.id,
                    });
                    await tx.systemHotWallet.update({
                        where: { id: 1 },
                        data:  { balance: { increment: new Prisma.Decimal(netPayoutExact) } }
                    });
                    await tx.systemProfitFees.update({
                        where: { id: 1 },
                        data:  { balance: { decrement: new Prisma.Decimal(feeExact) } }
                    });
                    await tx.transactionHistory.update({
                        where: { id: result.txRecord.id },
                        data:  { status: 'FAILED' }
                    });
                    await tx.adminProfitLog.create({
                        data: {
                            // CHECK armor (APL_amountUsdc_nonneg) forbids negative
                            // rows on migration-deployed DBs: record the POSITIVE
                            // fee magnitude; the crypto_withdraw_refund_* tx id
                            // and the systemProfitFees decrement above carry the
                            // reversal semantics.
                            amountUsdc:   new Prisma.Decimal(feeExact),
                            source:       'GAS_FEE_REVENUE',
                            relatedTxId:  `crypto_withdraw_refund_${result.txRecord.id}`,
                            isSubsidized: true
                        }
                    });
                },
            });

            if (emitBalanceUpdate) await emitBalanceUpdate(userId);

            if (fail.failed && emailService && result.user && result.user.email) {
                const recipient = result.user;
                setImmediate(() => {
                    emailService.sendWithdrawalReceipt(recipient, {
                        kind:           'crypto_refund',
                        amount:         amountFloat,
                        refundedAmount: amountFloat,
                        destination,
                        network:        network || 'Polygon',
                        reason:         execErr.message || 'On-chain broadcast was rejected by the gateway.'
                    }).catch(() => { /* swallowed inside service */ });
                });
            }
            if (fail.failed && smsService && result.user && result.user.phoneNumber && result.user.phoneVerified
                && amountFloat >= SMS_LARGE_WITHDRAWAL_THRESHOLD) {
                const ph = result.user.phoneNumber;
                setImmediate(() => {
                    smsService.sendWithdrawalConfirmation(ph, {
                        kind:   'crypto_refunded',
                        amount: amountFloat,
                        reason: execErr.message || 'On-chain broadcast was rejected.'
                    }).catch(() => {});
                });
            }

            return res.status(502).json({
                success: false,
                message: 'On-chain broadcast was rejected. Your USDC has been refunded.',
                data:    { gatewayError: execErr.message, refunded: amountExact }
            });
        }
            })(_shield);
        } catch (phaseErr) {
            // Unexpected failure in the post-response execution phase. The
            // reservation committed and the client holds the accepted response;
            // the durable CustodyExecution row keeps the operation recoverable
            // by custodyRecoveryWorker without a second customer debit.
            logger.error({ err: phaseErr, executionId: result.execution.id }, '[cryptoWithdrawal] post-response phase failure — execution stays durable, operators alerted');
            try {
                await recordReconciliationExceptionLoud(prisma, {
                    entityType: 'CUSTODY_EXECUTION',
                    entityId: String(result.execution.id),
                    reference: `custody-exec:${result.execution.id}`,
                    reason: 'CRYPTO_POST_RESPONSE_PHASE_FAILURE',
                    details: { error: phaseErr.message, stage: 'POST_RESPONSE_KMS_PHASE' },
                }, {
                    escalate: async () => {
                        if (io) io.to('admin_ops_room').emit('admin_alert', {
                            type: 'CRYPTO_WITHDRAWAL_POST_RESPONSE_PHASE_FAILURE',
                            executionId: result.execution.id,
                            timestamp: new Date().toISOString(),
                        });
                    },
                });
            } catch (recordErr) {
                logger.error({ err: recordErr }, '[cryptoWithdrawal] post-response exception record failed');
            }
        }
        return;

    } catch (error) {
        logger.error({ err: error }, '[cryptoWithdrawal] error');

        if (error.message.includes('[DoubleCheck]')) {
            try {
                await prisma.transactionHistory.create({
                    data: {
                        userId:     req.user.id,
                        type:       'WITHDRAWAL_CRYPTO',
                        amountUsdc: parseFloat(req.body.amount) || 0,
                        feeUsdc:    0,
                        status:     'FROZEN_DISPUTE'
                    }
                });
            } catch (freezeErr) {
                logger.error({ err: freezeErr }, '[cryptoWithdrawal] Failed to write freeze record');
            }

            return res.status(403).json({
                success: false,
                message: 'Withdrawal frozen: Ledger inconsistency detected. Your request has been flagged for review.',
                data:    { status: 'FROZEN_DISPUTE' }
            });
        }

        // Custody-boundary validation failures (destination/amount) are client
        // errors; everything else is a plain rejection.
        if (error instanceof CustodyExecutionError
            && (error.errorClass === 'INVALID_DESTINATION' || error.errorClass === 'INVALID_ASSET')) {
            return res.status(400).json({ success: false, message: error.message });
        }

        return res.status(400).json({ success: false, message: error.message });
    }
};

// =============================================================================
// GET /api/withdraw/status/:reference   (auth — owner only)
// Backend half of the real-time withdrawal progress popup. The Flutter
// WithdrawalProgressSheet polls this every 5s as a fallback for when the
// Socket.IO `withdrawal_progress` event is missed (Moolre down / network blip).
//
// `reference` is the canonical idempotency UUID minted in fiatWithdrawal and
// stored as TransactionHistory.txHash. We map the TransactionHistory.status
// onto a user-facing {stage,label,pct} triple. We additionally try to locate
// the mirror Withdrawal row (correlated by userId + amount + ±5s window, the
// same correlation the reconciliation worker uses) for admin/provider context.
// =============================================================================
exports.getWithdrawalStatus = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const { reference } = req.params;
        if (!reference) {
            return res.status(400).json({ success: false, code: 'BAD_REQUEST', message: 'reference is required.' });
        }

        // Only return status for a withdrawal that belongs to the requester.
        const tx = await prisma.transactionHistory.findFirst({
            where: {
                txHash: reference,
                userId: req.user.id,
                type:   'WITHDRAWAL_FIAT'
            }
        });

        if (!tx) {
            return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'No withdrawal found for that reference.' });
        }

        // Resolve the mirror Withdrawal row through the DURABLE link the fiat
        // reservation writes (Withdrawal.transactionHistoryId -> tx.id) — never
        // by userId + amount + a wall-clock window, which can mis-associate
        // two same-user withdrawals of the same amount created seconds apart.
        // Non-fatal: pre-bridge rows simply omit provider context.
        let withdrawalRow = null;
        try {
            withdrawalRow = await prisma.withdrawal.findFirst({
                where: { transactionHistoryId: tx.id },
            });
        } catch (_) { /* non-fatal — provider context simply omitted */ }

        // Map TransactionHistory.status → user-facing progress triple.
        const STAGE_MAP = {
            PENDING:   { stage: 'PROCESSING', label: 'Sending to your MoMo wallet...', pct: 40 },
            COMPLETED: { stage: 'COMPLETED',  label: 'Money sent successfully!',       pct: 100 },
            FAILED:    { stage: 'FAILED',     label: 'Transfer failed. Refund issued.', pct: 0 },
        };
        const mapped = STAGE_MAP[tx.status] || { stage: 'PROCESSING', label: 'Processing...', pct: 20 };

        // The Withdrawal model stores no providerTxId column today; expose it as
        // null until reconciliation persists it, so the Flutter contract is stable.
        const providerTxId = (withdrawalRow && withdrawalRow.providerTxId) || null;

        return res.status(200).json({
            success:      true,
            reference,
            status:       tx.status,
            stage:        mapped.stage,
            label:        mapped.label,
            pct:          mapped.pct,
            // USDC, not GHS — the withdrawal is denominated in USDC and the
            // MoMo payout quote lives on the Withdrawal row's service metadata.
            amountUsdc:    tx.amountUsdc != null ? Number(tx.amountUsdc) : null,
            recipient:    withdrawalRow ? withdrawalRow.destination : null,
            providerTxId,
            updatedAt:    tx.createdAt ? tx.createdAt.toISOString() : null
        });
    } catch (error) {
        logger.error({ err: error }, '[getWithdrawalStatus] error');
        return res.status(500).json({ success: false, code: 'SERVER_ERROR', message: error.message });
    }
};

// ═══════════════════════════════════════════════════════════════════════════
// NATIVE-GHS PAYOUT SURFACE (issue #389, withdrawal workstream)
//
// GHS is denominated, debited, reserved and dispatched in GHS. No rate is
// consulted anywhere in a GHS-only payout; the ONLY rate in this flow belongs
// to an explicit, quoted, consented USDC→GHS shortfall conversion.
//
// Reuses the canonical state machine end to end: the reservation transaction
// commits the FinancialOperation claim (COMMITTED, 202 body) inside the same
// economics as the GHS debit, the P5-D liquidity claim and the Withdrawal
// mirror; dispatch happens AFTER the response and claims PENDING→DISPATCHING
// exactly once (single winner vs worker/admin/webhook).
// ═══════════════════════════════════════════════════════════════════════════

const nativeGhsWithdrawalService = require('../src/services/nativeGhsWithdrawalService');
const ghsFundingPlanner = require('../src/services/ghsFundingPlanner');

const _ghsErrorStatus = (code) => {
    switch (code) {
        case 'GHS_AMOUNT_INVALID':
        case 'GHS_AMOUNT_REQUIRED':
        case 'GHS_AMOUNT_PRECISION':
            return 400;
        case 'GHS_INSUFFICIENT_BALANCE':
        case 'USDC_INSUFFICIENT_BALANCE':
        case 'NATIVE_GHS_QUOTE_INTENT_MISMATCH':
        case 'NATIVE_GHS_QUOTE_INVALID':
        // WP-C: the platform cannot evidence the GHS a shortfall conversion would
        // create. 409 (the request is well-formed, the server's state forbids it),
        // matching GHS_CHECKOUT_UNAVAILABLE's convention rather than 400/500.
        case 'NATIVE_GHS_SHORTFALL_BACKING_UNAVAILABLE':
            return 409;
        case 'BANK_FEE_POLICY_UNEVIDENCED':
        case 'NATIVE_GHS_LIQUIDITY_AUTHORITY_REQUIRED':
        case 'RATE_UNAVAILABLE':
        case 'QUOTE_RATE_UNAVAILABLE':
            return 503;
        case 'FIAT_POOL_INSUFFICIENT':
            return 503;
        case 'QUOTE_ALREADY_CONSUMED':
        case 'QUOTE_EXPIRED':
        case 'QUOTE_WRONG_OWNER':
            return 409;
        default:
            return 400;
    }
};

const _resolveGhsDestination = async (prisma, userId, { destination, savedAccountId }) => {
    if (savedAccountId) {
        const saved = await prisma.savedMomoAccount.findUnique({ where: { id: savedAccountId } });
        if (!saved || saved.userId !== userId) {
            return { ok: false, status: 404, body: { success: false, code: 'SAVED_ACCOUNT_NOT_FOUND', message: 'Saved account not found.' } };
        }
        return { ok: true, destination: saved.phoneNumber || saved.accountNumber, network: saved.network || null };
    }
    const dest = String(destination || '').trim();
    if (!dest || dest.length < 9) {
        return { ok: false, status: 400, body: { success: false, code: 'DESTINATION_REQUIRED', message: 'A payout destination phone number is required.' } };
    }
    return { ok: true, destination: dest, network: null };
};

/// §P0-2 BANK PREVIEW + QUOTE (no money mutation). The BANK rail needed this:
/// a bank payout that native GHS cannot cover answers
/// GHS_SHORTFALL_QUOTE_REQUIRED, and there was no way to obtain the quote it
/// demands. Everything the digest binds is resolved SERVER-SIDE here from the
/// owner's persisted beneficiary — never a client-supplied fingerprint, bank
/// code or snapshot.
exports.bankFundingPlan = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const enabled = await nativeGhsWithdrawalService.isNativeGhsWithdrawalEnabled(prisma);
        if (!enabled) {
            return res.status(503).json({ success: false, code: 'NATIVE_GHS_WITHDRAWAL_DISABLED', message: 'Native-GHS withdrawals are not enabled.' });
        }
        // §P0 A QUOTE IS A PROMISE TO PAY. Never mint an executable customer
        // consent for a rail whose payout capability is disabled: the customer
        // would consent to a payout that cannot happen.
        if (!bankPayoutIsAvailable(req.app.get('moolreBankPayoutPort'))) {
            return res.status(503).json({
                success: false,
                code: 'BANK_PAYOUT_CAPABILITY_UNAVAILABLE',
                message: 'Bank payouts are not available right now, so no quote was issued. Nothing was debited.',
            });
        }
        // 1. the beneficiary is the OWNER's, and must be ACTIVE.
        let bank;
        try {
            bank = await savedBankBeneficiaryService.revealForPayout(prisma, req.user.id, req.body.beneficiaryId);
        } catch (beneficiaryError) {
            const notFound = beneficiaryError.code === 'BENEFICIARY_NOT_FOUND';
            return res.status(notFound ? 404 : 422).json({
                success: false,
                code: beneficiaryError.code || 'BENEFICIARY_UNAVAILABLE',
                message: beneficiaryError.message,
            });
        }
        // 2. and it must be PROVIDER-verified: a quote is a consent to pay THIS
        // payee, and an unverified payee cannot be paid at all.
        try {
            savedBankBeneficiaryService.assertPayableVerification(bank);
        } catch (verificationError) {
            return res.status(422).json({
                success: false,
                code: verificationError.code || 'BENEFICIARY_NOT_VERIFIED',
                message: verificationError.message,
            });
        }
        // 3. the SAME fee policy the payout will charge. A quote that cannot
        // state the exact debit must not be minted.
        const feePolicy = nativeGhsWithdrawalService.bankPayoutFeePolicy();
        if (!feePolicy) {
            const configured = String(process.env.BANK_PAYOUT_FEE_GHS ?? '').trim();
            const nonZero = configured !== '' && !/^0*(\.0+)?$/.test(configured);
            return res.status(503).json({
                success: false,
                code: nonZero ? 'BANK_FEE_POLICY_UNAPPROVED' : 'BANK_FEE_POLICY_UNEVIDENCED',
                message: 'Bank payouts are not enabled, so no quote can be issued. Nothing was debited.',
            });
        }
        const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { nativeGhsBalance: true, availableBalance: true } });
        const plan = ghsFundingPlanner.planGhsPayoutFunding({
            amountGhs: req.body.amountGhs,
            feeGhs: feePolicy.feeGhs,
            availableNativeGhs: user?.nativeGhsBalance ?? 0,
        });
        // 4. identity from the PERSISTED record: the acceptance-time HMAC
        // fingerprint of the account number plus the bank code. Digits are only
        // unique within a bank, so the code is part of the payee.
        const beneficiaryIdentity = ghsFundingPlanner.destinationIdentityOf({
            destinationType: 'BANK',
            destinationSnapshot: {
                fingerprint: savedBankBeneficiaryService.fingerprint(bank.accountNumber),
                bankCode: bank.bankCode,
            },
            beneficiaryId: bank.id,
        });
        if (!plan.requiresQuote) {
            return res.status(200).json({
                success: true,
                plan,
                quote: null,
                usdcBalanceExact: new Prisma.Decimal(user?.availableBalance ?? 0).toFixed(8),
                beneficiary: {
                    id: bank.id, bankCode: bank.bankCode, bankName: bank.bankName,
                    accountNumberMasked: bank.accountNumberMasked, accountNameVerified: bank.accountNameVerified === true,
                },
            });
        }
        const quote = await ghsFundingPlanner.quoteGhsShortfall({
            prisma,
            marketOracle: req.app.get('marketOracle'),
            userId: req.user.id,
            shortfallGhs: plan.shortfallGhs,
            intent: {
                rail: 'BANK',
                recipientGhs: plan.recipientGhs,
                feeGhs: plan.feeGhs,
                destinationIdentity: beneficiaryIdentity,
            },
        });
        return res.status(200).json({
            success: true,
            plan,
            quote,
            usdcBalanceExact: new Prisma.Decimal(user?.availableBalance ?? 0).toFixed(8),
            beneficiary: {
                id: bank.id, bankCode: bank.bankCode, bankName: bank.bankName,
                accountNumberMasked: bank.accountNumberMasked, accountNameVerified: bank.accountNameVerified === true,
            },
        });
    } catch (error) {
        logger.error({ err: error, userId: req.user?.id }, '[bankFundingPlan] error');
        return res.status(_ghsErrorStatus(error.code)).json({ success: false, code: error.code || 'SERVER_ERROR', message: error.message });
    }
};

/// PREVIEW + QUOTE (no mutation of money): what would this payout need?
exports.ghsFundingPlan = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const enabled = await nativeGhsWithdrawalService.isNativeGhsWithdrawalEnabled(prisma);
        if (!enabled) {
            return res.status(503).json({ success: false, code: 'NATIVE_GHS_WITHDRAWAL_DISABLED', message: 'Native-GHS withdrawals are not enabled.' });
        }
        const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { nativeGhsBalance: true, availableBalance: true } });
        const plan = ghsFundingPlanner.planGhsPayoutFunding({
            amountGhs: req.body.amountGhs,
            feeGhs: 0,
            availableNativeGhs: user?.nativeGhsBalance ?? 0,
        });
        if (!plan.requiresQuote) {
            return res.status(200).json({ success: true, plan, quote: null, usdcBalanceExact: new Prisma.Decimal(user?.availableBalance ?? 0).toFixed(8) });
        }
        // Executable quote through the ONE canonical authority. Fail closed if
        // no fresh canonical rate exists — never a display/fallback rate.
        // §P1-2 the quote is minted for THIS payout, not for "a payout needing
        // this shortfall". Declaring the destination in the preview body binds
        // the consent to a payee; omitting it keeps the quote amount-only, and
        // it then cannot be spent on a payout that names one.
        const declaredRail = String(req.body.destinationType || 'MOMO').toUpperCase();
        // Resolve the payee exactly as the payout route will, so a quote taken
        // against a SAVED account is bound to the number that will be paid
        // (not to the saved-account id, which never reaches the payout).
        let declaredDestination = req.body.destination ?? null;
        if (req.body.savedAccountId) {
            const resolved = await _resolveGhsDestination(prisma, req.user.id, {
                destination: req.body.destination,
                savedAccountId: req.body.savedAccountId,
            });
            if (!resolved.ok) {
                return res.status(resolved.status).json(resolved.body);
            }
            declaredDestination = resolved.destination;
        }
        // WP-C: the preview states the shortfall and why it is NOT executable.
        // It deliberately does not mint a quote: a quote the execution service
        // will refuse is a lie with an expiry date.
        if (ghsFundingPlanner.SHORTFALL_EXECUTION_ENABLED === false) {
            return res.status(200).json({
                success: true,
                plan,
                quote: null,
                shortfallFunding: {
                    executable: false,
                    code: ghsFundingPlanner.SHORTFALL_BACKING_UNAVAILABLE_CODE,
                    message: ghsFundingPlanner.SHORTFALL_BACKING_UNAVAILABLE_MESSAGE,
                },
                usdcBalanceExact: new Prisma.Decimal(user?.availableBalance ?? 0).toFixed(8),
            });
        }
        const quote = await ghsFundingPlanner.quoteGhsShortfall({
            prisma,
            marketOracle: req.app.get('marketOracle'),
            userId: req.user.id,
            shortfallGhs: plan.shortfallGhs,
            intent: {
                rail: declaredRail,
                recipientGhs: plan.recipientGhs,
                feeGhs: plan.feeGhs,
                // §P1-4 EVIDENCE IS SERVER-OWNED. A client-supplied
                // destinationSnapshot or beneficiaryId is not read here: a
                // caller could then bind a quote to a payee fingerprint it
                // asserted rather than one the server resolved.
                destinationIdentity: ghsFundingPlanner.destinationIdentityOf({
                    destinationType: declaredRail,
                    destination: declaredDestination,
                }),
            },
        });
        return res.status(200).json({ success: true, plan, quote, usdcBalanceExact: new Prisma.Decimal(user?.availableBalance ?? 0).toFixed(8) });
    } catch (error) {
        logger.error({ err: error, userId: req.user?.id }, '[ghsFundingPlan] error');
        return res.status(_ghsErrorStatus(error.code)).json({ success: false, code: error.code || 'SERVER_ERROR', message: error.message });
    }
};

exports.ghsWithdrawal = async (req, res) => {
    const prisma = req.app.get('prisma');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');
    const payoutDispatcher = req.app.get('paymentFailoverService') || req.app.get('mtnDisbursementService');
    try {
        const enabled = await nativeGhsWithdrawalService.isNativeGhsWithdrawalEnabled(prisma);
        if (!enabled) {
            res.locals.financialClaimRelease = true;
            return res.status(503).json({ success: false, code: 'NATIVE_GHS_WITHDRAWAL_DISABLED', message: 'Native-GHS withdrawals are not enabled.' });
        }
        const userId = req.user.id;
        const target = await _resolveGhsDestination(prisma, userId, req.body);
        if (!target.ok) {
            res.locals.financialClaimRelease = true;
            return res.status(target.status).json(target.body);
        }
        const network = req.body.network || target.network;

        // §P0-1 RISK GATE. This used to call evaluate() with `action:
        // 'WITHDRAWAL_GHS'` and read `.blocked`: the engine keys on `type` and
        // answers `allowed`, so no rule ran and no answer was read, and a failed
        // evaluation was logged and ignored. It is now the shared asset-aware
        // seam, and it refuses BEFORE any debit, quote consumption, reservation
        // or dispatch.
        // The amount is put into EXACT pesewas BEFORE any risk decision. The
        // input contract accepts a string or a number, so `Number(...)` here
        // could carry float noise into a threshold comparison; a value that is
        // not exact pesewas is refused instead of silently rounded.
        let riskAmountExact;
        try {
            riskAmountExact = nativeGhsWithdrawalService.toExactPesewa(req.body.amountGhs).toFixed(2);
        } catch (amountError) {
            res.locals.financialClaimRelease = true;
            return res.status(422).json({
                success: false,
                code: amountError.code || 'NATIVE_GHS_AMOUNT_INVALID',
                message: amountError.message || 'That amount is not a valid GHS pesewa figure.',
            });
        }
        const risk = await payoutRiskGate.evaluatePayoutRisk({
            userId,
            amount: riskAmountExact,
            asset: 'GHS',
            destination: target.destination,
            rail: 'MOMO',
            // No account age is passed: the gate reads User.createdAt from the
            // database, so a JWT without createdAt cannot skip the rule.
            channel: 'NATIVE_GHS_MOMO',
            db: prisma,
        });
        if (!risk.ok) {
            res.locals.financialClaimRelease = true;
            return res.status(risk.status).json({
                success: false,
                code: risk.code,
                message: risk.message,
                // Operator-visible refusal evidence: which rules fired, or which
                // parts of the GHS risk policy are missing.
                data: risk.rules
                    ? { rules: risk.rules }
                    : (risk.policyGaps ? { policyGaps: risk.policyGaps, policyMissing: risk.policyMissing } : undefined),
            });
        }

        // Funding plan first: a genuine shortfall REQUIRES an explicit,
        // consented quote. Equal amounts mean the quote covers it EXACTLY.
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { nativeGhsBalance: true } });
        // §P0-2 the plan must use the fee the QUOTE was minted with, or the
        // shortfall the customer consented to and the shortfall we recompute
        // would differ by the fee.
        // §6 MoMo IS NOT THE BANK RAIL. This plan funds a MoMo payout and the
        // service will charge the MoMo fee policy; reading the BANK policy here
        // made a BANK_PAYOUT_FEE_GHS value — or its absence — change a MoMo
        // quote and its consent-bound shortfall. Cross-rail pricing is not a
        // configuration detail, it is a different contract.
        const momoFeePolicy = nativeGhsWithdrawalService.momoPayoutFeePolicy();
        const plan = ghsFundingPlanner.planGhsPayoutFunding({
            amountGhs: req.body.amountGhs,
            feeGhs: momoFeePolicy.feeGhs,
            availableNativeGhs: user?.nativeGhsBalance ?? 0,
        });
        if (plan.requiresQuote && !req.body.quoteId) {
            res.locals.financialClaimRelease = true;
            return res.status(409).json({
                success: false,
                code: 'GHS_SHORTFALL_QUOTE_REQUIRED',
                message: 'Native GHS does not cover this withdrawal. Request a shortfall quote and consent to it before retrying.',
                plan,
            });
        }

        const reference = randomUUID();
        let acceptedResponse = null;
        const facts = await nativeGhsWithdrawalService.processNativeGhsWithdrawal(
            prisma,
            userId,
            {
                amountGhs: req.body.amountGhs,
                destination: target.destination,
                network,
                reference,
                quoteId: req.body.quoteId || null,
                // §P1-4 the accepted destination is recorded as evidence, built
                // here from server-side facts. req.body.destinationSnapshot is
                // deliberately NOT read: a payout must never be described by a
                // snapshot the payer wrote.
                destinationType: 'MOMO',
                destinationSnapshot: nativeGhsWithdrawalService.buildMomoDestinationSnapshot({
                    destination: target.destination,
                    network,
                }),
            },
            {
                commitOperationClaimInTransaction: async (tx, f) => {
                    acceptedResponse = {
                        success: true,
                        status: 'PENDING',
                        message: 'Native-GHS withdrawal accepted. The payout is being processed — track it with this reference.',
                        reference,
                        data: {
                            reference,
                            status: 'PENDING',
                            asset: 'GHS',
                            settlementCurrency: nativeGhsWithdrawalService.SETTLEMENT_CURRENCY,
                            withdrawalId: f.withdrawalRecord?.id ?? null,
                            transactionId: f.txRecord.id,
                            amountGhs: f.recipientGhsExact,
                            feeGhs: f.feeGhsExact,
                            totalDebitGhs: f.totalDebitGhsExact,
                            feePolicy: nativeGhsWithdrawalService.GHS_NATIVE_FEE_POLICY,
                            funding: f.funding ?? { mode: 'GHS_ONLY' },
                            nativeGhsBalance: f.nativeGhsBalanceExact,
                            network: network || null,
                            destination: target.destination,
                            destinationEvidence: {
                                masked: nativeGhsWithdrawalService.buildMomoDestinationSnapshot({
                                    destination: target.destination, network,
                                }).destinationMasked,
                                accountNameVerified: false,
                                note: 'Mobile money payouts are not name-checked at acceptance; the masked number above is what was accepted.',
                            },
                        },
                    };
                    const operation = res.locals?.financialOperation || null;
                    if (!operation) return;
                    const committed = await tx.financialOperation.updateMany({
                        where: { id: operation.id, status: 'IN_PROGRESS' },
                        data: { status: 'COMMITTED', statusCode: 202, responseBody: JSON.stringify(acceptedResponse) },
                    });
                    if (committed.count !== 1) {
                        const err = new Error('Idempotency operation state conflict.');
                        err.code = 'IDEMPOTENCY_STATE_CONFLICT';
                        throw err;
                    }
                },
            }
        );

        // Response emitted AT/BEFORE the commit boundary; dispatch follows.
        res.status(202).json(acceptedResponse);
        if (typeof emitBalanceUpdate === 'function') {
            try { emitBalanceUpdate(userId); } catch (_) { /* socket best-effort */ }
        }

        const dispatch = await nativeGhsWithdrawalService.dispatchNativeGhsWithdrawal(prisma, {
            reference,
            amountGhsExact: facts.recipientGhsExact,
            destination: target.destination,
            network,
            dispatcher: payoutDispatcher,
        });
        if (dispatch.reason === 'DISPATCH_CLAIM_LOST' || dispatch.reason === 'DISPATCHER_UNAVAILABLE') {
            logger.warn({ reference, dispatch }, '[ghsWithdrawal] dispatch deferred (single-winner claim / dispatcher binding)');
        }
        if (dispatch.reason === 'PROVIDER_REJECTED') {
            logger.warn({ reference, dispatch }, '[ghsWithdrawal] provider rejected pre-dispatch — reversed once');
        }
        return undefined;
    } catch (error) {
        logger.error({ err: error, userId: req.user?.id }, '[ghsWithdrawal] error');
        if (!res.headersSent) {
            return res.status(_ghsErrorStatus(error.code)).json({ success: false, code: error.code || 'SERVER_ERROR', message: error.message });
        }
        return undefined;
    }
};

// ═══════════════════════════════════════════════════════════════════════════
// BANK PAYOUT SURFACE (issue #389 section 4, withdrawal workstream)
//
// Explicitly typed BANK destination — never inferred. The provider call is
// §P0 BANK CAPABILITY BEFORE ECONOMICS. "The method exists" is not "the rail can
// pay out": an adapter can expose initiateBankTransfer while its payout
// capability is disabled by configuration (no credentials, no source account, an
// unapproved host, provider mode 'disabled'). Every bank entry point therefore
// asks the adapter what it can actually do, and a capability that cannot be
// PROVEN is unavailable. Refusing here costs the customer a retry; refusing
// later costs them their money.
function bankPayoutIsAvailable(port) {
    // BOTH capabilities, at BOTH entry points. The rail cannot pay a destination
    // it is unable to re-validate immediately before the transfer, so a port
    // that can initiate but cannot validate is NOT available: accepting its
    // quote would reserve customer funds for a payout the dispatcher must then
    // refuse.
    if (!port
        || typeof port.capabilities !== 'function'
        || typeof port.initiateBankTransfer !== 'function'
        || typeof port.validateBankAccount !== 'function') {
        return false;
    }
    try {
        const caps = port.capabilities();
        return caps?.canInitiateBankPayout === true && caps?.canValidateBankAccount === true;
    } catch (_) {
        return false;
    }
}

// delegated to the INJECTED `moolreBankPayoutPort` (the adapter workstream's adapter, not
// edited here); when that capability is not bound the route refuses 503 with
// ZERO mutation instead of guessing a rail. Economics, operation identity,
// reservation, state machine, reversal and reconciliation are the SAME
// authorities the MoMo GHS leg uses.
// ═══════════════════════════════════════════════════════════════════════════
exports.bankWithdrawal = async (req, res) => {
    const prisma = req.app.get('prisma');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');
    const bankPort = req.app.get('moolreBankPayoutPort');
    try {
        const enabled = await nativeGhsWithdrawalService.isNativeGhsWithdrawalEnabled(prisma);
        if (!enabled) {
            res.locals.financialClaimRelease = true;
            return res.status(503).json({ success: false, code: 'NATIVE_GHS_WITHDRAWAL_DISABLED', message: 'Native-GHS withdrawals are not enabled.' });
        }
        // Capability-first: a missing OR DISABLED rail is a configuration fact,
        // not a customer error — refuse BEFORE any money moves.
        if (!bankPayoutIsAvailable(bankPort)) {
            res.locals.financialClaimRelease = true;
            return res.status(503).json({
                success: false,
                code: 'BANK_PAYOUT_CAPABILITY_UNAVAILABLE',
                message: 'Bank payouts are not available right now. Nothing was debited.',
            });
        }
        const userId = req.user.id;
        const bank = await savedBankBeneficiaryService.revealForPayout(prisma, userId, req.body.beneficiaryId);
        // §P0-1 the BANK rail had NO risk gate at all. Same authority, same
        // asset awareness, same pre-economics position: before the verification
        // gate flips any state, before the balance debit, before the quote is
        // consumed and before the reservation. The payee identity is passed as
        // masked context only — never a full account number.
        // Exact pesewas, from the SAME validator the MoMo rail uses. Passing
        // Number(amountGhs) here let a GHS threshold be decided by float
        // rounding, and the two rails must not disagree about the amount.
        let bankRiskAmountExact;
        try {
            bankRiskAmountExact = nativeGhsWithdrawalService.toExactPesewa(req.body.amountGhs).toFixed(2);
        } catch (exactError) {
            res.locals.financialClaimRelease = true;
            return res.status(422).json({
                success: false,
                code: exactError.code || 'GHS_AMOUNT_NOT_EXACT_PESEWAS',
                message: exactError.message || 'The amount must be an exact two-decimal GHS amount.',
            });
        }
        const risk = await payoutRiskGate.evaluatePayoutRisk({
            userId,
            amount: bankRiskAmountExact,
            asset: 'GHS',
            destination: bank.accountNumberMasked,
            rail: 'BANK',
            // No account age is passed: the gate reads User.createdAt from the
            // database. A token claim or client value would be a bypass.
            channel: 'NATIVE_GHS_BANK',
            db: prisma,
        });
        if (!risk.ok) {
            res.locals.financialClaimRelease = true;
            return res.status(risk.status).json({
                success: false,
                code: risk.code,
                message: risk.message,
                // Operator-visible refusal evidence: which rules fired, or which
                // parts of the GHS risk policy are missing.
                data: risk.rules
                    ? { rules: risk.rules }
                    : (risk.policyGaps ? { policyGaps: risk.policyGaps, policyMissing: risk.policyMissing } : undefined),
            });
        }
        // §P0-3: only a PROVIDER-VERIFIED destination may be paid. The
        // beneficiary endpoint establishes this from the provider's own answer,
        // so an unverified payee means validation has not happened (or was
        // invalidated by a bank/account change). Refuse before any money moves.
        try {
            savedBankBeneficiaryService.assertPayableVerification(bank);
        } catch (verificationError) {
            res.locals.financialClaimRelease = true;
            return res.status(422).json({
                success: false,
                code: verificationError.code || 'BENEFICIARY_NOT_VERIFIED',
                message: verificationError.message,
            });
        }
        // §P1C VALIDATION FRESHNESS. A stored validatedAt proves the provider
        // once confirmed this account; it does not prove the account is payable
        // NOW, and no approved validity interval exists to say how old is too
        // old. So the payout boundary re-asks the provider, bound to the STORED
        // number and bank code, and records the provider's own validation
        // timestamp in the immutable snapshot. A refusal costs a retry; a stale
        // pass costs the money.
        let freshness;
        try {
            freshness = await savedBankBeneficiaryService.revalidateBeneficiary(prisma, userId, bank.id, { port: bankPort });
        } catch (freshnessError) {
            res.locals.financialClaimRelease = true;
            const code = freshnessError.code || 'BENEFICIARY_REVALIDATION_REQUIRED';
            const unavailable = code === 'VALIDATION_UNAVAILABLE' || code === 'VALIDATION_UNDETERMINED'
                || code === 'DIRECTORY_UNAVAILABLE' || code === 'BENEFICIARY_KEY_UNAVAILABLE';
            return res.status(unavailable ? 503 : (code === 'BENEFICIARY_NOT_FOUND' ? 404 : 422)).json({
                success: false,
                code,
                message: unavailable
                    ? 'Bank account verification is unavailable right now, so this withdrawal was not started. Nothing was debited.'
                    : 'This destination could not be re-verified with the bank just now, so this withdrawal was not started. Nothing was debited.',
            });
        }
        bank.accountName = freshness.beneficiary.accountName;
        bank.accountNameVerified = true;
        bank.validatedAt = freshness.beneficiary.validatedAt || null;

        // §6 immutable acceptance snapshot: what the customer confirmed, not
        // what the payee record happens to say later.
        const beneficiarySnapshot = {
            beneficiaryId: bank.id,
            bankCode: bank.bankCode,
            bankName: bank.bankName,
            accountName: bank.accountName || null,
            // Evidence, not decoration: this says whether the bank ever
            // confirmed the name, so a payout can never be described as going
            // to a verified account when the name was only typed by the payer.
            accountNameVerified: bank.accountNameVerified === true,
            accountNumberMasked: bank.accountNumberMasked,
            fingerprint: savedBankBeneficiaryService.fingerprint(bank.accountNumber),
            // WHEN the provider confirmed this exact destination, not merely
            // "true": a boolean cannot be aged or questioned later.
            providerValidatedAt: (freshness.verification && freshness.verification.validatedAt) || null,
            verificationSource: 'MOOLRE_ACCOUNT_ENQUIRY',
            capturedAt: new Date().toISOString(),
        };

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { nativeGhsBalance: true } });
        const plan = ghsFundingPlanner.planGhsPayoutFunding({
            amountGhs: req.body.amountGhs,
            feeGhs: 0,
            availableNativeGhs: user?.nativeGhsBalance ?? 0,
        });
        if (plan.requiresQuote && !req.body.quoteId) {
            res.locals.financialClaimRelease = true;
            return res.status(409).json({
                success: false,
                code: 'GHS_SHORTFALL_QUOTE_REQUIRED',
                message: 'Native GHS does not cover this withdrawal. Request a shortfall quote and consent to it before retrying.',
                data: { plan },
            });
        }

        const reference = randomUUID();
        let acceptedResponse = null;
        const facts = await nativeGhsWithdrawalService.processNativeGhsWithdrawal(
            prisma,
            userId,
            {
                amountGhs: req.body.amountGhs,
                destination: bank.accountNumberMasked,
                reference,
                quoteId: req.body.quoteId || null,
                destinationType: 'BANK',
                beneficiaryId: bank.id,
                destinationSnapshot: beneficiarySnapshot,
            },
            {
                commitOperationClaimInTransaction: async (tx, claimFacts) => {
                    acceptedResponse = {
                        success: true,
                        status: 'PENDING',
                        message: 'Bank payout accepted. The transfer is being processed — track it with this reference.',
                        reference,
                        data: {
                            reference,
                            status: 'PENDING',
                            destinationType: 'BANK',
                            settlementCurrency: 'GHS_NATIVE',
                            withdrawalId: claimFacts.withdrawalRecord?.id ?? null,
                            transactionId: claimFacts.txRecord?.id ?? null,
                            amountGhs: claimFacts.recipientGhsExact,
                            feeGhs: claimFacts.feeGhsExact,
                            totalDebitGhs: claimFacts.totalDebitGhsExact,
                            bankName: bank.bankName,
                            accountName: bank.accountName || null,
                            accountNameVerified: bank.accountNameVerified === true,
                            accountNumberMasked: bank.accountNumberMasked,
                            funding: claimFacts.funding ?? { mode: 'GHS_ONLY' },
                        },
                    };
                    const operation = res.locals?.financialOperation || null;
                    if (!operation) return;
                    const committed = await tx.financialOperation.updateMany({
                        where: { id: operation.id, status: 'IN_PROGRESS' },
                        data: { status: 'COMMITTED', statusCode: 202, responseBody: JSON.stringify(acceptedResponse) },
                    });
                    if (committed.count !== 1) {
                        const err = new Error('Idempotency operation state conflict.');
                        err.code = 'IDEMPOTENCY_STATE_CONFLICT';
                        throw err;
                    }
                },
            }
        );

        res.status(202).json(acceptedResponse);
        if (typeof emitBalanceUpdate === 'function') {
            try {
                emitBalanceUpdate(userId, { nativeGhsBalance: facts.nativeGhsBalanceExact, availableBalance: facts.usdcBalanceExact });
            } catch (_) { /* socket fan-out is best effort */ }
        }
        await nativeGhsWithdrawalService.dispatchNaturalGhsBankWithdrawal(prisma, {
            reference,
            amountGhsExact: facts.recipientGhsExact,
            bank,
            port: bankPort,
        });
        return undefined;
    } catch (error) {
        logger.error({ err: error, userId: req.user?.id }, '[bankWithdrawal] error');
        if (!res.headersSent) {
            return res.status(_ghsErrorStatus(error.code)).json({ success: false, code: error.code || 'SERVER_ERROR', message: error.message });
        }
        return undefined;
    }
};
