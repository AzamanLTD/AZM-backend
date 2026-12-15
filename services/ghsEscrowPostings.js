// services/ghsEscrowPostings.js
// =============================================================================
// CEDI STORE CHECKOUT (phase 1) — the money movements of a GHS SmartEscrow.
//
// A cedi-priced store purchase is paid from the customer's native cedi wallet
// and released in cedis to the merchant's native cedi wallet. Every function
// here runs on the CALLER'S transaction (services/escrowService.js owns the
// lifecycle: the status claim, the dispute row, the side effects) and moves
// money in exactly one balanced GHS posting plus the matching
// User.nativeGhsBalance projection change, so the two commit or roll back
// together.
//
// Accounts (services/ledgerService.js chart):
//   ghs:user:{id}:liability          cedis owed to a customer or merchant
//                                    (projection: User.nativeGhsBalance)
//   ghs:escrow:escrow-{id}:locked    cedis held for a funded order
//   ghs:escrow:escrow-{id}:dispute   cedis held while the order is disputed
//   revenue:fees:ghs                 the escrow fee on a cedi sale
//
// Postings (each idempotent on the SAME key family as the USDC escrow, so one
// escrow has one funding / release / refund identity whatever its currency):
//   FUND     ledger:escrow:fund:{id}
//              D ghs:user:{payer}:liability  amount + fee
//              C ghs:escrow:escrow-{id}:locked  amount
//              C revenue:fees:ghs               fee (omitted when the fee is 0)
//   DISPUTE  ledger:escrow:dispute:{id}
//              D ...:locked   amount     C ...:dispute   amount
//   RELEASE  ledger:escrow:release:{id}:{finalStatus}
//              D ...:locked | ...:dispute  amount
//              C ghs:user:{payee}:liability  amount
//   REFUND   ledger:escrow:refund:{id}:{finalStatus}
//              D ...:locked | ...:dispute  amount
//              D revenue:fees:ghs  fee    (only when the fee-refund rule gives it back)
//              C ghs:user:{payer}:liability  amount (+ fee)
//   SPLIT    ledger:escrow:dispute:settle:{id}
//              D ...:dispute  amount
//              C ghs:user:{payer}:liability  payer share  (omitted when 0)
//              C ghs:user:{payee}:liability  payee share  (omitted when 0)
//
// The fee model is the USDC one: the buyer pays the price plus the fee at
// funding, the fee is realized at funding, and the merchant is released the
// price. Same percentages (GlobalSettings.smartEscrowFeePctGhs, else
// smartEscrowFeePct), charged in cedis.
//
// Guards: the payer debit is a compare-and-set on nativeGhsBalance (the same
// floor guard debitNativeGhs uses, backed by the CHECK nativeGhsBalance >= 0);
// every hold is read back from the ledger and must equal the escrow amount
// EXACTLY before it is drained, so a hold can never go negative or be drained
// twice. A ledger replay inside an operation that just won its status claim is
// contradictory evidence and aborts the whole transaction, as in USDC funding.
// =============================================================================

'use strict';

const { Prisma } = require('@prisma/client');
const ledger = require('./ledgerService');
const { GHS_WALLET_CODE } = require('../src/services/nativeGhsWalletService');

const GHS_FEE_REVENUE = 'revenue:fees:ghs';
const GHS_HOLD_LOCKED = (escrowId) => `ghs:escrow:escrow-${escrowId}:locked`;
const GHS_HOLD_DISPUTE = (escrowId) => `ghs:escrow:escrow-${escrowId}:dispute`;
const SETTLEMENT_CURRENCY = 'GHS';

// How the payer funds a cedi escrow (SmartEscrow.fundingSource). The escrow and
// the merchant's release are cedis whatever the source.
//   GHS_WALLET      the payer's native cedi wallet — the only source today.
//   USDC_CONVERTED  reserved: USDC converted at a server-locked rate, with the
//                   USDC amount, rate and quote id recorded on the escrow
//                   (fundingUsdc = the exact USDC debited, fundingRateGhsPerUsdc
//                   = the locked rate, fundingQuoteId). Owner rule (7 Dec): a
//                   USDC payer's refund returns that original USDC amount, and a
//                   partial refund or dispute split returns the same share of
//                   it; the merchant side still unwinds in cedis and the
//                   platform carries any rate movement. Not built in phase 1:
//                   the source is refused at funding and at refund.
const FUNDING_SOURCE = Object.freeze({ GHS_WALLET: 'GHS_WALLET', USDC_CONVERTED: 'USDC_CONVERTED' });
const ACCEPTED_FUNDING_SOURCES = Object.freeze([FUNDING_SOURCE.GHS_WALLET]);

const ZERO = () => new Prisma.Decimal(0);

function _error(code, message, details) {
    const err = new Error(message);
    err.code = code;
    if (details) err.details = details;
    return err;
}

/** Exact 2dp cedi string for a ledger line (the ledger accepts up to 8dp). */
const _ghs = (d) => d.toFixed(2);

/** The escrow's cedi amount and fee as exact Decimals, or a typed refusal. */
function ghsAmountsOf(escrow) {
    if (!escrow || escrow.currency !== SETTLEMENT_CURRENCY) {
        throw _error('ESCROW_NOT_GHS', `escrow ${escrow && escrow.id} is not a cedi escrow`);
    }
    let amount;
    let fee;
    try {
        amount = new Prisma.Decimal(String(escrow.amountGhs));
        fee = new Prisma.Decimal(String(escrow.feeGhs));
    } catch (_) {
        throw _error('GHS_ESCROW_AMOUNT_INVALID', `escrow ${escrow.id} has no exact cedi amount`);
    }
    if (!amount.isFinite() || !amount.gt(0) || amount.decimalPlaces() > 2
        || !fee.isFinite() || fee.lt(0) || fee.decimalPlaces() > 2) {
        throw _error('GHS_ESCROW_AMOUNT_INVALID',
            `escrow ${escrow.id} cedi amount/fee must be exact pesewas (amount > 0, fee >= 0), got ${escrow.amountGhs}/${escrow.feeGhs}`);
    }
    return { amount, fee };
}

/**
 * A hold must hold EXACTLY the escrow amount before it is drained. Read on the
 * caller's transaction after the status claim, which row-locks the escrow, so
 * no other drain of this escrow can interleave.
 */
async function _assertHold(tx, code, amount, escrowId) {
    const { balance } = await ledger.accountBalance(tx, code);
    if (!new Prisma.Decimal(balance).eq(amount)) {
        throw _error('GHS_ESCROW_HOLD_MISMATCH',
            `ESCROW_BUCKET_INSUFFICIENT: cedi hold ${code} is ${new Prisma.Decimal(balance).toFixed(2)}, expected ${amount.toFixed(2)} for escrow ${escrowId}`,
            { code, ledgerBalance: new Prisma.Decimal(balance).toFixed(2), expected: amount.toFixed(2) });
    }
}

async function _post(tx, params) {
    const posted = await ledger.post(tx, params);
    if (posted && posted.replayed) {
        // The caller won its own durable status claim for this operation, so a
        // committed posting under the same identity contradicts the lifecycle.
        throw _error('LEDGER_REPLAY_IN_CLAIMED_OPERATION',
            `Ledger identity ${params.idempotencyKey} already committed — refusing a second economic mutation.`);
    }
    return posted;
}

async function _credit(tx, userId, amount) {
    if (!amount.gt(0)) return;
    await tx.user.update({ where: { id: userId }, data: { nativeGhsBalance: { increment: amount } } });
}

async function _history(tx, { userId, type, amountGhs, reference, metadata }) {
    // The operation row in the user's history. No USDC moved, so amountUsdc is
    // the known value 0 (NOT NULL column) and the asset is explicit — the same
    // convention as the native-GHS withdrawal rows. amountGhs is signed like
    // the escrow rows' amountUsdc: negative OUT (funding), positive IN.
    await tx.transactionHistory.create({
        data: {
            userId,
            type,
            amountUsdc: ZERO(),
            feeUsdc: ZERO(),
            amountGhs,
            settlementCurrency: SETTLEMENT_CURRENCY,
            txHash: reference,
            status: 'COMPLETED',
            metadata: { asset: SETTLEMENT_CURRENCY, settlementCurrency: SETTLEMENT_CURRENCY, ...metadata },
        },
    });
}

/** The funding source a fund request asked for, or a typed refusal. Default: the cedi wallet. */
function acceptedFundingSource(requested) {
    const source = requested == null || requested === '' ? FUNDING_SOURCE.GHS_WALLET : String(requested);
    if (!ACCEPTED_FUNDING_SOURCES.includes(source)) {
        const known = Object.values(FUNDING_SOURCE).includes(source);
        throw _error('FUNDING_SOURCE_NOT_AVAILABLE',
            known
                ? `Paying this order with ${source} is not available yet. Pay from your cedi wallet. Nothing was charged.`
                : `Unknown funding source ${source}. Nothing was charged.`,
            { fundingSource: source });
    }
    return source;
}

/**
 * A refund goes back to the payer's own funding source. Only the cedi wallet
 * exists today; an escrow funded any other way (none can be yet) is refused
 * before anything moves, rather than refunded to a guessed destination.
 */
function assertRefundableFundingSource(escrow) {
    if (escrow.fundingSource !== FUNDING_SOURCE.GHS_WALLET) {
        throw _error('REFUND_FUNDING_SOURCE_UNSUPPORTED',
            `escrow ${escrow.id} was funded from ${escrow.fundingSource == null ? 'an unknown source' : escrow.fundingSource}; only cedi-wallet refunds exist — nothing was moved`,
            { fundingSource: escrow.fundingSource ?? null });
    }
}

/**
 * FUND — the payer's cedis move from their wallet into the escrow hold, and the
 * fee is realized in cedis. Caller has ALREADY claimed DRAFT → FUNDED.
 */
async function fundGhsEscrowTx(tx, escrow, { reference }) {
    const { amount, fee } = ghsAmountsOf(escrow);
    const total = amount.plus(fee);

    // LIMIT-BASED KYC: an account whose identity is not verified may pay only
    // inside the admin-set caps. Checked here, in the money transaction, under a
    // per-account lock, so two concurrent payments cannot both fit one cap.
    await require('./kycLimitService').assertFundingAllowedTx(tx, {
        userId: escrow.payerId, currency: 'GHS', amountGhs: total.toFixed(2),
    });

    // Floor-guarded compare-and-set on the projection: a racing debit can never
    // overdraw. Losing it rolls back the caller's claim too (escrow stays DRAFT).
    const debit = await tx.user.updateMany({
        where: { id: escrow.payerId, nativeGhsBalance: { gte: total } },
        data: { nativeGhsBalance: { decrement: total } },
    });
    if (debit.count !== 1) {
        const payer = await tx.user.findUnique({ where: { id: escrow.payerId }, select: { nativeGhsBalance: true } });
        const available = payer && payer.nativeGhsBalance != null ? new Prisma.Decimal(String(payer.nativeGhsBalance)).toFixed(2) : null;
        throw _error('GHS_INSUFFICIENT_BALANCE',
            `Insufficient cedi balance. Required: GHS ${total.toFixed(2)} (price + fee), available: ${available == null ? 'unknown' : `GHS ${available}`}.`,
            { requiredGhs: total.toFixed(2), availableGhs: available });
    }

    await _post(tx, {
        idempotencyKey: `ledger:escrow:fund:${escrow.id}`,
        entryType: 'ESCROW_LOCK',
        description: 'Cedi escrow funded — price held from the cedi wallet, fee realized',
        reference,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { ticketId: escrow.ticketId, currency: SETTLEMENT_CURRENCY },
        lines: [
            { account: GHS_WALLET_CODE(escrow.payerId), debit: _ghs(total) },
            { account: GHS_HOLD_LOCKED(escrow.id), credit: _ghs(amount) },
            ...(fee.gt(0) ? [{ account: GHS_FEE_REVENUE, credit: _ghs(fee) }] : []),
        ],
    });

    await _history(tx, {
        userId: escrow.payerId,
        type: 'TICKET_ESCROW_FUND',
        amountGhs: amount.negated(),
        reference,
        metadata: { amountGhs: amount.toFixed(2), feeGhs: fee.toFixed(2), totalDebitGhs: total.toFixed(2), escrowId: escrow.id },
    });
    return { amount, fee, total };
}

/** DISPUTE — the held cedis move from the funded hold to the dispute hold. */
async function disputeGhsEscrowTx(tx, escrow, { raisedById = null } = {}) {
    const { amount } = ghsAmountsOf(escrow);
    await _assertHold(tx, GHS_HOLD_LOCKED(escrow.id), amount, escrow.id);
    await _post(tx, {
        idempotencyKey: `ledger:escrow:dispute:${escrow.id}`,
        entryType: 'ESCROW_DISPUTE',
        description: 'Cedi escrow disputed — held cedis reclassified into the dispute hold',
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { disputeRaisedById: raisedById ?? null, currency: SETTLEMENT_CURRENCY },
        lines: [
            { account: GHS_HOLD_LOCKED(escrow.id), debit: _ghs(amount) },
            { account: GHS_HOLD_DISPUTE(escrow.id), credit: _ghs(amount) },
        ],
    });
    return { amount };
}

/** RELEASE — the held cedis go to the payee's cedi wallet. Caller claimed the status. */
async function releaseGhsEscrowTx(tx, escrow, { fromDispute, finalStatus, reference }) {
    const { amount } = ghsAmountsOf(escrow);
    const source = fromDispute ? GHS_HOLD_DISPUTE(escrow.id) : GHS_HOLD_LOCKED(escrow.id);
    await _assertHold(tx, source, amount, escrow.id);
    await _post(tx, {
        idempotencyKey: `ledger:escrow:release:${escrow.id}:${finalStatus}`,
        entryType: 'ESCROW_RELEASE',
        description: `Cedi escrow released to payee (status ${finalStatus})`,
        reference,
        userId: escrow.payeeId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { source, currency: SETTLEMENT_CURRENCY },
        lines: [
            { account: source, debit: _ghs(amount) },
            { account: GHS_WALLET_CODE(escrow.payeeId), credit: _ghs(amount) },
        ],
    });
    await _credit(tx, escrow.payeeId, amount);
    await _history(tx, {
        userId: escrow.payeeId,
        type: 'TICKET_ESCROW_RELEASE',
        amountGhs: amount,
        reference,
        metadata: { amountGhs: amount.toFixed(2), escrowId: escrow.id },
    });
    return { amount };
}

/**
 * REFUND — the held cedis go back to the payer's cedi wallet. feeCause
 * (services/feeRefundPolicy REFUND_CAUSE) decides whether the fee comes back
 * too, exactly as for USDC: it is taken back out of revenue:fees:ghs when that
 * account covers it; otherwise the fee is recorded as owed on the
 * reconciliation queue and the refund still goes through.
 */
//
// refundFee (boolean), when given, is a decision the caller already took from
// the same policy (booking escrows: services/bookingEscrowService); it is used
// instead of looking feeCause up again.
async function refundGhsEscrowTx(tx, escrow, { fromDispute, finalStatus, reference, feeCause = null, refundFee = null }) {
    const { amount, fee } = ghsAmountsOf(escrow);
    const source = fromDispute ? GHS_HOLD_DISPUTE(escrow.id) : GHS_HOLD_LOCKED(escrow.id);
    await _assertHold(tx, source, amount, escrow.id);

    let feeBack = ZERO();
    let feeOwed = ZERO();
    if ((refundFee === true || (refundFee == null && feeCause)) && fee.gt(0)) {
        const { refundsFeeNow } = require('./feeRefundPolicy');
        if (refundFee === true || await refundsFeeNow(tx, feeCause)) {
            const revenue = await ledger.accountBalance(tx, GHS_FEE_REVENUE);
            if (new Prisma.Decimal(revenue.balance).gte(fee)) feeBack = fee;
            else feeOwed = fee;
        }
    }
    const credited = amount.plus(feeBack);

    await _post(tx, {
        idempotencyKey: `ledger:escrow:refund:${escrow.id}:${finalStatus}`,
        entryType: 'ESCROW_REFUND',
        description: `Cedi escrow refunded to payer (status ${finalStatus})`,
        reference,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { source, currency: SETTLEMENT_CURRENCY, ...(feeCause ? { feeCause } : {}) },
        lines: [
            { account: source, debit: _ghs(amount) },
            ...(feeBack.gt(0) ? [{ account: GHS_FEE_REVENUE, debit: _ghs(feeBack) }] : []),
            { account: GHS_WALLET_CODE(escrow.payerId), credit: _ghs(credited) },
        ],
    });
    await _credit(tx, escrow.payerId, credited);
    await _history(tx, {
        userId: escrow.payerId,
        type: 'TICKET_ESCROW_REFUND',
        amountGhs: credited,
        reference,
        metadata: {
            amountGhs: amount.toFixed(2),
            escrowId: escrow.id,
            ...(feeCause && fee.gt(0)
                ? { feeRefundedGhs: feeBack.toFixed(2), feeRefundOwedGhs: feeOwed.toFixed(2), feeCause }
                : {}),
        },
    });
    if (feeOwed.gt(0)) {
        const { recordReconciliationExceptionLoud } = require('./reconciliationExceptionService');
        await recordReconciliationExceptionLoud(tx, {
            entityType: 'ESCROW_FEE_REFUND',
            entityId: escrow.id,
            reference,
            reason: 'FEE_REFUND_OWED',
            details: {
                payerId: escrow.payerId,
                currency: SETTLEMENT_CURRENCY,
                feeGhs: feeOwed.toFixed(2),
                cause: feeCause,
                action: 'The cedi payment was refunded and the fee is owed back, but the cedi fee revenue could not cover it. Pay the customer the fee in cedis, then resolve this.',
            },
        });
    }
    return { amount, feeBack, feeOwed, credited };
}

/**
 * The cedi shares of a SPLIT ruling: the payer's share is rounded to the
 * pesewa (half up) and the payee gets the remainder, so the two always sum to
 * the amount exactly (no dust left in the hold) — the USDC rule at 2dp.
 */
function ghsSplitShares(amount, payerPct) {
    const payerAmount = amount.times(new Prisma.Decimal(String(payerPct))).dividedBy(100)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    return { payerAmount, payeeAmount: amount.minus(payerAmount) };
}

/** SPLIT — the disputed cedis are shared between payer and payee. Caller claimed the status. */
async function splitGhsEscrowTx(tx, escrow, { payerPct, payeePct, releaseRef, refundRef }) {
    const { amount } = ghsAmountsOf(escrow);
    await _assertHold(tx, GHS_HOLD_DISPUTE(escrow.id), amount, escrow.id);
    const { payerAmount, payeeAmount } = ghsSplitShares(amount, payerPct);
    if (payerAmount.lt(0) || payeeAmount.lt(0)) {
        throw _error('GHS_SPLIT_INVALID', `split shares must be non-negative (payer ${payerAmount}, payee ${payeeAmount})`);
    }
    await _post(tx, {
        idempotencyKey: `ledger:escrow:dispute:settle:${escrow.id}`,
        entryType: 'ESCROW_RELEASE',
        description: `Cedi dispute resolved SPLIT (${payerPct}/${payeePct}) — held cedis released to payer and payee`,
        reference: releaseRef,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { ruling: 'SPLIT', payerPct, payeePct, currency: SETTLEMENT_CURRENCY },
        lines: [
            { account: GHS_HOLD_DISPUTE(escrow.id), debit: _ghs(amount) },
            ...(payerAmount.gt(0) ? [{ account: GHS_WALLET_CODE(escrow.payerId), credit: _ghs(payerAmount) }] : []),
            ...(payeeAmount.gt(0) ? [{ account: GHS_WALLET_CODE(escrow.payeeId), credit: _ghs(payeeAmount) }] : []),
        ],
    });
    if (payerAmount.gt(0)) {
        await _credit(tx, escrow.payerId, payerAmount);
        await _history(tx, {
            userId: escrow.payerId, type: 'TICKET_ESCROW_REFUND', amountGhs: payerAmount,
            reference: refundRef,
            metadata: { amountGhs: payerAmount.toFixed(2), escrowId: escrow.id, ruling: 'SPLIT' },
        });
    }
    if (payeeAmount.gt(0)) {
        await _credit(tx, escrow.payeeId, payeeAmount);
        await _history(tx, {
            userId: escrow.payeeId, type: 'TICKET_ESCROW_RELEASE', amountGhs: payeeAmount,
            reference: releaseRef,
            metadata: { amountGhs: payeeAmount.toFixed(2), escrowId: escrow.id, ruling: 'SPLIT' },
        });
    }
    return { amount, payerAmount, payeeAmount };
}

/**
 * NO-SHOW SPLIT of a FUNDED cedi hold (a coach seat): penaltyPct of the held
 * cedis to the payee (rounded to the pesewa, half up), the rest back to the
 * payer, in one balanced posting from the locked hold. Caller claimed the
 * escrow status. Returns exact Decimals { amount, penaltyAmount, refundAmount }.
 */
async function splitLockedGhsEscrowTx(tx, escrow, { penaltyPct, releaseRef, refundRef, reason = null, bookingId = null }) {
    const { amount } = ghsAmountsOf(escrow);
    await _assertHold(tx, GHS_HOLD_LOCKED(escrow.id), amount, escrow.id);
    const pct = new Prisma.Decimal(String(penaltyPct));
    if (!pct.isFinite() || pct.lte(0) || pct.gt(1)) {
        throw _error('GHS_SPLIT_INVALID', `penalty share must be more than 0 and at most 1 (got ${penaltyPct})`);
    }
    const penaltyAmount = amount.times(pct).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const refundAmount = amount.minus(penaltyAmount);
    await _post(tx, {
        idempotencyKey: `ledger:escrow:split-release:${escrow.id}`,
        entryType: 'ESCROW_RELEASE',
        description: `No-show penalty split — GHS ${_ghs(penaltyAmount)} to payee, GHS ${_ghs(refundAmount)} refunded to payer`,
        reference: releaseRef,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { reason, bookingId, currency: SETTLEMENT_CURRENCY, penaltyGhs: _ghs(penaltyAmount), refundGhs: _ghs(refundAmount) },
        lines: [
            { account: GHS_HOLD_LOCKED(escrow.id), debit: _ghs(amount) },
            ...(penaltyAmount.gt(0) ? [{ account: GHS_WALLET_CODE(escrow.payeeId), credit: _ghs(penaltyAmount) }] : []),
            ...(refundAmount.gt(0) ? [{ account: GHS_WALLET_CODE(escrow.payerId), credit: _ghs(refundAmount) }] : []),
        ],
    });
    if (penaltyAmount.gt(0)) {
        await _credit(tx, escrow.payeeId, penaltyAmount);
        await _history(tx, {
            userId: escrow.payeeId, type: 'TICKET_ESCROW_RELEASE', amountGhs: penaltyAmount, reference: releaseRef,
            metadata: { amountGhs: _ghs(penaltyAmount), escrowId: escrow.id, ruling: 'NO_SHOW' },
        });
    }
    if (refundAmount.gt(0)) {
        await _credit(tx, escrow.payerId, refundAmount);
        await _history(tx, {
            userId: escrow.payerId, type: 'TICKET_ESCROW_REFUND', amountGhs: refundAmount, reference: refundRef,
            metadata: { amountGhs: _ghs(refundAmount), escrowId: escrow.id, ruling: 'NO_SHOW' },
        });
    }
    return { amount, penaltyAmount, refundAmount };
}

module.exports = {
    splitLockedGhsEscrowTx,
    SETTLEMENT_CURRENCY,
    FUNDING_SOURCE,
    ACCEPTED_FUNDING_SOURCES,
    acceptedFundingSource,
    assertRefundableFundingSource,
    GHS_FEE_REVENUE,
    GHS_HOLD_LOCKED,
    GHS_HOLD_DISPUTE,
    ghsAmountsOf,
    ghsSplitShares,
    fundGhsEscrowTx,
    disputeGhsEscrowTx,
    releaseGhsEscrowTx,
    refundGhsEscrowTx,
    splitGhsEscrowTx,
};
