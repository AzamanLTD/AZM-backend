// services/escrowService.js
// =============================================================================
// AZAMAN — SMART ESCROW SERVICE (2026-06-14)
//
// The financial heart of the Smart Escrow Engine. Pure I/O service — no
// req/res. Every multi-step balance mutation is wrapped in prisma.$transaction
// for ACID safety, mirroring services/finance.service.js and
// services/p2p.service.js exactly.
//
// Ledger conventions (confirmed against finance.service.js / p2p.service.js):
//   • Balances move via { increment } / { decrement } inside $transaction.
//   • TransactionHistory rows store amountUsdc and feeUsdc as POSITIVE values;
//     the row `type` documents direction.
//   • AdminProfitLog uses { amountUsdc, source, relatedTxId } — there is NO
//     `notes` column on AdminProfitLog (the spec example was illustrative).
//   • runDoubleCheck(prisma, userId) is the pre-flight ledger audit run BEFORE
//     any debit, exactly as processFiatWithdrawal does.
//
// Funds flow (shares escrowLockedBalance/disputeEscrowBalance columns with the
// P2P flow, but is entirely separate code — the P2P trade flow is untouched):
//   FUND    payer.availableBalance    -> payer.escrowLockedBalance (+ fee -> SystemProfitFees)
//   RELEASE payer.escrowLockedBalance -> payee.availableBalance
//   DISPUTE payer.escrowLockedBalance -> payer.disputeEscrowBalance
//   REFUND  payer.{escrowLocked|disputeEscrow}Balance -> payer.availableBalance
// =============================================================================

const logger = require('../src/config/logger');
const { randomUUID } = require('crypto');
const { runDoubleCheck } = require('../utils/securityCheck');
const { commitOperation } = require('../middleware/idempotency');

// Socket.IO is wired once at bootstrap by src/sockets/socketServices.js.
// Refund convergence is emitted from this canonical financial mutation so all
// refund entry points share exactly one post-commit event producer.
let _socketIo = null;
const setSocketIO = (io) => {
    _socketIo = io || null;
};

// Lazy-require to avoid circular dependency: escrowService <-> businessOrderService.
// Do NOT change this to a top-level require().
//
// r25 hardening: these getters feed ONLY post-commit (setImmediate) side
// effects. A load failure must degrade the hook to a no-op — never throw
// synchronously inside an Immediate, where the escape hatches up to an
// uncaughtException that can kill the financial process over a notification.
let _bizOrderService = null;
const _getBizOrderService = () => {
    if (!_bizOrderService) {
        try {
            _bizOrderService = require('./businessOrderService');
        } catch (err) {
            // Nested swallow: if the logger itself is unavailable (e.g. the
            // module registry is gone), the hook STILL degrades to a no-op —
            // never a second throw.
            try { logger.error({ err }, '[escrowService] businessOrderService unavailable — order status hook degraded to no-op'); } catch (_) { /* never rethrow from a degraded hook */ }
            _bizOrderService = { updateOrderStatusFromEscrow: async () => ({}) };
        }
    }
    return _bizOrderService;
};

// Owner-facing notification feed. Lazy-required for symmetry with the above and
// to keep the financial core free of optional dependencies at load time.
// notifyOrderEvent is a no-op for peer-to-peer (non-business) escrows.
let _bizNotificationService = null;
const _getBizNotificationService = () => {
    if (!_bizNotificationService) {
        try {
            _bizNotificationService = require('./bizNotificationService');
        } catch (err) {
            try { logger.error({ err }, '[escrowService] bizNotificationService unavailable — owner feed hook degraded to no-op'); } catch (_) { /* never rethrow from a degraded hook */ }
            _bizNotificationService = { notifyOrderEvent: async () => ({}) };
        }
    }
    return _bizNotificationService;
};

// ── Module constants ─────────────────────────────────────────────────────────
const SMART_ESCROW_FEE_PCT_DEFAULT = 0.005; // 0.5% — fallback if GlobalSettings missing
const DRAFT_EXPIRY_HOURS = 24; // unfunded escrows expire after 24h
const FUNDED_EXPIRY_DAYS = 30; // funded but inactive escrows expire after 30d

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const { Prisma } = require('@prisma/client');
const ledger = require('./ledgerService');

// ── Cedi store checkout (phase 1) ────────────────────────────────────────────
// A SmartEscrow with currency 'GHS' holds native cedis: it is funded from the
// payer's native cedi wallet (User.nativeGhsBalance / ghs:user:{id}:liability)
// and released in cedis to the payee's. It goes through the SAME lifecycle as a
// USDC escrow below — the same states, the same single-winner status claims,
// the same idempotency keys — and only the money movement differs: each
// financial primitive hands a cedi escrow to services/ghsEscrowPostings.js,
// which moves cedis between ledger accounts instead of USDC User columns.
// A USDC escrow (currency NULL or 'USDC') never reaches that code.
const ghsPostings = require('./ghsEscrowPostings');

const NATIVE_GHS_PURCHASE_DISABLED = 'NATIVE_GHS_PURCHASE_DISABLED';

/** True for a cedi escrow. Every row written before the column is USDC. */
const isGhsEscrow = (escrow) => Boolean(escrow) && escrow.currency === ghsPostings.SETTLEMENT_CURRENCY;

const _typedError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

/**
 * The cedi purchase kill switch (GlobalSettings.nativeGhsPurchaseEnabled,
 * default OFF). Creating or funding a cedi escrow is refused while it is off —
 * fail closed when the settings row is missing. Release, refund and dispute
 * of an escrow that is ALREADY funded are not gated, so held cedis can always
 * reach the merchant or come back to the customer.
 */
const assertNativeGhsPurchaseEnabled = async (db) => {
    const settings = await db.globalSettings.findUnique({ where: { id: 1 }, select: { nativeGhsPurchaseEnabled: true } });
    if (!settings || settings.nativeGhsPurchaseEnabled !== true) {
        throw _typedError(NATIVE_GHS_PURCHASE_DISABLED,
            'Paying in cedis from the cedi wallet is switched off at the moment. Nothing was charged.',
            { status: 503 });
    }
};

/**
 * The escrow fee percentage on a cedi sale: GlobalSettings.smartEscrowFeePctGhs
 * when an admin set one, otherwise the same percentage as USDC
 * (smartEscrowFeePct), otherwise the schema default 0.005. Exact Decimal.
 */
const resolveGhsEscrowFeePct = (settings) => {
    let raw = SMART_ESCROW_FEE_PCT_DEFAULT;
    if (settings && settings.smartEscrowFeePctGhs != null) raw = settings.smartEscrowFeePctGhs;
    else if (settings && settings.smartEscrowFeePct != null) raw = settings.smartEscrowFeePct;
    let pct;
    try { pct = new Prisma.Decimal(String(raw)); } catch (_) { pct = null; }
    if (!pct || !pct.isFinite() || pct.lt(0) || pct.gt(1)) {
        throw _typedError('GHS_ESCROW_FEE_INVALID', `The cedi escrow fee setting is not a fraction between 0 and 1 (got ${raw}).`);
    }
    return pct;
};

/** An exact, positive, at most 2dp cedi amount, or a typed refusal. */
const _exactGhsAmount = (value) => {
    let d = null;
    try {
        if (value instanceof Prisma.Decimal) d = value;
        else if (typeof value === 'string' || typeof value === 'number') d = new Prisma.Decimal(String(value));
        else if (value != null && typeof value.toString === 'function') d = new Prisma.Decimal(value.toString());
    } catch (_) { d = null; }
    if (!d || !d.isFinite() || !d.gt(0) || d.decimalPlaces() > 2) {
        throw _typedError('GHS_INVALID_AMOUNT', `amountGhs must be a positive cedi amount with at most 2 decimals, got: ${String(value)}`);
    }
    return d;
};

/**
 * §P.4 helper: exact decimal strings for ledger postings, derived from the
 * DB-stored SmartEscrow Decimals (amountUsdc/feeUsdc) or the service's
 * _round6 floats. The float projection increments and the authoritative
 * ledger lines are computed from the SAME value, so they can never diverge.
 */
const _exact = (n) => (n instanceof Prisma.Decimal ? n.toFixed(8) : Number(n).toFixed(8));

/** Lazy-upsert the SystemProfitFees singleton (id = 1). Mirrors finance.service. */
const _ensureProfitFeesSingleton = async (tx) =>
    tx.systemProfitFees.upsert({
        where: { id: 1 },
        update: {},
        create: { id: 1, balance: 0.0 }
    });

/** Round to 6 dp using the same convention as the rest of the finance layer. */
const _round6 = (n) => parseFloat(Number(n).toFixed(6));

// =============================================================================
// 1. CREATE ESCROW — DRAFT state, no money moves.
//    Called by ticketController when an ESCROW-type ticket is created.
// =============================================================================
const createEscrow = async (prisma, { ticketId, payerId, payeeId, amountUsdc, deliveryTerms, dueDate }) => {
    if (!ticketId) throw new Error('ticketId is required.');
    if (!payerId || !payeeId) throw new Error('payerId and payeeId are required.');
    const amount = Number(amountUsdc);
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error('amountUsdc must be a positive number.');
    }
    if (payerId === payeeId) throw new Error('Payer and payee cannot be the same user.');

    // 1. No SmartEscrow may already exist for this ticket (unique constraint).
    const existing = await prisma.smartEscrow.findUnique({ where: { ticketId } });
    if (existing) throw new Error('An escrow already exists for this ticket.');

    // 2. Resolve the fee pct from GlobalSettings (fallback to constant).
    const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
    const feePct = settings && settings.smartEscrowFeePct != null
        ? Number(settings.smartEscrowFeePct)
        : SMART_ESCROW_FEE_PCT_DEFAULT;
    const draftExpiryHours = settings && settings.escrowDraftExpiryHours != null
        ? Number(settings.escrowDraftExpiryHours)
        : DRAFT_EXPIRY_HOURS;

    // 3. Fee on the principal.
    const feeUsdc = _round6(amount * feePct);

    // 4. DRAFT expiry window.
    const expiresAt = new Date(Date.now() + draftExpiryHours * HOUR_MS);

    // 5. Create (no balance mutation → no $transaction needed).
    const escrow = await prisma.smartEscrow.create({
        data: {
            ticketId,
            payerId,
            payeeId,
            amountUsdc: amount,
            feeUsdc,
            status: 'DRAFT',
            deliveryTerms: deliveryTerms || null,
            dueDate: dueDate || null,
            expiresAt
        }
    });

    return escrow;
};

// =============================================================================
// 1b. CREATE CEDI ESCROW — DRAFT state, no money moves. The cedi twin of
//     createEscrow, for a cedi-priced store order (services/ghsStoreEscrowService).
//     The fee is the same percentage, charged in cedis, rounded to the pesewa.
//     `db` may be the Prisma client or a caller's transaction.
// =============================================================================
const createGhsEscrow = async (db, { ticketId, payerId, payeeId, amountGhs, deliveryTerms, dueDate }) => {
    if (!ticketId) throw new Error('ticketId is required.');
    if (!payerId || !payeeId) throw new Error('payerId and payeeId are required.');
    if (payerId === payeeId) throw new Error('Payer and payee cannot be the same user.');
    const amount = _exactGhsAmount(amountGhs);

    await assertNativeGhsPurchaseEnabled(db);

    const existing = await db.smartEscrow.findUnique({ where: { ticketId } });
    if (existing) throw new Error('An escrow already exists for this ticket.');

    const settings = await db.globalSettings.findUnique({ where: { id: 1 } });
    const feePct = resolveGhsEscrowFeePct(settings);
    const feeGhs = amount.times(feePct).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const draftExpiryHours = settings && settings.escrowDraftExpiryHours != null
        ? Number(settings.escrowDraftExpiryHours)
        : DRAFT_EXPIRY_HOURS;

    return db.smartEscrow.create({
        data: {
            ticketId,
            payerId,
            payeeId,
            currency: ghsPostings.SETTLEMENT_CURRENCY,
            amountGhs: amount,
            feeGhs,
            // A cedi escrow holds no USDC: NULL, never a fake 0.
            amountUsdc: null,
            feeUsdc: null,
            status: 'DRAFT',
            deliveryTerms: deliveryTerms || null,
            dueDate: dueDate || null,
            expiresAt: new Date(Date.now() + draftExpiryHours * HOUR_MS),
        },
    });
};

// =============================================================================
// 2. FUND ESCROW — payer locks USDC. The critical financial step.
// =============================================================================
const fundEscrow = async (prisma, { escrowId, payerId, financialOperation = null, authorize = null, fundingSource = null }) => {
    const escrow = await prisma.smartEscrow.findUnique({
        where: { id: escrowId },
        include: { ticket: true }
    });
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.status !== 'DRAFT') {
        throw new Error(`Escrow cannot be funded from status ${escrow.status}.`);
    }
    if (escrow.payerId !== payerId) {
        throw new Error('Only the payer can fund this escrow.');
    }

    // A cedi escrow is funded from the cedi wallet (same claim, same keys).
    if (isGhsEscrow(escrow)) {
        return _fundGhsEscrow(prisma, escrow, { escrowId, payerId, financialOperation, authorize, fundingSource });
    }

    // Pre-flight ledger audit (read-only, outside the tx) — same as withdrawal.
    await runDoubleCheck(prisma, payerId);

    // r25 P0: exact quantity authority — the debit/lock/fee amounts are
    // Prisma.Decimal (decimal.js, scale 8), never binary floats. Number(...)
    // remains only for display strings.
    const amount = escrow.amountUsdc instanceof Prisma.Decimal
        ? escrow.amountUsdc : new Prisma.Decimal(escrow.amountUsdc);
    const fee = escrow.feeUsdc instanceof Prisma.Decimal
        ? escrow.feeUsdc : new Prisma.Decimal(escrow.feeUsdc);
    const total = amount.add(fee);     // exact Decimal — the debit quantity

    const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
    const fundedExpiryDays = settings && settings.escrowFundedExpiryDays != null
        ? Number(settings.escrowFundedExpiryDays)
        : FUNDED_EXPIRY_DAYS;

    const reference = randomUUID();

    const updatedEscrow = await prisma.$transaction(async (tx) => {
        // §WP-H G — the caller's authorisation (the action-bound step-up grant
        // when enforced) is spent first, inside this transaction: a rollback of
        // the funding leaves it unspent, a commit spends it with the money.
        if (authorize) await authorize(tx);
        // r25 P0 — ATOMIC FUNDING CLAIM (the single-winner boundary for the
        // ENTIRE economic operation): the DRAFT→FUNDED transition is claimed
        // by an exact-lifecycle CAS on the durable escrow identity. The
        // stale DRAFT read above is a fast-fail convenience, NOT authority.
        // A racing fund (or cancel/expiry) that loses this claim NEVER moves
        // money: no debit, no lock increment, no fee, no history row.
        const claim = await tx.smartEscrow.updateMany({
            where: { id: escrowId, status: 'DRAFT', payerId },
            data: {
                status: 'FUNDED',
                fundedAt: new Date(),
                expiresAt: new Date(Date.now() + fundedExpiryDays * DAY_MS),
                fundTxHash: reference
            }
        });
        if (claim.count !== 1) {
            const current = await tx.smartEscrow.findUnique({
                where: { id: escrowId },
                select: { status: true }
            });
            const err = new Error(`Escrow cannot be funded from status ${current?.status || 'UNKNOWN'}.`);
            err.code = current?.status === 'FUNDED' ? 'ESCROW_ALREADY_FUNDED' : 'ESCROW_STATE_CHANGED';
            throw err;
        }

        // LIMIT-BASED KYC: paying in USDC needs a verified identity. The cap
        // only opens cedi payments, so a limited account is refused here.
        await require('./kycLimitService').assertFundingAllowedTx(tx, { userId: payerId, currency: 'USDC' });

        // r25 — ATOMIC BALANCE CLAIM: a conditional decrement on the payer
        // row makes the insufficient-balance race deterministic (the DB
        // nonneg CHECK is a secondary invariant, never the guard). Losing
        // this claim throws INSUFFICIENT_BALANCE and rolls the funding
        // claim back — the escrow stays DRAFT and the attempt is retryable.
        const debit = await tx.user.updateMany({
            where: { id: payerId, availableBalance: { gte: total } },
            data: { availableBalance: { decrement: total } }
        });
        if (debit.count !== 1) {
            const payer = await tx.user.findUnique({
                where: { id: payerId },
                select: { availableBalance: true }
            });
            const err = new Error(
                `Insufficient balance. Required: ${total.toFixed(6)} USDC (amount + fee), ` +
                `available: ${Number(payer?.availableBalance ?? 0).toFixed(6)} USDC.`
            );
            err.code = 'INSUFFICIENT_BALANCE';
            throw err;
        }

        // b. Lock the principal (fee is NOT locked — it is platform revenue).
        await tx.user.update({
            where: { id: payerId },
            data: { escrowLockedBalance: { increment: amount } }
        });

        // c. Route the fee into SystemProfitFees.
        await _ensureProfitFeesSingleton(tx);
        await tx.systemProfitFees.update({
            where: { id: 1 },
            data: { balance: { increment: fee } }
        });

        // c2. §P.4 AUTHORITATIVE LEDGER — same transaction, fail-closed.
        //   D user:{payer}:liability  (principal + fee: the customer is owed less)
        //   C escrow:{escrowId}:locked (principal: restricted liability reclassification)
        //   C revenue:fees            (fee: platform revenue realized at lock)
        const posting = await ledger.post(tx, {
            idempotencyKey: `ledger:escrow:fund:${escrowId}`,
            entryType: 'ESCROW_LOCK',
            description: 'SmartEscrow funded — principal locked, fee realized',
            reference,
            userId: payerId,
            relatedEntity: 'smartEscrow',
            relatedEntityId: escrowId,
            metadata: { ticketId: escrow.ticketId },
            lines: [
                { account: `user:${payerId}:liability`, debit: _exact(total) },
                { account: `escrow:escrow-${escrowId}:locked`, credit: _exact(amount) },
                { account: 'revenue:fees', credit: _exact(fee) },
            ],
        });
        // r25 P0: an exact ledger replay inside an operation that JUST won
        // its own durable state claim is contradictory evidence — the posting
        // exists while the lifecycle says it cannot. NEVER let a replayed
        // ledger identity permit the rest of the economic operation to
        // proceed a second time: abort (rollback of the whole transaction).
        if (posting.replayed) {
            const err = new Error('Ledger funding identity already committed — refusing a second economic mutation.');
            err.code = 'LEDGER_REPLAY_IN_CLAIMED_OPERATION';
            throw err;
        }

        // d. The escrow is FUNDED (claimed atomically above) — read the row.
        const updated = await tx.smartEscrow.findUnique({ where: { id: escrowId } });

        // e. Canonical TransactionHistory row (payer debit).
        await tx.transactionHistory.create({
            data: {
                userId: payerId,
                type: 'TICKET_ESCROW_FUND',
                // amountUsdc is NEGATIVE: debit (OUT) convention per runDoubleCheck.
                // feeUsdc is always POSITIVE (a cost). Exact Decimal.
                amountUsdc: amount.negated(),
                feeUsdc: fee,
                txHash: reference,
                status: 'COMPLETED'
            }
        });

        // f. AdminProfitLog audit row for the fee (relatedTxId, not notes).
        if (Number(fee) > 0) {
            await tx.adminProfitLog.create({
                data: {
                    amountUsdc: fee,
                    source: 'SMART_ESCROW_FEE',
                    relatedTxId: `escrow_fee_${escrow.ticketId}_${reference}`
                }
            });
        }

        // §r42.1 WIRED CLAIM COMMIT — the funding economics above and the
        // FinancialOperation COMMITTED transition commit or roll back
        // TOGETHER. The stored responseBody is the EXACT wire response the
        // controller res.json()s (same `updated` row object: Prisma Decimal
        // serializes identically), so a same-key replay re-emits the
        // committed result byte-identically and a post-commit crash can
        // never re-execute the funding.
        const response = { success: true, escrow: updated };
        await commitOperation(tx, financialOperation, 200, response);

        return updated;
    });

    setImmediate(() => {
        _getBizOrderService()
            .updateOrderStatusFromEscrow(prisma, escrowId, 'FUNDED')
            .catch((err) => logger.error({ err: err }, '[escrowService.fundEscrow] order sync'));
    });

    // Owner-facing feed: the buyer has funded the escrow.
    setImmediate(() => {
        _getBizNotificationService().notifyOrderEvent(prisma, {
            escrowId,
            type: 'ORDER_FUNDED'
        }).catch((err) => logger.error({ err: err }, '[escrowService.fundEscrow] biz notif'));
    });


    // Realtime convergence: emit only after the $transaction commits.
    if (_socketIo) {
        const payload = {
            escrowId: updatedEscrow.id,
            ticketId: updatedEscrow.ticketId,
            status: updatedEscrow.status,
            amountUsdc: updatedEscrow.amountUsdc,
            payerId: updatedEscrow.payerId,
            payeeId: updatedEscrow.payeeId,
            fundedAt: updatedEscrow.fundedAt,
        };
        try {
            _socketIo.to(`user_${updatedEscrow.payerId}`).emit('escrow_funded', payload);
            _socketIo.to(`user_${updatedEscrow.payeeId}`).emit('escrow_funded', payload);
            _socketIo.to('admin_ops_room').emit('escrow_funded', payload);
        } catch (err) {
            logger.warn({ err, escrowId: updatedEscrow.id }, '[escrowService.fundEscrow] realtime emit failed');
        }
    }

    return { success: true, escrow: updatedEscrow, reference, body: { success: true, escrow: updatedEscrow } };
};

// =============================================================================
// 2b. FUND A CEDI ESCROW — the payer's cedis move from the cedi wallet into the
//     escrow hold. Mirrors fundEscrow step for step: the caller's grant is
//     spent first, the DRAFT→FUNDED claim is the single winner, the debit is a
//     floor-guarded compare-and-set, the posting's identity is
//     ledger:escrow:fund:{id}, and the idempotency claim commits with the money.
//     Refused (nothing written) while the cedi purchase switch is off.
// =============================================================================
const _fundGhsEscrow = async (prisma, escrow, { escrowId, payerId, financialOperation, authorize, fundingSource = null }) => {
    // Fast fail before any work; the authoritative check runs inside the tx.
    await assertNativeGhsPurchaseEnabled(prisma);
    // The payer's side only: the escrow stays cedis whatever the source. Only
    // the cedi wallet is accepted today (USDC_CONVERTED is reserved).
    const source = ghsPostings.acceptedFundingSource(fundingSource);
    ghsPostings.ghsAmountsOf(escrow);

    // Pre-flight (read-only, outside the tx) — the cedi twin of runDoubleCheck:
    // the payer's cedi projection must equal their cedi ledger liability before
    // any of it is spent. A disagreement is a bookkeeping defect to investigate,
    // never something to pay through.
    const { ghsWalletReconciliation } = require('../src/services/nativeGhsWalletService');
    const preflight = await ghsWalletReconciliation({ db: prisma, userId: payerId });
    if (!preflight.reconciled) {
        throw _typedError('GHS_WALLET_UNRECONCILED',
            'Your cedi wallet is being checked and cannot pay right now. Nothing was charged.',
            { details: { residualGhs: preflight.residualExact.toFixed(8) } });
    }

    const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
    const fundedExpiryDays = settings && settings.escrowFundedExpiryDays != null
        ? Number(settings.escrowFundedExpiryDays)
        : FUNDED_EXPIRY_DAYS;
    const reference = randomUUID();

    const updatedEscrow = await prisma.$transaction(async (tx) => {
        if (authorize) await authorize(tx);
        // Authoritative kill-switch read, inside the economic transaction.
        await assertNativeGhsPurchaseEnabled(tx);

        const claim = await tx.smartEscrow.updateMany({
            // The amount and fee read before this transaction are part of the claim: a
            // voucher applied to the order in between (which reprices a DRAFT cedi
            // escrow) makes this claim miss, so the payer is never charged a price
            // they were not shown. They simply fund again at the new price.
            where: { id: escrowId, status: 'DRAFT', payerId, currency: ghsPostings.SETTLEMENT_CURRENCY, amountGhs: escrow.amountGhs, feeGhs: escrow.feeGhs },
            data: {
                status: 'FUNDED',
                fundedAt: new Date(),
                expiresAt: new Date(Date.now() + fundedExpiryDays * DAY_MS),
                fundTxHash: reference,
                fundingSource: source,
            }
        });
        if (claim.count !== 1) {
            const current = await tx.smartEscrow.findUnique({ where: { id: escrowId }, select: { status: true } });
            if (current?.status === 'DRAFT') {
                // Still unpaid, so the price moved under the payer (a voucher was applied or let go).
                throw _typedError('ESCROW_PRICE_CHANGED', 'The price of this order changed. Check the new total and pay again. Nothing was charged.');
            }
            throw _typedError(
                current?.status === 'FUNDED' ? 'ESCROW_ALREADY_FUNDED' : 'ESCROW_STATE_CHANGED',
                `Escrow cannot be funded from status ${current?.status || 'UNKNOWN'}.`);
        }

        // Debit + hold + fee in one balanced cedi posting (throws
        // GHS_INSUFFICIENT_BALANCE and rolls the claim back on a short wallet).
        await ghsPostings.fundGhsEscrowTx(tx, escrow, { reference });

        const updated = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        const response = { success: true, escrow: updated };
        await commitOperation(tx, financialOperation, 200, response);
        return updated;
    });

    setImmediate(() => {
        _getBizOrderService()
            .updateOrderStatusFromEscrow(prisma, escrowId, 'FUNDED')
            .catch((err) => logger.error({ err: err }, '[escrowService.fundGhsEscrow] order sync'));
    });
    setImmediate(() => {
        _getBizNotificationService().notifyOrderEvent(prisma, {
            escrowId,
            type: 'ORDER_FUNDED'
        }).catch((err) => logger.error({ err: err }, '[escrowService.fundGhsEscrow] biz notif'));
    });
    if (_socketIo) {
        const payload = {
            escrowId: updatedEscrow.id,
            ticketId: updatedEscrow.ticketId,
            status: updatedEscrow.status,
            currency: updatedEscrow.currency,
            amountGhs: updatedEscrow.amountGhs,
            amountUsdc: updatedEscrow.amountUsdc,
            payerId: updatedEscrow.payerId,
            payeeId: updatedEscrow.payeeId,
            fundedAt: updatedEscrow.fundedAt,
        };
        try {
            _socketIo.to(`user_${updatedEscrow.payerId}`).emit('escrow_funded', payload);
            _socketIo.to(`user_${updatedEscrow.payeeId}`).emit('escrow_funded', payload);
            _socketIo.to('admin_ops_room').emit('escrow_funded', payload);
        } catch (err) {
            logger.warn({ err, escrowId: updatedEscrow.id }, '[escrowService.fundGhsEscrow] realtime emit failed');
        }
    }

    return { success: true, escrow: updatedEscrow, reference, body: { success: true, escrow: updatedEscrow } };
};

// =============================================================================
// 3. MARK SATISFIED — a party signals completion. Both true → auto-settle.
// =============================================================================
const markSatisfied = async (prisma, { escrowId, userId, authorize = null }) => {
    const escrow = await prisma.smartEscrow.findUnique({ where: { id: escrowId } });
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.status === 'SETTLED') {
        // Idempotent convergence: another request may have committed settlement
        // before this retry reached the service. Never run settlement again.
        return { settled: true, alreadySettled: true, escrow };
    }
    if (!['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'].includes(escrow.status)) {
        // §r41: typed fast-fail (the authoritative claim below enforces the
        // same contract at the DB boundary).
        const err = new Error(`Cannot mark satisfied from status ${escrow.status}.`);
        err.code = 'ESCROW_STATE_CHANGED';
        throw err;
    }
    if (escrow.payerId !== userId && escrow.payeeId !== userId) {
        throw new Error('Only a participant can mark this escrow satisfied.');
    }

    const isPayer = escrow.payerId === userId;
    const data = isPayer ? { payerSatisfied: true } : { payeeSatisfied: true };
    const guard = isPayer ? { payerSatisfied: false } : { payeeSatisfied: false };
    const SATISFIABLE = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];

    // ONE TRANSACTION (§WP-H G). The action-bound grant (when enforced), this
    // party's satisfaction flag and — if both parties are now satisfied — the
    // release to the payee commit together or not at all. Previously the flag
    // was written in its own statement and the release opened a second
    // transaction, so a grant could never be spent atomically with the money,
    // and a failed release left a committed flag behind.
    //
    // Concurrency: both parties' flag claims UPDATE the same escrow row, so
    // PostgreSQL serialises them. The second claim runs after the first
    // commits and its read sees both flags, so exactly one transaction
    // performs the release; _releaseEscrowTx's own status claim is the final
    // single-winner guard.
    //
    // A claim that loses (already marked, terminal state won, already settled)
    // throws a sentinel so the transaction rolls back and a grant is NOT spent
    // on an operation that did nothing.
    const LOST = 'ESCROW_SATISFY_CLAIM_LOST';
    let outcome;
    try {
        outcome = await prisma.$transaction(async (tx) => {
            if (authorize) await authorize(tx);

            // TOCTOU + terminal-state guard: status-bound conditional claim of
            // this party's flag (§r41).
            const claimed = await tx.smartEscrow.updateMany({
                where: { id: escrowId, ...guard, status: { in: SATISFIABLE } },
                data,
            });
            if (claimed.count === 0) {
                const lost = new Error(LOST);
                lost.code = LOST;
                throw lost;
            }
            const current = await tx.smartEscrow.findUnique({ where: { id: escrowId } });

            if (current.payerSatisfied && current.payeeSatisfied) {
                const settled = await _releaseEscrowTx(tx, current, 'SETTLED');
                return { kind: 'SETTLED', escrow: settled };
            }

            // Awaiting the other side: PENDING_SETTLEMENT, status-bound so a
            // terminal escrow is never reverted to pending.
            const pending = await tx.smartEscrow.updateMany({
                where: { id: escrowId, status: { in: SATISFIABLE } },
                data: { status: 'PENDING_SETTLEMENT' },
            });
            if (pending.count !== 1) {
                const lost = new Error(LOST);
                lost.code = LOST;
                throw lost;
            }
            const marked = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
            return { kind: 'PENDING', escrow: marked };
        });
    } catch (err) {
        const lostClaim = err && (err.code === LOST || err.message === 'ESCROW_ALREADY_FINALIZED');
        if (!lostClaim) throw err;
        // Nothing committed. Converge to the truth of the row as it stands now.
        const current = await prisma.smartEscrow.findUnique({ where: { id: escrowId } });
        if (current && current.status === 'SETTLED') {
            return { settled: true, alreadySettled: true, escrow: current };
        }
        if (current && SATISFIABLE.includes(current.status)) {
            const already = isPayer ? current.payerSatisfied : current.payeeSatisfied;
            if (already) throw new Error('You have already marked this escrow as satisfied.');
        }
        const conflict = new Error(
            `Cannot mark satisfied from status ${current ? current.status : 'UNKNOWN'}.`
        );
        conflict.code = 'ESCROW_STATE_CHANGED';
        throw conflict;
    }

    if (outcome.kind === 'SETTLED') {
        // _releaseEscrow's post-commit effects (realtime, order sync, business
        // stats and the owner feed), run only after the commit above.
        _afterReleaseCommitted(prisma, outcome.escrow, escrowId, 'SETTLED');
        return { settled: true, escrow: outcome.escrow };
    }

    // Buyer (payer) signalled completion but the owner hasn't confirmed yet —
    // surface it on the owner-facing feed. (Owner marking their own side needs
    // no notification.)
    if (escrow.payerId === userId) {
        setImmediate(() => {
            _getBizNotificationService().notifyOrderEvent(prisma, {
                escrowId,
                type: 'ORDER_SATISFIED'
            }).catch((err) => logger.error({ err: err }, '[escrowService.markSatisfied] biz notif'));
        });
    }

    // Realtime convergence: emit only after the PENDING_SETTLEMENT commit.
    const pending = outcome.escrow;
    if (_socketIo) {
        const payload = {
            escrowId: pending.id,
            ticketId: pending.ticketId,
            status: pending.status,
            amountUsdc: pending.amountUsdc,
            payerId: pending.payerId,
            payeeId: pending.payeeId,
        };
        try {
            _socketIo.to(`user_${pending.payerId}`).emit('escrow_pending_settlement', payload);
            _socketIo.to(`user_${pending.payeeId}`).emit('escrow_pending_settlement', payload);
            _socketIo.to('admin_ops_room').emit('escrow_pending_settlement', payload);
        } catch (err) {
            logger.warn({ err, escrowId: pending.id }, '[escrowService.markSatisfied] realtime emit failed');
        }
    }

    return { settled: false, escrow: pending };
};

// =============================================================================
// 4. RAISE DISPUTE — moves principal into disputeEscrowBalance, opens dispute.
// =============================================================================
const raiseDispute = async (prisma, { escrowId, raisedById, reason, evidenceUrls }) => {
    const result = await prisma.$transaction(async (tx) => {
        // Authoritative read — INSIDE the transaction that claims the escrow,
        // so the authorization decision is made against the row this
        // transaction will mutate (no TOCTOU window between check and claim).
        const escrow = await tx.smartEscrow.findUnique({
            where: { id: escrowId },
            include: { dispute: true }
        });
        if (!escrow) throw new Error('Escrow not found.');
        if (escrow.dispute) throw new Error('ESCROW_ALREADY_DISPUTED');
        if (!['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'].includes(escrow.status)) {
            throw new Error(`Cannot dispute an escrow in status ${escrow.status}.`);
        }
        if (escrow.payerId !== raisedById && escrow.payeeId !== raisedById) {
            throw new Error('Only a participant can dispute this escrow.');
        }

        const amount = Number(escrow.amountUsdc);

        /*
         * SINGLE-WINNER DISPUTE CLAIM.
         *
         * Two concurrent requests may both have read FUNDED above, but only
         * one can atomically transition FUNDED/IN_PROGRESS/PENDING_SETTLEMENT
         * -> DISPUTED. The loser fails before touching balances or inserting
         * a dispute row.
         */
        const claimed = await tx.smartEscrow.updateMany({
            where: {
                id: escrowId,
                status: { in: ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'] }
            },
            data: { status: 'DISPUTED' }
        });
        if (claimed.count === 0) {
            const current = await tx.smartEscrow.findUnique({
                where: { id: escrowId },
                include: { dispute: true }
            });
            if (current && current.dispute && ['DISPUTED', 'ADMIN_REVIEW'].includes(current.status)) {
                throw new Error('ESCROW_ALREADY_DISPUTED');
            }
            if (current) {
                throw new Error(`Cannot dispute an escrow in status ${current.status}.`);
            }
            throw new Error('Escrow not found.');
        }

        if (isGhsEscrow(escrow)) {
            // A cedi escrow: the held cedis move from the funded hold to the
            // dispute hold (ledger only — there is no User column for them).
            await ghsPostings.disputeGhsEscrowTx(tx, escrow, { raisedById });
        } else {
        // Move the locked principal into the dispute bucket on the payer —
        // atomically guarded (escrowLockedBalance >= amount) so a bucket can
        // never go negative, even on a checkless database. The claim above
        // already guarantees single-winner for this escrow; the guard makes
        // the bucket invariant a database-level property of the statement.
        const moved = await tx.user.updateMany({
            where: {
                id: escrow.payerId,
                escrowLockedBalance: { gte: amount }
            },
            data: {
                escrowLockedBalance: { decrement: amount },
                disputeEscrowBalance: { increment: amount }
            }
        });
        if (moved.count === 0) {
            throw new Error(
                `ESCROW_BUCKET_INSUFFICIENT: payer escrowLockedBalance is short of the ${amount} USDC principal.`
            );
        }

        // §P.4 AUTHORITATIVE LEDGER — liability reclassification, same tx:
        //   D escrow:{escrowId}:locked — released from escrow holding
        //   C user:{payer}:dispute   — restricted into the dispute bucket
        // (The DB race guards above stay: they are the domain concurrency
        // boundaries; the ledger is the accounting truth, not a second
        // balance engine.)
        await ledger.post(tx, {
            idempotencyKey: `ledger:escrow:dispute:${escrowId}`,
            entryType: 'ESCROW_DISPUTE',
            description: 'Escrow disputed — principal reclassified from escrow holding into dispute restriction',
            userId: escrow.payerId,
            relatedEntity: 'smartEscrow',
            relatedEntityId: escrowId,
            metadata: { disputeRaisedById: raisedById ?? null },
            lines: [
                { account: `escrow:escrow-${escrowId}:locked`, debit: _exact(amount) },
                { account: `user:${escrow.payerId}:dispute`, credit: _exact(amount) },
            ],
        });
        }

        // EscrowDispute.escrowId is UNIQUE in Prisma/Postgres — the final
        // database-level one-dispute-per-escrow backstop. A collision here
        // (theoretically unreachable past the claim above) rolls the whole
        // transaction back, including the balance move and the DISPUTED flip.
        const dispute = await tx.escrowDispute.create({
            data: {
                escrowId,
                raisedById,
                reason,
                evidenceUrls: evidenceUrls || []
            }
        });

        const updated = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        return { escrow: updated, dispute };
    });

    // EVERYTHING BELOW IS POST-COMMIT.
    setImmediate(() => {
        _getBizOrderService()
            .updateOrderStatusFromEscrow(prisma, escrowId, 'DISPUTED')
            .catch((err) => logger.error({ err: err }, '[escrowService.raiseDispute] order sync'));
    });

    // Owner-facing feed: a dispute was opened on this order.
    setImmediate(() => {
        _getBizNotificationService().notifyOrderEvent(prisma, {
            escrowId,
            type: 'ORDER_DISPUTED',
            extraMetadata: { disputeId: result.dispute?.id, raisedById }
        }).catch((err) => logger.error({ err: err }, '[escrowService.raiseDispute] biz notif'));
    });

    return result;
};

// =============================================================================
// 5. RESOLVE DISPUTE — admin/worker ruling. Handles all three outcomes.
// =============================================================================
const resolveDispute = async (prisma, { escrowId, adminId, ruling, rulingNotes, payerPct, payeePct }) => {
    if (!['FULL_RELEASE', 'FULL_REFUND', 'SPLIT'].includes(ruling)) {
        throw new Error('ruling must be FULL_RELEASE, FULL_REFUND, or SPLIT.');
    }
    if (ruling === 'SPLIT') {
        const pPct = Number(payerPct);
        const qPct = Number(payeePct);
        if (!Number.isFinite(pPct) || !Number.isFinite(qPct) || Math.abs(pPct + qPct - 100) > 0.001) {
            throw new Error('For SPLIT rulings, payerPct + payeePct must equal 100.');
        }
        if (pPct < 0 || qPct < 0 || pPct > 100 || qPct > 100) {
            throw new Error('For SPLIT rulings, payerPct and payeePct must be between 0 and 100.');
        }
    }

    /*
     * The dispute transition and every financial mutation share ONE
     * transaction. Previously _releaseEscrow/_refundEscrow each opened their
     * OWN transaction and the dispute flip ran after that commit — a failure
     * in the dispute update left committed money movement with an unresolved
     * dispute, and two concurrent resolutions could both pay out. Now:
     * a failed dispute update rolls the money back, and the escrow status
     * claim inside the same transaction guarantees a single financial winner.
     */
    const result = await prisma.$transaction(async (tx) => {
        const escrow = await tx.smartEscrow.findUnique({
            where: { id: escrowId },
            include: { dispute: true }
        });
        if (!escrow) throw new Error('Escrow not found.');
        if (!escrow.dispute) throw new Error('No dispute exists for this escrow.');

        /*
         * IDEMPOTENT CONVERGENCE (sequential replay): a retry AFTER a
         * successfully committed resolution returns the already-committed
         * canonical state and never moves money again.
         */
        if (['RELEASED', 'REFUNDED'].includes(escrow.status) && escrow.dispute.status === 'RESOLVED') {
            return { escrow, dispute: escrow.dispute, alreadyResolved: true };
        }
        if (!['DISPUTED', 'ADMIN_REVIEW'].includes(escrow.status)) {
            throw new Error(`Escrow is not in a resolvable state (status ${escrow.status}).`);
        }

        const resolvedAt = new Date();

        if (ruling === 'FULL_RELEASE') {
            // _releaseEscrowTx performs the atomic escrow claim, the
            // disputeEscrowBalance debit, the payee credit and the
            // transaction-history row — ALL on this same tx client.
            const updatedEscrow = await _releaseEscrowTx(tx, escrow, 'RELEASED');
            const updatedDispute = await tx.escrowDispute.update({
                where: { id: escrow.dispute.id, status: { not: 'RESOLVED' } },
                data: {
                    ruling: 'FULL_RELEASE',
                    rulingNotes: rulingNotes || null,
                    resolvedAt,
                    status: 'RESOLVED',
                    assignedToId: escrow.dispute.assignedToId || adminId
                }
            });
            return { escrow: updatedEscrow, dispute: updatedDispute };
        }

        if (ruling === 'FULL_REFUND') {
            const updatedEscrow = await _refundEscrowTx(tx, escrow, 'REFUNDED', { feeCause: 'DISPUTE_REFUNDED' });
            const updatedDispute = await tx.escrowDispute.update({
                where: { id: escrow.dispute.id, status: { not: 'RESOLVED' } },
                data: {
                    ruling: 'FULL_REFUND',
                    rulingNotes: rulingNotes || null,
                    resolvedAt,
                    status: 'RESOLVED',
                    assignedToId: escrow.dispute.assignedToId || adminId
                }
            });
            return { escrow: updatedEscrow, dispute: updatedDispute };
        }

        // SPLIT — claim RELEASED first, inside this same transaction, so a
        // concurrent resolver cannot interleave balance mutations with us.
        const pPct = Number(payerPct);
        const qPct = Number(payeePct);
        const amount = Number(escrow.amountUsdc);
        const payerAmount = _round6(amount * (pPct / 100));
        // Give the payee the remainder so the two always sum to the principal
        // exactly (no rounding dust left in disputeEscrowBalance).
        const payeeAmount = _round6(amount - payerAmount);
        const releaseRef = randomUUID();
        const refundRef = randomUUID();

        const updatedEscrow = await _claimEscrowStatusTx(
            tx,
            escrowId,
            ['DISPUTED', 'ADMIN_REVIEW'],
            {
                status: 'RELEASED',
                settledAt: resolvedAt,
                releaseTxHash: releaseRef,
                refundTxHash: refundRef
            }
        );

        if (isGhsEscrow(escrow)) {
            // A cedi escrow: the disputed cedis are shared out of the dispute
            // hold into both cedi wallets in one balanced posting (same key,
            // same rounding rule at the pesewa: the payee gets the remainder).
            // The fee stays realized, as for a USDC split.
            await ghsPostings.splitGhsEscrowTx(tx, escrow, { payerPct: pPct, payeePct: qPct, releaseRef, refundRef });
            const updatedGhsDispute = await tx.escrowDispute.update({
                where: { id: escrow.dispute.id, status: { not: 'RESOLVED' } },
                data: {
                    ruling: 'SPLIT',
                    rulingNotes: rulingNotes || null,
                    payerPct: pPct,
                    payeePct: qPct,
                    resolvedAt,
                    status: 'RESOLVED',
                    assignedToId: escrow.dispute.assignedToId || adminId
                }
            });
            return { escrow: updatedEscrow, dispute: updatedGhsDispute };
        }

        // Drain the full principal out of the payer's dispute bucket —
        // atomically guarded against a short bucket.
        const drained = await tx.user.updateMany({
            where: {
                id: escrow.payerId,
                disputeEscrowBalance: { gte: amount }
            },
            data: { disputeEscrowBalance: { decrement: amount } }
        });
        if (drained.count === 0) {
            throw new Error(
                `ESCROW_BUCKET_INSUFFICIENT: payer disputeEscrowBalance is short of the ${amount} USDC principal.`
            );
        }

        // Payer's share back to their available balance.
        if (payerAmount > 0) {
            await tx.user.update({
                where: { id: escrow.payerId },
                data: { availableBalance: { increment: payerAmount } }
            });
            await tx.transactionHistory.create({
                data: {
                    userId: escrow.payerId,
                    type: 'TICKET_ESCROW_REFUND',
                    amountUsdc: payerAmount,
                    feeUsdc: 0,
                    txHash: refundRef,
                    status: 'COMPLETED'
                }
            });
        }

        // Payee's share to their available balance.
        if (payeeAmount > 0) {
            await tx.user.update({
                where: { id: escrow.payeeId },
                data: { availableBalance: { increment: payeeAmount } }
            });
            await tx.transactionHistory.create({
                data: {
                    userId: escrow.payeeId,
                    type: 'TICKET_ESCROW_RELEASE',
                    amountUsdc: payeeAmount,
                    feeUsdc: 0,
                    txHash: releaseRef,
                    status: 'COMPLETED'
                }
            });
        }

        // §P.4 AUTHORITATIVE LEDGER — dispute principal settled in one
        // balanced posting, same tx (idempotent on the escrow's dispute
        // resolution identity):
        //   D user:{payer}:dispute          — dispute restriction released
        //   C user:{payer}:liability        — payer's split share
        //   C user:{payee}:liability        — payee's split share
        // The shares sum to the principal exactly (payee gets the remainder),
        // so the posting balances to zero with no rounding dust.
        await ledger.post(tx, {
            idempotencyKey: `ledger:escrow:dispute:settle:${escrowId}`,
            entryType: 'ESCROW_RELEASE',
            description: `Dispute resolved SPLIT (${pPct}/${qPct}) — restricted principal released to payer and payee`,
            reference: releaseRef,
            userId: escrow.payerId,
            relatedEntity: 'smartEscrow',
            relatedEntityId: escrowId,
            metadata: { ruling: 'SPLIT', payerPct: pPct, payeePct: qPct },
            lines: [
                { account: `user:${escrow.payerId}:dispute`, debit: _exact(amount) },
                { account: `user:${escrow.payerId}:liability`, credit: _exact(payerAmount) },
                { account: `user:${escrow.payeeId}:liability`, credit: _exact(payeeAmount) },
            ],
        });

        const updatedDispute = await tx.escrowDispute.update({
            where: { id: escrow.dispute.id, status: { not: 'RESOLVED' } },
            data: {
                ruling: 'SPLIT',
                rulingNotes: rulingNotes || null,
                payerPct: pPct,
                payeePct: qPct,
                resolvedAt,
                status: 'RESOLVED',
                assignedToId: escrow.dispute.assignedToId || adminId
            }
        });

        return { escrow: updatedEscrow, dispute: updatedDispute };
    });

    /*
     * IMPORTANT: a resolver that loses the escrow claim to a concurrent winner
     * REJECTS with ESCROW_ALREADY_FINALIZED — it never performs or repeats any
     * financial mutation. Sequential retries against an already-committed
     * resolution converge earlier, at the authoritative read inside the
     * transaction (alreadyResolved), so they do not reach this point.
     */

    // Successful resolution side effects happen ONLY HERE, after the
    // authoritative money + dispute transaction has committed.
    if (!result.alreadyResolved) {
        if (ruling === 'FULL_RELEASE') {
            setImmediate(() => {
                _getBizOrderService()
                    .updateOrderStatusFromEscrow(prisma, escrowId, 'RELEASED')
                    .catch((err) => logger.error({ err: err }, '[escrowService.resolveDispute] release order sync'));
            });

            // Business stats — same post-commit semantics as _releaseEscrow.
            setImmediate(async () => {
                try {
                    const order = await prisma.businessOrder.findFirst({
                        where: { escrowId },
                        select: { businessProfileId: true, amountUsdc: true, productId: true }
                    });
                    if (!order) return;
                    // A cedi escrow adds no cedis to the USDC volume counters.
                    const ghs = isGhsEscrow(result.escrow);
                    await prisma.businessProfile.update({
                        where: { id: order.businessProfileId },
                        data: ghs ? { completedEscrows: { increment: 1 } } : {
                            completedEscrows: { increment: 1 },
                            totalVolume: { increment: Number(result.escrow.amountUsdc) }
                        }
                    });
                    if (order.productId && !ghs) {
                        await prisma.businessProduct.update({
                            where: { id: order.productId },
                            data: {
                                totalOrders: { increment: 1 },
                                totalRevenue: { increment: Number(result.escrow.amountUsdc) }
                            }
                        });
                    }
                } catch (err) {
                    logger.error({ err: err }, '[escrowService.resolveDispute] release profile stat sync');
                }
            });

            setImmediate(() => {
                _getBizNotificationService().notifyOrderEvent(prisma, {
                    escrowId,
                    type: 'ORDER_SETTLED'
                }).catch((err) => logger.error({ err: err }, '[escrowService.resolveDispute] release biz notif'));
            });
        }

        if (ruling === 'FULL_REFUND') {
            setImmediate(() => {
                _getBizOrderService()
                    .updateOrderStatusFromEscrow(prisma, escrowId, 'REFUNDED')
                    .catch((err) => logger.error({ err: err }, '[escrowService.resolveDispute] refund order sync'));
            });

            if (_socketIo) {
                const payload = {
                    escrowId: result.escrow.id,
                    ticketId: result.escrow.ticketId,
                    status: result.escrow.status,
                    amountUsdc: result.escrow.amountUsdc,
                    payerId: result.escrow.payerId,
                    payeeId: result.escrow.payeeId,
                    reason: 'REFUND'
                };
                try {
                    _socketIo.to(`user_${result.escrow.payerId}`).emit('escrow_refunded', payload);
                    _socketIo.to(`user_${result.escrow.payeeId}`).emit('escrow_refunded', payload);
                    _socketIo.to('admin_ops_room').emit('escrow_refunded', payload);
                } catch (err) {
                    logger.warn(
                        { err: err, escrowId: result.escrow.id },
                        '[escrowService.resolveDispute] refund realtime emit failed'
                    );
                }
            }

            setImmediate(() => {
                _getBizNotificationService().notifyOrderEvent(prisma, {
                    escrowId,
                    type: 'ORDER_REFUNDED'
                }).catch((err) => logger.error({ err: err }, '[escrowService.resolveDispute] refund biz notif'));
            });
        }

        // SPLIT deliberately introduces no new event type. Keep the existing
        // API/event vocabulary; at minimum, synchronize the canonical order
        // state after commit.
        if (ruling === 'SPLIT') {
            setImmediate(() => {
                _getBizOrderService()
                    .updateOrderStatusFromEscrow(prisma, escrowId, 'RELEASED')
                    .catch((err) => logger.error({ err: err }, '[escrowService.resolveDispute] split order sync'));
            });
        }
    }

    return result;
};

// =============================================================================
// PRIVATE TX PRIMITIVES — the canonical escrow financial mutation path.
//   These operate on a tx client passed IN (they never open their own
//   transaction) so callers can compose the money movement with the dispute
//   transition in ONE atomic unit. Do not create another escrow-finance
//   service; extend or reuse these.
// =============================================================================

// Atomically claim an escrow's status. Returns the refreshed escrow row.
// Throws ESCROW_ALREADY_FINALIZED when another transaction claimed it first —
// the single-winner guard for every financial mutation below.
const _claimEscrowStatusTx = async (tx, escrowId, claimableStatuses, data) => {
    const claim = await tx.smartEscrow.updateMany({
        where: {
            id: escrowId,
            status: { in: claimableStatuses }
        },
        data
    });
    if (claim.count === 0) {
        throw new Error('ESCROW_ALREADY_FINALIZED');
    }
    return tx.smartEscrow.findUnique({ where: { id: escrowId } });
};

// Release (pay the payee) on the caller's transaction.
const _releaseEscrowTx = async (tx, escrow, finalStatus = 'SETTLED') => {
    if (isGhsEscrow(escrow)) return _releaseGhsEscrowTx(tx, escrow, finalStatus);
    const amount = Number(escrow.amountUsdc);
    const fromDispute =
        escrow.status === 'DISPUTED' || escrow.status === 'ADMIN_REVIEW';
    const sourceColumn = fromDispute
        ? 'disputeEscrowBalance'
        : 'escrowLockedBalance';
    const claimableStatuses = fromDispute
        ? ['DISPUTED', 'ADMIN_REVIEW']
        : ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];
    const reference = randomUUID();

    const updatedEscrow = await _claimEscrowStatusTx(tx, escrow.id, claimableStatuses, {
        status: finalStatus,
        settledAt: new Date(),
        releaseTxHash: reference
    });

    // Release the locked principal from the payer's holding bucket. The
    // decrement is ATOMICALLY GUARDED (bucket >= amount in the same UPDATE),
    // so a bucket can never go negative — no check-then-act window, and the
    // same invariant holds on databases without CHECK constraints.
    const drained = await tx.user.updateMany({
        where: {
            id: escrow.payerId,
            [sourceColumn]: { gte: amount }
        },
        data: { [sourceColumn]: { decrement: amount } }
    });
    if (drained.count === 0) {
        throw new Error(
            `ESCROW_BUCKET_INSUFFICIENT: payer ${sourceColumn} is short of the ${amount} USDC principal.`
        );
    }

    // Credit the payee.
    await tx.user.update({
        where: { id: escrow.payeeId },
        data: { availableBalance: { increment: amount } }
    });

    // §P.4 AUTHORITATIVE LEDGER — restricted principal released to the payee,
    // same tx, idempotent on (escrow, final status):
    //   D escrow:{id}:locked | user:{payer}:dispute  — restriction released
    //   C user:{payee}:liability                      — payee liability up
    const releaseSourceAccount = fromDispute
        ? `user:${escrow.payerId}:dispute`
        : `escrow:escrow-${escrow.id}:locked`;
    await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:release:${escrow.id}:${finalStatus}`,
        entryType: 'ESCROW_RELEASE',
        description: `Escrow principal released to payee (status ${finalStatus})`,
        reference,
        userId: escrow.payeeId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { source: releaseSourceAccount },
        lines: [
            { account: releaseSourceAccount, debit: _exact(amount) },
            { account: `user:${escrow.payeeId}:liability`, credit: _exact(amount) },
        ],
    });

    await tx.transactionHistory.create({
        data: {
            userId: escrow.payeeId,
            type: 'TICKET_ESCROW_RELEASE',
            amountUsdc: amount,
            feeUsdc: 0,
            txHash: reference,
            status: 'COMPLETED'
        }
    });

    return tx.smartEscrow.findUnique({ where: { id: escrow.id } });
};

// Refund (return the principal to the payer) on the caller's transaction.
// feeCause (services/feeRefundPolicy REFUND_CAUSE): why it is refunded; the
// published rule for that cause decides whether the Azaman fee realized at
// funding comes back too (taken out of the profit bucket by a guarded
// decrement; if the bucket is short, the fee is recorded as owed on the
// reconciliation queue and the refund still goes through). No cause: the
// principal only, as before.
const _refundEscrowTx = async (tx, escrow, finalStatus = 'REFUNDED', { feeCause = null } = {}) => {
    if (isGhsEscrow(escrow)) return _refundGhsEscrowTx(tx, escrow, finalStatus, { feeCause });
    const amount = Number(escrow.amountUsdc);
    const fromDispute =
        escrow.status === 'DISPUTED' || escrow.status === 'ADMIN_REVIEW';
    const sourceColumn = fromDispute
        ? 'disputeEscrowBalance'
        : 'escrowLockedBalance';
    const claimableStatuses = fromDispute
        ? ['DISPUTED', 'ADMIN_REVIEW']
        : ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];
    const reference = randomUUID();

    await _claimEscrowStatusTx(tx, escrow.id, claimableStatuses, {
        status: finalStatus,
        refundedAt: new Date(),
        refundTxHash: reference
    });

    // Guarded, atomic bucket drain + payer credit in ONE statement — the
    // refund can never take the bucket negative or credit the payer when the
    // bucket is short. If no row matches, the whole transaction rolls back.
    const refunded = await tx.user.updateMany({
        where: {
            id: escrow.payerId,
            [sourceColumn]: { gte: amount }
        },
        data: {
            [sourceColumn]: { decrement: amount },
            availableBalance: { increment: amount }
        }
    });
    if (refunded.count === 0) {
        throw new Error(
            `ESCROW_BUCKET_INSUFFICIENT: payer ${sourceColumn} is short of the ${amount} USDC principal.`
        );
    }

    const feeExact = new Prisma.Decimal(escrow.feeUsdc == null ? 0 : String(escrow.feeUsdc));
    let feeBack = new Prisma.Decimal(0);
    let feeOwed = new Prisma.Decimal(0);
    if (feeCause && feeExact.gt(0)) {
        const { refundsFeeNow } = require('./feeRefundPolicy');
        if (await refundsFeeNow(tx, feeCause)) {
            const taken = await tx.systemProfitFees.updateMany({
                where: { id: 1, balance: { gte: feeExact } },
                data: { balance: { decrement: feeExact } },
            });
            if (taken.count === 1) {
                feeBack = feeExact;
                await tx.user.update({ where: { id: escrow.payerId }, data: { availableBalance: { increment: feeExact } } });
            } else {
                feeOwed = feeExact;
            }
        }
    }
    const creditedExact = new Prisma.Decimal(String(escrow.amountUsdc)).add(feeBack);

    // §P.4 AUTHORITATIVE LEDGER — restricted principal returned to the payer,
    // same tx, idempotent on (escrow, final status):
    //   D escrow:{id}:locked | user:{payer}:dispute  — restriction released
    //   C user:{payer}:liability                      — payer liability restored
    const refundSourceAccount = fromDispute
        ? `user:${escrow.payerId}:dispute`
        : `escrow:escrow-${escrow.id}:locked`;
    await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:refund:${escrow.id}:${finalStatus}`,
        entryType: 'ESCROW_REFUND',
        description: `Escrow principal refunded to payer (status ${finalStatus})`,
        reference,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { source: refundSourceAccount, ...(feeCause ? { feeCause } : {}) },
        lines: [
            { account: refundSourceAccount, debit: _exact(amount) },
            // When the fee comes back, its revenue is reversed.
            ...(feeBack.gt(0) ? [{ account: 'revenue:fees', debit: _exact(feeBack) }] : []),
            { account: `user:${escrow.payerId}:liability`, credit: _exact(feeBack.gt(0) ? creditedExact : amount) },
        ],
    });
    if (feeBack.gt(0)) {
        await tx.adminProfitLog.create({
            data: { amountUsdc: feeBack.negated(), source: 'SMART_ESCROW_FEE', relatedTxId: `escrow_fee_refund_${escrow.id}` },
        });
    }

    await tx.transactionHistory.create({
        data: {
            userId: escrow.payerId,
            type: 'TICKET_ESCROW_REFUND',
            amountUsdc: feeBack.gt(0) ? creditedExact : amount,
            feeUsdc: 0,
            txHash: reference,
            status: 'COMPLETED',
            ...(feeCause && feeExact.gt(0)
                ? { metadata: { priceUsdc: amount, feeRefundedUsdc: feeBack.toNumber(), feeRefundOwedUsdc: feeOwed.toNumber(), feeCause } }
                : {}),
        }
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
                feeUsdc: feeOwed.toFixed(8),
                cause: feeCause,
                action: 'The payment was refunded and the fee is owed back, but the profit bucket could not cover it. Pay the customer the fee, then resolve this.',
            },
        });
    }

    return tx.smartEscrow.findUnique({ where: { id: escrow.id } });
};

// Cedi twins of the two primitives above: the same claimable statuses, the
// same single-winner claim and the same final-status columns; the money moves
// between cedi ledger accounts and cedi wallets (services/ghsEscrowPostings).
const _ghsSource = (escrow) => {
    const fromDispute = escrow.status === 'DISPUTED' || escrow.status === 'ADMIN_REVIEW';
    return {
        fromDispute,
        claimableStatuses: fromDispute ? ['DISPUTED', 'ADMIN_REVIEW'] : ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'],
    };
};

const _releaseGhsEscrowTx = async (tx, escrow, finalStatus) => {
    const { fromDispute, claimableStatuses } = _ghsSource(escrow);
    const reference = randomUUID();
    await _claimEscrowStatusTx(tx, escrow.id, claimableStatuses, {
        status: finalStatus,
        settledAt: new Date(),
        releaseTxHash: reference
    });
    // Always to the merchant's cedi wallet, whatever the payer funded with.
    await ghsPostings.releaseGhsEscrowTx(tx, escrow, { fromDispute, finalStatus, reference });
    return tx.smartEscrow.findUnique({ where: { id: escrow.id } });
};

const _refundGhsEscrowTx = async (tx, escrow, finalStatus, { feeCause = null } = {}) => {
    const { fromDispute, claimableStatuses } = _ghsSource(escrow);
    // A refund goes back to the payer's own funding source. Only the cedi
    // wallet exists today; any other source is refused before anything moves.
    ghsPostings.assertRefundableFundingSource(escrow);
    const reference = randomUUID();
    await _claimEscrowStatusTx(tx, escrow.id, claimableStatuses, {
        status: finalStatus,
        refundedAt: new Date(),
        refundTxHash: reference
    });
    await ghsPostings.refundGhsEscrowTx(tx, escrow, { fromDispute, finalStatus, reference, feeCause });
    return tx.smartEscrow.findUnique({ where: { id: escrow.id } });
};

// =============================================================================
// PRIVATE: _afterReleaseCommitted — the post-commit effects of a release.
// Shared by _releaseEscrow and the atomic markSatisfied transaction so both
// emit, sync the order, update business stats and notify the owner exactly
// the same way, and only after the money has committed.
// =============================================================================
const _afterReleaseCommitted = (prisma, updated, escrowId, finalStatus) => {
    // Realtime convergence: emit only after the $transaction commits.
    if (_socketIo && finalStatus === 'SETTLED') {
        const payload = {
            escrowId: updated.id,
            ticketId: updated.ticketId,
            status: updated.status,
            amountUsdc: updated.amountUsdc,
            payerId: updated.payerId,
            payeeId: updated.payeeId,
            settledAt: updated.settledAt,
        };
        try {
            _socketIo.to(`user_${updated.payerId}`).emit('escrow_settled', payload);
            _socketIo.to(`user_${updated.payeeId}`).emit('escrow_settled', payload);
            _socketIo.to('admin_ops_room').emit('escrow_settled', payload);
        } catch (err) {
            logger.warn({ err: err, escrowId: updated.id }, '[escrowService._releaseEscrow] realtime emit failed');
        }
    }

    setImmediate(() => {
        _getBizOrderService()
            .updateOrderStatusFromEscrow(prisma, escrowId, finalStatus)
            .catch((err) => logger.error({ err: err }, '[escrowService._releaseEscrow] order sync'));
    });

    if (finalStatus === 'SETTLED' || finalStatus === 'RELEASED') {
        setImmediate(async () => {
            try {
                const order = await prisma.businessOrder.findFirst({
                    where: { escrowId },
                    select: { businessProfileId: true, amountUsdc: true, productId: true }
                });
                if (!order) return;
                // A cedi escrow adds no cedis to the USDC volume counters.
                const ghs = isGhsEscrow(updated);
                await prisma.businessProfile.update({
                    where: { id: order.businessProfileId },
                    data: ghs ? { completedEscrows: { increment: 1 } } : {
                        completedEscrows: { increment: 1 },
                        totalVolume:      { increment: Number(updated.amountUsdc) }
                    }
                });
                if (order.productId && !ghs) {
                    await prisma.businessProduct.update({
                        where: { id: order.productId },
                        data: {
                            totalOrders:  { increment: 1 },
                            totalRevenue: { increment: Number(updated.amountUsdc) }
                        }
                    });
                }
            } catch (err) {
                logger.error({ err: err }, '[escrowService._releaseEscrow] profile stat sync');
            }
        });

        // Owner-facing feed: funds delivered to the business.
        setImmediate(() => {
            _getBizNotificationService().notifyOrderEvent(prisma, {
                escrowId,
                type: 'ORDER_SETTLED'
            }).catch((err) => logger.error({ err: err }, '[escrowService._releaseEscrow] biz notif'));
        });
    }

};

// =============================================================================
// PRIVATE: _releaseEscrow — principal → payee.availableBalance.
//   finalStatus 'SETTLED' (auto, source escrowLockedBalance) or
//   'RELEASED' (admin from a dispute, source disputeEscrowBalance).
// =============================================================================
const _releaseEscrow = async (prisma, escrowId, finalStatus = 'SETTLED') => {
    // The authoritative escrow row is read INSIDE the transaction that claims
    // it — closing the helper's own TOCTOU window (a status change between the
    // old outer read and the claim no longer misdirects the balance mutation).
    const updated = await prisma.$transaction(async (tx) => {
        const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        if (!escrow) throw new Error('Escrow not found.');
        return _releaseEscrowTx(tx, escrow, finalStatus);
    });

    _afterReleaseCommitted(prisma, updated, escrowId, finalStatus);
    return updated;
};

// =============================================================================
// PRIVATE: _refundEscrow — principal → payer.availableBalance.
//   Source bucket depends on whether the escrow passed through a dispute.
//   finalStatus 'REFUNDED' (admin/auto refund) or 'EXPIRED' (worker sweep).
// =============================================================================
const _refundEscrow = async (prisma, escrowId, finalStatus = 'REFUNDED', opts = {}) => {
    // Authoritative read inside the claiming transaction (TOCTOU-safe).
    const updated = await prisma.$transaction(async (tx) => {
        const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        if (!escrow) throw new Error('Escrow not found.');
        return _refundEscrowTx(tx, escrow, finalStatus, opts);
    });

    // The transaction callback has completed, so the financial claim is
    // committed before this convergence signal is emitted. All refund callers
    // (expiry worker, Admin/manual resolution, and payer cancellation) therefore
    // share one event producer and cannot drift into duplicate transports.
    if (_socketIo) {
        const payload = {
            escrowId: updated.id,
            ticketId: updated.ticketId,
            status: updated.status,
            amountUsdc: updated.amountUsdc,
            payerId: updated.payerId,
            payeeId: updated.payeeId,
            reason: finalStatus === 'EXPIRED' ? 'EXPIRY' : 'REFUND'
        };
        try {
            _socketIo.to(`user_${updated.payerId}`).emit('escrow_refunded', payload);
            _socketIo.to(`user_${updated.payeeId}`).emit('escrow_refunded', payload);
            _socketIo.to('admin_ops_room').emit('escrow_refunded', payload);
        } catch (err) {
            logger.warn({ err: err, escrowId: updated.id }, '[escrowService._refundEscrow] realtime emit failed');
        }
    }

    // finalStatus is either 'REFUNDED' (admin/manual) or 'EXPIRED' (worker sweep).
    // Both map to BusinessOrderStatus.REFUNDED in updateOrderStatusFromEscrow.
    setImmediate(() => {
        _getBizOrderService()
            .updateOrderStatusFromEscrow(prisma, escrowId, finalStatus)
            .catch((err) => logger.error({ err: err }, '[escrowService._refundEscrow] order sync'));
    });

    // Owner-facing feed: principal returned to the buyer (manual or worker sweep).
    setImmediate(() => {
        _getBizNotificationService().notifyOrderEvent(prisma, {
            escrowId,
            type: 'ORDER_REFUNDED'
        }).catch((err) => logger.error({ err: err }, '[escrowService._refundEscrow] biz notif'));
    });

    return updated;
};

// =============================================================================
// 6. ASSIGN DISPUTE TO ADMIN — escalate to a specific admin/worker.
// =============================================================================
const assignDisputeToAdmin = async (prisma, { escrowId, assignedToId, requestingAdminId }) => {
    const escrow = await prisma.smartEscrow.findUnique({
        where: { id: escrowId },
        include: { dispute: true }
    });
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.status !== 'DISPUTED' && escrow.status !== 'ADMIN_REVIEW') {
        // §r41: same typed contract as the in-transaction claim loss — a
        // resolution that finalized first makes assignment a typed no-op.
        const err = new Error(`Escrow is not disputed (status ${escrow.status}).`);
        err.code = 'ESCROW_ALREADY_FINALIZED';
        throw err;
    }
    if (!escrow.dispute) throw new Error('No dispute exists for this escrow.');

    const assignee = await prisma.user.findUnique({
        where: { id: assignedToId },
        select: { id: true, role: true }
    });
    if (!assignee || assignee.role !== 'ADMIN') {
        throw new Error('assignedToId must reference a user with the ADMIN role.');
    }

    // §r41 — AUTHORITATIVE ESCROW-FIRST ASSIGNMENT (final-audit: dispute
    // assignment resurrection). The stale pre-reads above are fast-fail
    // convenience only. Inside the transaction the ESCROW ROW is the
    // authority: a conditional claim on DISPUTED/ADMIN_REVIEW takes the row
    // lock, so a concurrent resolution (_claimEscrowStatusTx on the same row)
    // serializes with this assignment instead of interleaving.
    //   resolution wins first → escrow RELEASED/REFUNDED, dispute RESOLVED —
    //     the assignment claim loses (count=0) and NOTHING is mutated: the
    //     admin UI gets a typed conflict, the terminal state stands;
    //   assignment wins first → escrow ADMIN_REVIEW, dispute ASSIGNED —
    //     a later resolution remains fully valid (ADMIN_REVIEW is a
    //     claimable resolution state), so money never moves twice.
    // The dispute update runs only while the dispute is still unresolved;
    // because the escrow claim won, a RESOLVED dispute here would be a
    // durable-state contradiction — the P2025 failure rolls the whole
    // transaction (including the escrow claim) back, leaving zero mutation.
    const result = await prisma.$transaction(async (tx) => {
        const claim = await tx.smartEscrow.updateMany({
            where: { id: escrowId, status: { in: ['DISPUTED', 'ADMIN_REVIEW'] } },
            data: { status: 'ADMIN_REVIEW' }
        });
        if (claim.count === 0) {
            const current = await tx.smartEscrow.findUnique({
                where: { id: escrowId },
                select: { status: true }
            });
            const err = new Error(`Escrow is not disputed (status ${current ? current.status : 'UNKNOWN'}).`);
            err.code = 'ESCROW_ALREADY_FINALIZED';
            throw err;
        }
        const dispute = await tx.escrowDispute.update({
            where: { id: escrow.dispute.id, status: { not: 'RESOLVED' } },
            data: { assignedToId, status: 'ASSIGNED' }
        });
        const updated = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        return { escrow: updated, dispute };
    });

    return result;
};

// =============================================================================
// 7. GET ESCROW FOR TICKET — read helper with participant projections.
// =============================================================================
const getEscrowForTicket = async (prisma, ticketId) =>
    prisma.smartEscrow.findUnique({
        where: { ticketId },
        include: {
            dispute: true,
            payer: { select: { id: true, username: true, profilePictureUrl: true } },
            payee: { select: { id: true, username: true, profilePictureUrl: true } }
        }
    });

// =============================================================================
// 8. CANCEL ESCROW — payer aborts the escrow.
//   • DRAFT  → no money ever moved → mark EXPIRED.
//   • FUNDED/IN_PROGRESS/PENDING_SETTLEMENT → refund the locked principal to
//     the payer (via _refundEscrow) and mark REFUNDED.
//   Only the payer may cancel. Mirrors controllers/escrowController.cancelEscrow
//   (DRAFT-only) but adds the funded-refund path; the controller may adopt this
//   service function later. The DRAFT flip is an atomic conditional update so a
//   concurrent fund cannot race a cancel.
// =============================================================================
const cancelEscrow = async (prisma, { escrowId, userId }) => {
    const escrow = await prisma.smartEscrow.findUnique({ where: { id: escrowId } });
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.payerId !== userId) {
        throw new Error('Only the payer can cancel this escrow.');
    }

    if (escrow.status === 'DRAFT') {
        const claim = await prisma.smartEscrow.updateMany({
            where: { id: escrowId, status: 'DRAFT' },
            data: { status: 'EXPIRED' }
        });
        if (claim.count === 0) {
            throw new Error(`Escrow cannot be cancelled from status ${escrow.status}.`);
        }
        return prisma.smartEscrow.findUnique({ where: { id: escrowId } });
    }

    if (['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'].includes(escrow.status)) {
        // _refundEscrow performs the atomic claim + balance move + history row.
        // The payer cancelled: the fee follows the customer-cancel rule.
        return _refundEscrow(prisma, escrowId, 'REFUNDED', { feeCause: 'CUSTOMER_CANCELLED' });
    }

    throw new Error(`Escrow cannot be cancelled from status ${escrow.status}.`);
};

// Transaction-scoped financial primitives for OTHER authoritative services.
// bookingEscrowService.processBusinessNoShow reuses _refundEscrowTx on its
// own caller transaction so the refund, the business-stake penalty, the
// booking terminal transition and the audit row commit as ONE unit.
const refundEscrowInTransaction = _refundEscrowTx;

module.exports = {
    createEscrow,
    createGhsEscrow,
    fundEscrow,
    markSatisfied,
    raiseDispute,
    resolveDispute,
    assignDisputeToAdmin,
    getEscrowForTicket,
    cancelEscrow,
    setSocketIO,
    // Exposed for the expiry worker (Work Item 9).
    _refundEscrow,
    _releaseEscrow,
    // Transaction-scoped canonical financial primitives — reuse these, never
    // reimplement escrow money movement in another service.
    _claimEscrowStatusTx,
    _releaseEscrowTx,
    _afterReleaseCommitted,
    _refundEscrowTx,
    refundEscrowInTransaction,
    // Cedi store checkout (phase 1).
    isGhsEscrow,
    assertNativeGhsPurchaseEnabled,
    resolveGhsEscrowFeePct,
    NATIVE_GHS_PURCHASE_DISABLED,
    // Constants for reuse/testing.
    SMART_ESCROW_FEE_PCT_DEFAULT,
    DRAFT_EXPIRY_HOURS,
    FUNDED_EXPIRY_DAYS
};
