// =============================================================================
// AZAMAN — FIAT SETTLEMENT WEBHOOK ADAPTER
//
// Thin provider adapter. It authenticates/normalizes the provider callback and
// delegates the ledger transition to fiatSettlementService. The service owns
// idempotency and canonical TransactionHistory state; this controller owns only
// transport, notifications and realtime projections.
// =============================================================================

const crypto = require('crypto');
const logger = require('../src/config/logger');
const { settleFiatWithdrawal } = require('../services/fiatSettlementService');
const { recordProviderSettlementAttempt } = require('../services/providerSettlementAttemptService');
const { recordReconciliationExceptionLoud } = require('../services/reconciliationExceptionService');
const fiatLiquidity = require('../src/services/fiatLiquidityService');

const notificationService = (req) => {
    const existing = req.app.get('notificationService');
    if (existing) return existing;
    const NotificationService = require('../services/notificationService');
    return new NotificationService(req.app.get('prisma'), req.app.get('socketio'));
};

const constantTimeEqual = (left, right) => {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    const a = Buffer.from(left, 'utf8');
    const b = Buffer.from(right, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ONE verifier for every Moolre callback (src/services/moolreWebhookAuth): the
// documented X-Moolre-Signature, or the legacy data.secret until Moolre's
// sunset; the undocumented static header is accepted outside production only.
const { verifyMoolreCallback } = require('../src/services/moolreWebhookAuth');
const { isClosedAccountRefusal, flagClosedAccount } = require('../services/accountDeletion/lateMoney');
const authenticateMoolre = (req) => {
    const verdict = verifyMoolreCallback({
        headers: req.headers,
        rawBody: req.rawBody,
        body: req.body,
        secret: process.env.MOOLRE_WEBHOOK_SECRET,
    });
    if (verdict.ok) return { ok: true };
    return verdict.status === 503
        ? { ok: false, code: 503, message: 'Webhook endpoint is not configured.' }
        : { ok: false, code: 401, message: 'Invalid webhook authentication.' };
};
const authenticateMtn = (req) => {
    const secret = process.env.MTN_WEBHOOK_SECRET;
    if (!secret) return { ok: false, code: 503, message: 'Webhook endpoint is not configured.' };
    return constantTimeEqual(req.headers['x-mtn-webhook-secret'], secret)
        ? { ok: true }
        : { ok: false, code: 401, message: 'Invalid webhook signature.' };
};

const normalizeMoolre = (body) => {
    // The transaction state lives in data (or, for a documented payout webhook,
    // in its single hook's data). The envelope's own status/code describe the
    // delivery, not the payout: Moolre documents a failed hook carrying
    // "status": 1, so the envelope is never read as a payout outcome. A body
    // with no data, or a multi-hook batch, normalises to no status (ignored);
    // reconciliation then resolves the payout from Transfer Status.
    const data = body?.data && typeof body.data === 'object' ? body.data : null;
    let payload = null;
    if (data && Array.isArray(data.hooks)) {
        payload = data.hooks.length === 1 && data.hooks[0]?.data && typeof data.hooks[0].data === 'object'
            ? data.hooks[0].data
            : null;
    } else if (data) {
        payload = data;
    } else if (body && body.txstatus !== undefined && body.txstatus !== null) {
        // A flat body carrying the TRANSACTION field txstatus. Moolre's envelope
        // has no txstatus, so this cannot be the delivery status; only txstatus
        // is read from it below, never the envelope-level status.
        payload = { ...body, status: undefined };
    }
    if (!payload) {
        return { reference: null, status: null, providerTxId: null, reason: body?.message || null, amountGhs: null };
    }
    const rawStatus = payload.txstatus ?? payload.status;
    const upper = String(rawStatus ?? '').toUpperCase();
    let status;
    if (upper === '1' || ['SUCCESS', 'SUCCESSFUL', 'COMPLETED', 'PAID'].includes(upper)) status = 'SUCCESSFUL';
    else if (upper === '2' || ['FAILED', 'REJECTED', 'REVERSED', 'CANCELLED'].includes(upper)) status = 'FAILED';
    else if (upper === '0' || ['PENDING', 'PROCESSING'].includes(upper)) status = 'PENDING';
    else status = null;

    return {
        reference: payload.externalref || payload.reference || payload.externalId || null,
        status,
        providerTxId: payload.transactionid || payload.txid || payload.id || null,
        reason: payload.reason || body?.message || null,
        // r20 P0: the provider-reported payout amount when the callback carries
        // one. Validated against the durable committed economics (never the
        // current rate) by bindOutboundSettlementEvidence; when the callback
        // contract omits it, the residual binding is the authenticated
        // provider identity + the provider-named externalref (documented).
        amountGhs: payload.amount != null && payload.amount !== '' ? Number(payload.amount) : null
    };
};

const normalizeMtn = (body) => {
    const payload = body || {};
    const upper = String(payload.status || '').toUpperCase();
    let status;
    if (['SUCCESS', 'SUCCESSFUL'].includes(upper)) status = 'SUCCESSFUL';
    else if (upper === 'FAILED') status = 'FAILED';
    else if (upper === 'PENDING') status = 'PENDING';
    else status = null;
    return {
        reference: payload.reference || payload.referenceId || null,
        status,
        providerTxId: payload.providerTxId || payload.financialTransactionId || null,
        reason: payload.message || payload.reason || null,
        // r20 P0: enforced against the durable economics when the callback
        // carries an amount; a documented residual otherwise.
        amountGhs: payload.amount != null && payload.amount !== '' ? Number(payload.amount) : null
    };
};

const handleSettlement = (provider, authenticate, normalize) => async (req, res) => {
    const auth = authenticate(req);
    if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });

    const normalized = normalize(req.body || {});
    if (!normalized.reference || !normalized.status) {
        return res.status(400).json({
            success: false,
            message: provider === 'MOOLRE'
                ? 'reference (externalref) and a recognized status are required.'
                : 'reference (or referenceId) and a recognized status are required.'
        });
    }

    if (normalized.status === 'PENDING') {
        const prisma = req.app.get('prisma');
        const io = req.app.get('socketio');
        const row = await prisma.transactionHistory.findUnique({ where: { txHash: normalized.reference } });
        if (row) {
            // §P.5-D OUTBOUND EVIDENCE: the intermediate PENDING observation is
            // durable too (append-only; replays converge). No ledger mutation
            // happens on PENDING, so a persistence failure is logged loudly as
            // an exception row rather than failing an acknowledgement that
            // mutated nothing.
            try {
                await fiatLiquidity.recordProviderEvent(prisma, {
                    provider,
                    rail: 'MOMO',
                    direction: 'OUTBOUND',
                    status: 'PENDING',
                    providerRef: normalized.providerTxId,
                    dedupKey: `event:payout-outbound:${provider}:${normalized.reference}:PENDING`,
                    relatedReference: normalized.reference,
                    raw: { source: 'provider_callback' },
                });
            } catch (evidenceErr) {
                logger.error({ err: evidenceErr, reference: normalized.reference, provider },
                    '[fiatSettlementWebhook] §P.5-D PENDING observation persistence failed');
                await recordReconciliationExceptionLoud(prisma, {
                    entityType: 'TRANSACTION',
                    entityId: normalized.reference,
                    reference: normalized.providerTxId,
                    reason: 'OUTBOUND_EVIDENCE_PERSISTENCE_FAILED',
                    details: { provider, observedStatus: 'PENDING' },
                }, {
                    escalate: () => io && io.to('admin_ops_room').emit('admin_alert', {
                        type: 'RECONCILIATION_EVIDENCE_WRITE_FAILED',
                        timestamp: new Date().toISOString(),
                    }),
                });
            }
            await recordProviderSettlementAttempt(prisma, {
                reference: normalized.reference,
                provider,
                providerReference: normalized.reference,
                providerTransactionId: normalized.providerTxId,
                status: 'PENDING'
            });
        }
        if (row && io) {
            io.to(`user_${row.userId}`).emit('withdrawal_progress', {
                reference: normalized.reference,
                status: 'PENDING',
                stage: 'PROCESSING',
                label: 'Transfer in progress...',
                pct: 60,
                timestamp: new Date().toISOString()
            });
        }
        return res.status(200).json({ success: true, message: 'PENDING status acknowledged; no ledger mutation.' });
    }

    try {
        const prisma = req.app.get('prisma');
        const io = req.app.get('socketio');
        const emitBalanceUpdate = req.app.get('emitBalanceUpdate');
        const result = await settleFiatWithdrawal(prisma, { ...normalized, provider });

        if (result.changed && emitBalanceUpdate) {
            await emitBalanceUpdate(result.userId);
        }

        if (io) {
            io.to(`user_${result.userId}`).emit('withdrawal_progress', {
                reference: result.reference,
                status: result.status,
                stage: result.status === 'COMPLETED' ? 'COMPLETED' : 'FAILED',
                label: result.status === 'COMPLETED'
                    ? 'Money sent to your MoMo wallet!'
                    : 'Transfer failed. Your balance has been refunded.',
                pct: result.status === 'COMPLETED' ? 100 : 0,
                providerTxId: result.providerTxId || null,
                timestamp: new Date().toISOString()
            });
            io.to(`user_${result.userId}`).emit('withdrawal_settled', {
                reference: result.reference,
                status: result.status,
                providerTxId: result.providerTxId || null,
                changed: result.changed,
                timestamp: new Date().toISOString()
            });

            // Admin is a projection of the same canonical settlement. Publish a
            // small invalidation signal to the admin room; the portal refetches
            // authoritative data instead of trusting this payload as ledger truth.
            io.to('admin_ops_room').emit('admin_alert', {
                type: result.status === 'COMPLETED' ? 'WITHDRAWAL_SETTLED' : 'WITHDRAWAL_FAILED',
                reference: result.reference,
                status: result.status,
                providerTxId: result.providerTxId || null,
                changed: result.changed,
                timestamp: new Date().toISOString()
            });
        }

        if (result.status === 'FAILED' && result.changed) {
            try {
                await notificationService(req).sendNotification({
                    userId: result.userId,
                    title: 'Withdrawal Reversed',
                    body: `The mobile-money payout for reference ${result.reference} could not be completed. Your funds have been returned to your wallet.`,
                    category: 'GENERAL',
                    actionPayload: { action: 'OPEN_WALLET', reference: result.reference }
                });
            } catch (notificationError) {
                logger.error({ err: notificationError }, `[${provider}] settlement notification failed`);
            }
        }

        return res.status(200).json({
            success: true,
            message: result.status === 'COMPLETED' ? 'Settlement confirmed.' : 'Settlement failure handled.',
            data: {
                reference: result.reference,
                status: result.status,
                changed: result.changed,
                providerTxId: result.providerTxId || null,
                alreadyReversed: result.alreadyReversed || false,
                conflictingTerminalCallback: result.conflictingTerminalCallback || false
            }
        });
    } catch (error) {
        logger.error({ err: error, provider, reference: normalized.reference }, '[fiatSettlementWebhook] processing failed');
        // Account deletion: a failed payout would be returned to a closed account. The database
        // refuses the credit; hold the return for a person and acknowledge the provider.
        if (isClosedAccountRefusal(error)) {
            const prismaForHold = req.app.get('prisma');
            const row = await prismaForHold.transactionHistory.findUnique({ where: { txHash: normalized.reference } }).catch(() => null);
            await flagClosedAccount(prismaForHold, { userId: row ? row.userId : 0, source: 'PAYOUT_RETURN', ref: normalized.reference, amount: normalized.amountGhs != null ? Number(normalized.amountGhs).toFixed(2) : 0, currency: 'GHS', note: 'A failed payout was due back to a closed account; not credited.' });
            return res.status(200).json({ success: true, message: 'Payout return for a closed account; held for review, not credited.', data: { reference: normalized.reference, held: true } });
        }
        const status = error.code === 'UNKNOWN_REFERENCE' ? 404
            : (error.code === 'WRONG_TRANSACTION_TYPE' || error.code === 'SETTLEMENT_EVIDENCE_REJECTED') ? 409
            : 500;
        return res.status(status).json({ success: false, message: error.message });
    }
};

module.exports = {
    // r20 P0: canonical provider identity, matching the adapters'
    // PROVIDER_NAME so one rail = one identity across dispatch, poll and
    // callback evidence (the previous 'MOOLRE' label is a legacy alias —
    // existing evidence rows are durable history and are never rewritten;
    // new observations converge under the canonical key).
    moolreDisbursementWebhook: handleSettlement('MOOLRE_DISBURSEMENT', authenticateMoolre, normalizeMoolre),
    mtnDisbursementWebhook: handleSettlement('MTN_MOMO_DISBURSEMENT', authenticateMtn, normalizeMtn),
    // Exported for the contract tests of the parser itself.
    _normalizeMoolre: normalizeMoolre,
};
