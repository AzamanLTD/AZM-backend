// controllers/tradeController.js
// =============================================================================
// AZAMAN V2 — TRADE CONTROLLER
//
// V2 ground rules (see AZAMAN_MASTER_SOUL.md §4):
//   - Trade completion happens ONLY through services/p2p.service.completeTrade,
//     reachable via POST /api/p2p/complete. The legacy `releaseAssets` handler
//     and the `vendor_release_crypto` socket handler have been removed.
//   - Vendor-side escrow uses `escrowLockedBalance` (V2 ledger split). The
//     legacy `lockedBalance` field is no longer mutated here.
//   - Messages use the V2 Conversation/Message schema. The trade conversation
//     is lazily created (Conversation.type = 'TRADE', tradeId = String(id)).
// =============================================================================

const logger = require('../src/config/logger');
const { requireConsumedStepUp, isStepUpRejection, respondStepUpRejected } = require('../middleware/requireActionStepUp');
const { Prisma } = require('@prisma/client');
const ledger = require('../services/ledgerService');
const _exact = (n) => (n instanceof Prisma.Decimal ? n.toFixed(8) : Number(n).toFixed(8));
const { PUSH_FIELDS, pushTo } = require('../services/notificationChoices');
const gamification = require('../services/vendorGamificationService');
const { parsePagination, buildPageEnvelope, probeTake, splitProbe } = require('../utils/pagination');
const { resolveFeeProfile } = require('../services/feeProfileService');
const { audit } = require('../utils/audit');
const { withOwnStars } = require('../services/messageStarService');
const { withReadMarks } = require('../services/privacyChoices');

/**
 * Phase N helper: retrieve the singleton NotificationService from app context.
 */
function _getNotificationService(req) {
    const svc = req.app.get('notificationService');
    if (svc) return svc;
    const NotificationService = require('../services/notificationService');
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    return new NotificationService(prisma, io);
}

// ── Constants ────────────────────────────────────────────────────────────────
const PROOF_NOTICE =
    "PAYMENT SUBMITTED. " +
    "VENDOR: Verify the receipt of funds before releasing assets. " +
    "BUYER: You have marked the order as paid. Please wait for verification.";

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Lazily fetch (or create) the V2 Conversation row for a trade.
 * Both the buyer and the vendor are connected as participants.
 */
const _getOrCreateTradeConversation = async (tx, trade) => {
    const tradeIdStr = String(trade.id);
    let conv = await tx.conversation.findUnique({ where: { tradeId: tradeIdStr } });
    if (conv) return conv;

    return tx.conversation.create({
        data: {
            type:    'TRADE',
            tradeId: tradeIdStr,
            participants: {
                connect: [{ id: trade.userId }, { id: trade.vendorId }]
            }
        }
    });
};

// A trade as its answer carries it: the buyer and vendor are { id, username }.
// Their rows are read with fcmToken for push notifications; the other party's
// push token was sent back in the initiate and accept answers.
const _publicParty = (party, id) => (party ? { id: party.id ?? id, username: party.username } : party);
const _tradeForResponse = (trade) => ({
    ...trade,
    user: _publicParty(trade.user, trade.userId),
    vendor: _publicParty(trade.vendor, trade.vendorId),
});

// =============================================================================
// 1. INITIATE TRADE — Smart Queue State Machine
//
//    Gate logic:
//      1. Count active trades on this Ad (status IN [PENDING_PAYMENT, PAID, DISPUTED])
//      2. If count >= ad.maxConcurrentTrades  → place buyer in TradeQueue (WAITING)
//      3. Otherwise                           → create the Trade as normal
//
//    All balance mutations inside a single $transaction. Vendor-side lock now
//    uses `escrowLockedBalance` (V2) instead of legacy `lockedBalance`.
// =============================================================================
exports.initiateTrade = async (req, res) => {
    const prisma            = req.app.get('prisma');
    const io                = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const { adId, amountCrypto, amountFiat, paymentMethod, idempotencyKey, buyerPaymentDetails } = req.body;
        const userId = req.user.id;

        // ── §r42 idempotency disposition ─────────────────────────────────────
        // Trade initiation is an UNWIRED route (no in-transaction claim
        // transition), so its default disposition is RETAIN. Every guard
        // below runs BEFORE the economic $transaction — until then, nothing
        // has committed, so a 4xx here provably rolled nothing back and the
        // claim is marked releasable (the key stays reusable). The flag is
        // cleared immediately before the $transaction: from that point on,
        // a failure — including a post-commit failure surfacing as 4xx
        // through the outer catch — RETAINS the claim, so the same key can
        // never admit a second trade/queue entry.
        res.locals.financialClaimRelease = true;

        // --- Phase ADMIN-CONTROL-2 FIX 3: Server-side KYC gate ---
        const buyerKyc = await prisma.user.findUnique({
            where: { id: userId },
            select: { kycStatus: true, banStatus: true }
        });
        if (!buyerKyc) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }
        if (buyerKyc.kycStatus !== 'VERIFIED') {
            return res.status(403).json({
                success: false,
                code: 'KYC_REQUIRED',
                message: 'KYC verification is required before trading. Please complete identity verification in your profile settings.'
            });
        }

        // HIGH-6: Input validation
        if (!adId) {
            return res.status(400).json({ success: false, message: 'adId is required.' });
        }
        if (!amountCrypto || isNaN(parseFloat(amountCrypto)) || parseFloat(amountCrypto) <= 0) {
            return res.status(400).json({ success: false, message: 'amountCrypto must be a positive number.' });
        }
        if (!amountFiat || isNaN(parseFloat(amountFiat)) || parseFloat(amountFiat) <= 0) {
            return res.status(400).json({ success: false, message: 'amountFiat must be a positive number.' });
        }
        if (parseFloat(amountCrypto) > 1000000) {
            return res.status(400).json({ success: false, message: 'Trade amount exceeds maximum allowed.' });
        }

        // §r42 — duplicate-trade protection is the durable shared idempotency
        // authority (FinancialOperation claim, userId+endpoint+key unique).
        // The HIGH-12 heuristic this replaces was a check-then-act findFirst on
        // (userId, same amounts, last 60s) — it protected nothing under
        // concurrency (both racing requests passed the lookup) and could
        // reject a legitimate second trade with identical amounts inside the
        // window.

        const ad = await prisma.ad.findUnique({
            where:   { id: parseInt(adId) },
            include: { vendor: true, tradeAccount: true }
        });

        if (!ad)
            return res.status(404).json({ success: false, message: 'Advertisement no longer exists.' });
        if (ad.status !== 'ACTIVE')
            return res.status(400).json({ success: false, message: 'This advertisement is not currently active.' });
        if (ad.vendorId === userId)
            return res.status(400).json({ success: false, message: 'You cannot trade with your own advertisement.' });

        // ── Phase F (2026-05-25): BUY ads re-enabled ──────────────────────
        // Phase D-2 corrected the settlement model. The env-flag gate has
        // been removed. BUY ad trades are now fully supported with correct
        // escrow handling (buyer's availableBalance → escrowLockedBalance).

        // HIGH-6: Validate amount is within ad's min/max limits
        const cryptoAmount = parseFloat(amountCrypto);
        if (cryptoAmount < ad.minLimit) {
            return res.status(400).json({
                success: false,
                message: `Amount is below the minimum limit of ${ad.minLimit}.`
            });
        }
        if (cryptoAmount > ad.maxLimit) {
            return res.status(400).json({
                success: false,
                message: `Amount exceeds the maximum limit of ${ad.maxLimit}.`
            });
        }

        const vendorId = ad.vendorId;
        const isSellAd = ad.type === 'SELL';

        // ── Phase F2: SELL ads — buyer payment details are OPTIONAL at initiation.
        // The buyer sees the vendor's payment details in the active trade screen
        // and provides their sender identity after clicking "Paid".
        let validatedBuyerDetails = null;
        if (isSellAd && buyerPaymentDetails && typeof buyerPaymentDetails === 'object' && Object.keys(buyerPaymentDetails).length > 0) {
            // Validate if provided (optional)
            const methodType = ad.tradeAccount?.methodType || ad.paymentMethod;
            const { validateAccountDetails } = require('../services/tradeAccountValidation');
            const validation = validateAccountDetails(methodType, buyerPaymentDetails);
            if (!validation.valid) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_BUYER_DETAILS',
                    message: validation.error
                });
            }
            validatedBuyerDetails = buyerPaymentDetails;
        }

        // ── Phase F2: P2P trades use flat USDC fee, no GHS oracle math ─────
        // The oracle rate (liveUsdToGhs) is ONLY for the internal MoMo
        // deposit/withdrawal rail. P2P trades are USDC↔USD (1:1 parity
        // minus platform fee). Escrow amount = amountCrypto directly.
        const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        if (!settings) throw new Error('Global settings offline.');

        // Snapshot the vendor's trade account details for this trade
        const vendorData = await prisma.user.findUnique({ where: { id: vendorId } });
        let snapshotDetails = vendorData.paymentDetails || {};
        // If the ad links to a specific trade account, use those details
        if (ad.tradeAccountId) {
            const tradeAccount = await prisma.tradeAccount.findUnique({
                where: { id: ad.tradeAccountId }
            });
            if (tradeAccount) {
                snapshotDetails = {
                    methodType: tradeAccount.methodType,
                    ...tradeAccount.accountDetails
                };
            }
        }

        // From here on the economic transaction is in play: clear the
        // pre-economics release mark (§r42). Any failure from this point —
        // in-transaction OR after commit — retains the claim.
        res.locals.financialClaimRelease = false;

        // ══ SMART QUEUE GATE + TRADE CREATION (ALL inside $transaction) ══════
        // CRITICAL-7: Both the capacity check AND the trade creation happen in a
        // single atomic transaction to prevent race conditions where two requests
        // both pass the capacity check simultaneously.
        const tradeResult = await prisma.$transaction(async (tx) => {
            // QUEUE-ADMISSION / TRADE-CREATION RE-CHECK UNDER LOCK
            // (2026-10-20 final review): the ad was read OUTSIDE this
            // transaction; a vendor may have deactivated/archived it since.
            // Lock the Ad row (the same terminal lock archiveAd /
            // deactivateAd / toggleAdStatus take) as the FIRST statement and
            // re-read its current status: no WAITING queue entry and no
            // trade may be created against an ad that is no longer ACTIVE
            // (or is legacy-marked archived via archivedAt). This
            // transaction never takes the TradeAccount lock, so the
            // TradeAccount→Ad lock order cannot invert.
            const lockedAd = await tx.$queryRaw`
                SELECT "status", "archivedAt" FROM "Ad"
                WHERE "id" = ${ad.id}
                FOR UPDATE`;
            if (!lockedAd[0] || lockedAd[0].status !== 'ACTIVE' || lockedAd[0].archivedAt) {
                return { adInactive: true };
            }

            // §WP-H G — the grant (when enforced) is spent once the ad is
            // known to be ACTIVE: the queue entry or the trade it authorises
            // commits with it, or neither does. A rejection above spends nothing.
            await requireConsumedStepUp(tx, req);

            // Count active trades INSIDE the transaction (prevents race condition)
            //
            // CAPACITY POLICY (2026-10-20 A2, audited against the real state
            // machine): every UNFINALIZED trade consumes one
            // maxConcurrentTrades slot from creation to a terminal state.
            // V2 vendor-approval flow creates trades as PENDING (this file,
            // trade.create below), and acceptTrade transitions
            // PENDING → PENDING_PAYMENT. The previous filter omitted PENDING,
            // which made vendor-pending requests invisible to the gate: a
            // buyer could initiate unlimited PENDING trades past a busy ad
            // and the vendor could accept them all into PENDING_PAYMENT —
            // exceeding maxConcurrentTrades and bypassing the waiting queue.
            // acceptTrade never re-checks capacity (it must not strand an
            // accepted request), so INITIATION is the single capacity gate
            // and it must count PENDING. PENDING_PAYMENT/PAID/DISPUTED keep
            // counting; terminal states (CANCELLED/COMPLETED/EXPIRED) never do.
            const ACTIVE_TRADE_STATUSES = ['PENDING', 'PENDING_PAYMENT', 'PAID', 'DISPUTED'];
            const activeTradeCount = await tx.trade.count({
                where: {
                    vendorId,
                    status: { in: ACTIVE_TRADE_STATUSES }
                }
            });

            if (activeTradeCount >= ad.maxConcurrentTrades) {
                // QUEUE PATH — return special marker
                //
                // A1 — ONE WAITING ENTRY PER (buyer, ad) INVARIANT.
                // The canonical path previously created a queue row
                // unconditionally, so a buyer already WAITING on this ad who
                // re-initiated (fresh idempotency key, e.g. after a client
                // retry storm or a second device) got a SECOND row: their
                // queue position inflated and both rows later promoted the
                // same buyer twice. Dedup runs HERE, inside the same
                // transaction and under the same Ad-row FOR UPDATE lock that
                // serializes every queue-entry insert on this ad (the queue
                // route takes the identical lock), so the check-then-insert
                // pair is race-free per ad across BOTH initiation paths.
                const existingEntry = await tx.tradeQueue.findFirst({
                    where: { buyerId: userId, adId: ad.id, status: 'WAITING' }
                });
                if (existingEntry) {
                    const existingPosition = await tx.tradeQueue.count({
                        where: { adId: ad.id, status: 'WAITING', joinedAt: { lte: existingEntry.joinedAt } }
                    });
                    return { alreadyQueued: true, queueEntry: existingEntry, queuePosition: existingPosition };
                }

                const queueEntry = await tx.tradeQueue.create({
                    data: { buyerId: userId, adId: ad.id, status: 'WAITING' }
                });
                const queuePosition = await tx.tradeQueue.count({
                    where: { adId: ad.id, status: 'WAITING' }
                });

                // Phase N: notification moved post-commit for full pipeline delivery.

                return { queued: true, queueEntry, queuePosition, _queueNotification: {
                    userId,
                    title: 'You Are In The Queue',
                    body: `This vendor is busy. You are #${queuePosition} in the queue.`,
                    category: 'GENERAL',
                    actionPayload: {
                        route: '/queue',
                        action: 'OPEN_QUEUE',
                        adId: String(ad.id),
                        queueId: queueEntry.id,
                        queuePosition
                    }
                }};
            }

            // NORMAL TRADE PATH — create the trade
            // V2 Vendor Approval Flow: No escrow lock at initiation.
            // Trade is created as PENDING. Escrow is locked only when
            // the vendor explicitly accepts via POST /api/trades/accept.

            const windowMinutes = ad.maxPaymentWindow || 15;

            const newTrade = await tx.trade.create({
                data: {
                    crypto: ad.crypto || 'USDT',
                    amountCrypto: cryptoAmount,
                    amountFiat: parseFloat(amountFiat),
                    currency: 'USD',
                    type: ad.type,
                    rate: 1.0,
                    status: 'PENDING',
                    user: { connect: { id: userId } },
                    vendor: { connect: { id: vendorId } },
                    paymentMethod: ad.paymentMethod || paymentMethod || 'Zelle',
                    vendorPaymentDetails: snapshotDetails,
                    buyerPaymentDetails: validatedBuyerDetails,
                    selectedTimeframe: windowMinutes,
                    expiresAt: new Date(Date.now() + 24 * 60 * 60_000) // 24h placeholder until vendor accepts
                },
                include: {
                    user: { select: { username: true, fcmToken: true } },
                    vendor: { select: { username: true, fcmToken: true } }
                }
            });

            return { queued: false, trade: newTrade };
        });

        // A1 — already-WAITING on this ad via ANY path (queue route or a
        // previous canonical admission that queued): converge on the queue
        // route's already-queued contract. NO new row was created; the
        // 200 is COMMITTED by the idempotency middleware (2xx bookkeeping)
        // so a same-key retry replays byte-meaningfully — one entry, ever.
        if (tradeResult.alreadyQueued) {
            return res.status(200).json({
                success: true,
                queued: true,
                alreadyQueued: true,
                message: 'You are already in the queue for this ad.',
                queuePosition: tradeResult.queuePosition,
                queueId: tradeResult.queueEntry.id,
                joinedAt: tradeResult.queueEntry.joinedAt
            });
        }

        // ── Handle queue result (post-transaction side effects) ───────────────
        // The ad went inactive (deactivated/archived) between the
        // optimistic read and the locked re-check inside the transaction:
        // refuse truthfully. Per §r42 the financial claim is RETAINED —
        // the key stays consumed for this attempt.
        if (tradeResult.adInactive) {
            // PROVABLY PRE-ECONOMIC RELEASE (2026-10-20 review): the marker
            // is produced ONLY by the transaction's FIRST statement — the
            // locked ad-status recheck. When it returns, zero trades or
            // queue entries have been written and zero economics ran; the
            // transaction committed as a read-only no-op. §r42 requires the
            // claim be RELEASED here, not retained — otherwise the key is
            // permanently poisoned for a request that never proceeded.
            // ONLY this exact branch marks releasable; every other 4xx
            // after the transaction (and any thrown path) keeps RETAIN
            // semantics, so a committed mutation can never release its own
            // claim.
            res.locals.financialClaimRelease = true;
            return res.status(400).json({ success: false, message: 'This advertisement is not active.' });
        }

        if (tradeResult.queued) {
            io.to(`user_${userId}`).emit('queued', {
                adId: ad.id,
                queueId: tradeResult.queueEntry.id,
                queuePosition: tradeResult.queuePosition,
                message: `This vendor is at capacity (${ad.maxConcurrentTrades} active trades). You are #${tradeResult.queuePosition} in the queue.`
            });

            // Phase N: fire queue notification via full pipeline (DB + socket + FCM)
            if (tradeResult._queueNotification) {
                setImmediate(async () => {
                    try {
                        await _getNotificationService(req).sendNotification(tradeResult._queueNotification);
                    } catch (err) {
                        logger.error({ err: err }, '[initiateTrade] queue notification non-fatal');
                    }
                });
            }

            return res.status(202).json({
                success: true,
                queued: true,
                message: `Ad is at capacity. You have been placed in position #${tradeResult.queuePosition}.`,
                data: {
                    queueId: tradeResult.queueEntry.id,
                    adId: ad.id,
                    queuePosition: tradeResult.queuePosition,
                    maxConcurrent: ad.maxConcurrentTrades
                }
            });
        }

        // ── Handle normal trade result ───────────────────────────────────────
        const newTrade = tradeResult.trade;

        if (emitBalanceUpdate) {
            await emitBalanceUpdate(vendorId);
            await emitBalanceUpdate(userId);
        }

        const targetUserId = isSellAd ? vendorId : userId;
        io.to(`user_${targetUserId}`).emit('new_trade_request', {
            tradeId:   newTrade.id,
            amount:    amountFiat,
            buyerName: newTrade.user.username || 'System',
            timestamp: new Date()
        });

        // Phase N: persist the notification + deliver via socket + FCM.
        // Previously this was socket-only + raw FCM — vendor's bell was
        // empty on app reopen because no DB row was created.
        setImmediate(async () => {
            try {
                await _getNotificationService(req).sendNotification({
                    userId:   targetUserId,
                    title:    '🔔 New Trade Request',
                    body:     `${newTrade.user.username || 'A buyer'} wants to trade $${amountFiat}. Tap to accept or decline.`,
                    category: 'VENDOR_PRIORITY',
                    actionPayload: {
                        route:   `/trade/${newTrade.id}`,
                        action:  'OPEN_TRADE',
                        tradeId: String(newTrade.id)
                    }
                });
            } catch (err) {
                logger.error({ err: err }, '[initiateTrade] notification non-fatal');
            }
        });

        // --- Phase ADMIN-CONTROL-2: Add expected vendor earnings to response (PROMPT 5) ---
        const feeProfile = await resolveFeeProfile(prisma, {
            vendorId: newTrade.vendorId,
            buyerId: userId,
            amountCrypto: newTrade.amountCrypto
        });
        
        const earningsSettings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        const tierThreshold = Number(earningsSettings?.tierThreshold ?? 1000);
        // Must agree with settlement: a matched profile's values apply exactly,
        // including a legitimate 0; otherwise the GlobalSettings tier defaults.
        // Same resolver as settlement: a matched profile applies exactly
        // (including 0), and the fallback path honours the payment-method
        // override, so the advertised estimate cannot drift from what the
        // completed trade actually pays.
        const { resolveP2pFeePolicy } = require('../services/p2p/feePolicy');
        const feePolicy = resolveP2pFeePolicy({
            settings: earningsSettings,
            feeProfile,
            paymentMethod: newTrade.paymentMethod,
            amountCrypto: newTrade.amountCrypto,
            defaults: { p2pFeePct: 0.02, tierThreshold: 1000, adminOver1k: 0.50, adminUnder1k: 0.60 },
        });
        const platformFeePct = feePolicy.feePct;
        const vendorSplit = feePolicy.vendorPct;
        const expectedVendorEarningsUsdc = parseFloat((Number(newTrade.amountCrypto) * platformFeePct * vendorSplit).toFixed(6));

        res.status(201).json({
            success: true,
            queued: false,
            trade: _tradeForResponse(newTrade),
            earnings: {
                expectedVendorEarningsUsdc,
                vendorSplitPct: vendorSplit,
                platformFeePct,
                appliedProfileName: feeProfile.profileName
            }
        });

    } catch (error) {
        // The throw rolled the whole transaction back: nothing was created.
        if (isStepUpRejection(error)) return respondStepUpRejected(res, error);
        logger.error('Initiate Trade Error:', error);
        res.status(400).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 1b. ACCEPT TRADE — Vendor approves the trade request
//
//    - Verifies caller is the vendor on the trade
//    - Verifies trade is in PENDING status
//    - Locks escrow (SELL ad: vendor's pool → escrowLockedBalance;
//      BUY ad: buyer's availableBalance → escrowLockedBalance)
//    - Updates status to PENDING_PAYMENT, sets expiresAt + tradeStartTime
//    - Emits socket events to trade room + buyer notification
// =============================================================================
exports.acceptTrade = async (req, res) => {
    const prisma            = req.app.get('prisma');
    const io                = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const { tradeId } = req.body;
        const vendorUserId = req.user.id;

        if (!tradeId) {
            return res.status(400).json({ success: false, message: 'tradeId is required.' });
        }

        const tradeIdInt = parseInt(tradeId, 10);
        if (isNaN(tradeIdInt)) {
            return res.status(400).json({ success: false, message: 'Invalid trade id.' });
        }

        const updatedTrade = await prisma.$transaction(async (tx) => {
            // §WP-H G — spend the grant (when enforced) before the escrow lock.
            await requireConsumedStepUp(tx, req);
            const trade = await tx.trade.findUnique({
                where: { id: tradeIdInt },
                include: {
                    user: { select: { id: true, username: true, fcmToken: true } },
                    vendor: { select: { id: true, username: true, fcmToken: true } }
                }
            });

            if (!trade) throw new Error('Trade not found.');
            if (trade.vendorId !== vendorUserId) {
                throw new Error('Only the vendor can accept this trade.');
            }
            if (trade.status !== 'PENDING') {
                throw new Error(`Cannot accept trade: current status is ${trade.status}.`);
            }

            const cryptoAmount = trade.amountCrypto;
            const isSellAd = trade.type === 'SELL';

            // Lock escrow based on trade type
            if (isSellAd) {
                // SELL ad: vendor's trading pool funds the escrow
                const vendor = await tx.user.findUnique({ where: { id: trade.vendorId } });
                if (!vendor || vendor.vendorUnallocatedBalance < cryptoAmount) {
                    throw new Error('Insufficient trading pool liquidity. Please fund your trading pool.');
                }
                const lockResult = await tx.user.updateMany({
                    where: {
                        id: trade.vendorId,
                        vendorUnallocatedBalance: { gte: cryptoAmount }
                    },
                    data: {
                        vendorUnallocatedBalance: { decrement: cryptoAmount },
                        escrowLockedBalance:      { increment: cryptoAmount }
                    }
                });
                if (lockResult.count === 0) {
                    throw new Error('Insufficient trading pool liquidity for this trade.');
                }
            } else {
                // BUY ad: buyer (trade.userId) escrows their crypto
                const buyAdEscrow = cryptoAmount;
                const user = await tx.user.findUnique({ where: { id: trade.userId } });
                if (!user || user.availableBalance < buyAdEscrow) {
                    throw new Error('Buyer has insufficient balance for this trade.');
                }
                const escrowLock = await tx.user.updateMany({
                    where: {
                        id: trade.userId,
                        availableBalance: { gte: buyAdEscrow }
                    },
                    data: {
                        availableBalance:    { decrement: buyAdEscrow },
                        escrowLockedBalance: { increment: buyAdEscrow }
                    }
                });
                if (escrowLock.count === 0) {
                    throw new Error('Buyer has insufficient balance for this trade.');
                }
            }

            // §P.4 AUTHORITATIVE LEDGER — trade escrow lock, same transaction,
            // idempotent on the trade's acceptance identity (a trade can only
            // leave PENDING once; a concurrent double-accept collides on the
            // idempotency key and the whole losing transaction rolls back):
            //   SELL ad: D user:{vendor}:unallocated / C escrow:trade-{id}:locked
            //   BUY ad:  D user:{user}:liability    / C escrow:trade-{id}:locked
            await ledger.post(tx, {
                idempotencyKey: `ledger:p2p:escrow-lock:${tradeIdInt}`,
                entryType: 'ESCROW_LOCK',
                description: isSellAd
                    ? 'Trade accepted — vendor trading pool locked into trade escrow'
                    : 'Trade accepted — seller available balance locked into trade escrow',
                userId: isSellAd ? trade.vendorId : trade.userId,
                relatedEntity: 'trade',
                relatedEntityId: tradeIdInt,
                metadata: { adType: trade.type, amountCrypto: _exact(cryptoAmount) },
                lines: [
                    {
                        account: isSellAd
                            ? `user:${trade.vendorId}:unallocated`
                            : `user:${trade.userId}:liability`,
                        debit: _exact(cryptoAmount),
                    },
                    { account: `escrow:trade-${tradeIdInt}:locked`, credit: _exact(cryptoAmount) },
                ],
            });

            // Set timer and transition to PENDING_PAYMENT
            const windowMinutes = trade.selectedTimeframe || 15;
            const now = new Date();
            const expiresAt = new Date(now.getTime() + windowMinutes * 60_000);

            const updated = await tx.trade.update({
                where: { id: tradeIdInt },
                data: {
                    status: 'PENDING_PAYMENT',
                    expiresAt,
                    tradeStartTime: now
                },
                include: {
                    user: { select: { id: true, username: true, fcmToken: true } },
                    vendor: { select: { id: true, username: true, fcmToken: true } }
                }
            });

            return updated;
        });

        // Post-commit side effects
        if (emitBalanceUpdate) {
            await emitBalanceUpdate(updatedTrade.vendorId);
            await emitBalanceUpdate(updatedTrade.userId);
        }

        // Emit trade update to the trade room
        const room = `trade_${tradeIdInt}`;
        io.to(room).emit('trade_update', {
            status: 'PENDING_PAYMENT',
            tradeId: tradeIdInt,
            expiresAt: updatedTrade.expiresAt,
            tradeStartTime: updatedTrade.tradeStartTime
        });

        // Notify the buyer that the vendor accepted
        setImmediate(async () => {
            try {
                await _getNotificationService(req).sendNotification({
                    userId:   updatedTrade.userId,
                    title:    'Trade Accepted',
                    body:     `Your trade #${tradeIdInt} has been accepted. Please complete payment within ${updatedTrade.selectedTimeframe} minutes.`,
                    category: 'GENERAL',
                    actionPayload: {
                        route:   `/trade/${tradeIdInt}`,
                        action:  'OPEN_TRADE',
                        tradeId: String(tradeIdInt)
                    }
                });
            } catch (err) {
                logger.error({ err: err }, '[acceptTrade] notification non-fatal');
            }
        });

        res.status(200).json({ success: true, trade: _tradeForResponse(updatedTrade) });

    } catch (error) {
        if (isStepUpRejection(error)) return respondStepUpRejected(res, error);
        logger.error({ err: error }, 'acceptTrade error');
        const status = error.message.includes('not found') ? 404
            : error.message.includes('Only') || error.message.includes('Cannot') ? 403
            : 400;
        res.status(status).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 1c. DECLINE TRADE — Vendor declines the trade request
//
//    - Verifies caller is the vendor on the trade
//    - Verifies trade is in PENDING status
//    - Updates status to CANCELLED
//    - Notifies buyer with the decline reason
// =============================================================================
exports.declineTrade = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io     = req.app.get('socketio');

    try {
        const { tradeId, reason } = req.body;
        const vendorUserId = req.user.id;

        if (!tradeId) {
            return res.status(400).json({ success: false, message: 'tradeId is required.' });
        }

        const tradeIdInt = parseInt(tradeId, 10);
        if (isNaN(tradeIdInt)) {
            return res.status(400).json({ success: false, message: 'Invalid trade id.' });
        }

        const trade = await prisma.trade.findUnique({
            where: { id: tradeIdInt },
            include: {
                user: { select: { id: true, username: true, fcmToken: true } },
                vendor: { select: { id: true, username: true, fcmToken: true } }
            }
        });

        if (!trade) {
            return res.status(404).json({ success: false, message: 'Trade not found.' });
        }
        if (trade.vendorId !== vendorUserId) {
            return res.status(403).json({ success: false, message: 'Only the vendor can decline this trade.' });
        }
        if (trade.status !== 'PENDING') {
            return res.status(400).json({ success: false, message: `Cannot decline trade: current status is ${trade.status}.` });
        }

        await prisma.trade.update({
            where: { id: tradeIdInt },
            data:  { status: 'CANCELLED' }
        });

        // Emit trade update to the trade room
        const room = `trade_${tradeIdInt}`;
        io.to(room).emit('trade_update', {
            status: 'CANCELLED',
            tradeId: tradeIdInt,
            reason: reason || 'Vendor declined the trade.'
        });

        // Notify the buyer
        const declineReason = reason || 'The vendor declined your trade request.';
        setImmediate(async () => {
            try {
                await _getNotificationService(req).sendNotification({
                    userId:   trade.userId,
                    title:    'Trade Declined',
                    body:     `Trade #${tradeIdInt} was declined: ${declineReason}`,
                    category: 'GENERAL',
                    actionPayload: {
                        route:   `/trade/${tradeIdInt}`,
                        action:  'OPEN_TRADE',
                        tradeId: String(tradeIdInt)
                    }
                });
            } catch (err) {
                logger.error({ err: err }, '[declineTrade] notification non-fatal');
            }
        });

        res.status(200).json({ success: true, message: 'Trade declined successfully.' });

    } catch (error) {
        logger.error({ err: error }, 'declineTrade error');
        res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 2. GET TRADE DETAILS
// =============================================================================
const _isAdmin = (user) => user?.role === 'ADMIN' || user?.role === 'SUPER_ADMIN';
const _isTradeParty = (trade, user) => user?.id != null && (trade.userId === user.id || trade.vendorId === user.id);
const _mayReadTrade = (trade, user) => _isTradeParty(trade, user) || _isAdmin(user);

exports.getTradeDetails = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { id } = req.params;
        const tradeId = parseInt(id, 10);
        if (isNaN(tradeId)) return res.status(400).json({ success: false, message: 'Invalid trade id.' });

        const trade = await prisma.trade.findUnique({
            where: { id: tradeId },
            include: {
                vendor: { select: { id: true, username: true, paymentDetails: true } },
                user:   { select: { id: true, username: true } }
            }
        });

        if (!trade) return res.status(404).json({ success: false, message: 'Trade not found.' });
        // Only the buyer, the vendor or an admin may see a trade: it carries
        // the vendor's payout details, the chat and the payment proof. Anyone
        // else is answered as if it did not exist.
        if (!_mayReadTrade(trade, req.user)) {
            return res.status(404).json({ success: false, message: 'Trade not found.' });
        }

        // Pull conversation messages via the V2 Conversation row.
        const conversation = await prisma.conversation.findUnique({
            where:   { tradeId: String(tradeId) },
            include: { messages: { orderBy: { createdAt: 'asc' } } }
        });

        const me = req.user.id;
        const isParty = trade.userId === me || trade.vendorId === me;
        const own = await withOwnStars(prisma, 'trade', me, conversation ? conversation.messages : []);

        const finalPaymentDetails = (trade.vendorPaymentDetails && Object.keys(trade.vendorPaymentDetails).length > 0)
            ? trade.vendorPaymentDetails
            : trade.vendor.paymentDetails;

        res.status(200).json({
            id: trade.id,
            status: trade.status,
            userId: trade.userId,
            vendorId: trade.vendorId,
            user: trade.user,
            vendor: { username: trade.vendor.username, id: trade.vendor.id },
            type: trade.type,
            amountCrypto: trade.amountCrypto,
            amountFiat: trade.amountFiat,
            paymentMethod: trade.paymentMethod,
            vendorPaymentDetails: finalPaymentDetails,
            amount: trade.amountFiat,
            paidAt: trade.completedAt,
            proofUrl: trade.proofUrl,
            // BUGFIX (2026-05-31): expose canonical timer anchors so the
            // FE can recompute remaining time on cold-start without
            // synthesising it from createdAt + selectedTimeframe (which
            // wipes any extensions).
            createdAt: trade.createdAt,
            expiresAt: trade.expiresAt,
            selectedTimeframe: trade.selectedTimeframe,
            messages: isParty ? await withReadMarks(prisma, me, trade.userId === me ? trade.vendorId : trade.userId, own) : own
        });
    } catch (error) {
        logger.error({ err: error }, 'getTradeDetails error');
        res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 3. MARK AS PAID — V2 Conversation/Message schema
//
//    Writes two messages inside a single $transaction:
//      - IMAGE_PROOF      : content = proof URL
//      - SYSTEM_URGENCY   : content = professional notice for both parties
//    Trade transitions to PAID. Notifies vendor (in-app + offline push).
// =============================================================================
function checkPayingBuyer(trade, userId) {
    if (!trade || trade.userId !== userId) {
        throw Object.assign(new Error('Trade not found.'), { tradeStatus: 404 });
    }
    if (!['PENDING_PAYMENT', 'PENDING'].includes(trade.status)) {
        throw Object.assign(new Error('This trade no longer accepts payment proof.'), { tradeStatus: 409 });
    }
}

exports.markAsPaid = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    const raw = req.body?.tradeId;
    if (typeof raw !== 'string' || !/^[1-9][0-9]{0,9}$/.test(raw) || Number(raw) > 2147483647) {
        return res.status(400).json({ success: false, message: 'Invalid trade id.' });
    }
    if (!req.file?.buffer?.length) return res.status(400).json({ success: false, message: 'No image file received.' });

    const tradeIdInt = Number(raw);
    const storage = require('../services/cloudinaryService');
    let stored;
    let committed = false;
    try {
        checkPayingBuyer(await prisma.trade.findUnique({
            where: { id: tradeIdInt }, select: { userId: true, status: true },
        }), req.user.id);
        stored = await storage.uploadTradeProof(req.file.buffer);
        const proofUrl = stored.url;
        const result = await prisma.$transaction(async (tx) => {
            const trade = await tx.trade.findUnique({ where: { id: tradeIdInt } });
            checkPayingBuyer(trade, req.user.id);

            // Phase H8 BUGFIX (2026-05-27): atomic conditional status flip.
            // Two concurrent markAsPaid calls (network retry, double-tap)
            // could both read PENDING_PAYMENT and both call `tx.trade.update`.
            // Postgres last-writer-wins, both transactions commit, and the
            // chat ends up with TWO IMAGE_PROOF messages for ONE buyer
            // upload — only the second proofUrl persists on the trade row.
            // The conditional updateMany rejects the duplicate cleanly so
            // we never write the second pair of messages.
            const claimed = await tx.trade.updateMany({
                where: { id: tradeIdInt, userId: req.user.id, status: { in: ['PENDING_PAYMENT', 'PENDING'] } },
                data:  { status: 'PAID', proofUrl, paidAt: new Date() }
            });
            if (claimed.count === 0) {
                throw Object.assign(new Error('The trade changed. Refresh before trying again.'), { tradeStatus: 409 });
            }
            // Re-read the canonical row for the response (updateMany only
            // returns a count).
            const updatedTrade = await tx.trade.findUnique({ where: { id: tradeIdInt } });

            // 2. Lazy-create the trade conversation
            const conversation = await _getOrCreateTradeConversation(tx, trade);

            // 3. Write IMAGE_PROOF + SYSTEM_URGENCY messages (V2 schema)
            const proofMessage = await tx.message.create({
                data: {
                    conversationId: conversation.id,
                    senderId:       trade.userId,
                    tradeId:        trade.id,
                    messageType:    'IMAGE_PROOF',
                    content:        proofUrl
                }
            });

            const systemMessage = await tx.message.create({
                data: {
                    conversationId: conversation.id,
                    senderId:       null,
                    tradeId:        trade.id,
                    messageType:    'SYSTEM_URGENCY',
                    content:        PROOF_NOTICE
                }
            });

            // 4. Phase N: vendor notification moved post-commit for full pipeline delivery.

            return { updatedTrade, proofMessage, systemMessage };
        });

        committed = true;
        // Side-effects (post-commit)
        const room = `trade_${tradeIdInt}`;
        io.to(room).emit('new_message', {
            id:          result.proofMessage.id,
            sender:      'user',
            content:     proofUrl,
            messageType: 'IMAGE_PROOF',
            createdAt:   result.proofMessage.createdAt
        });
        io.to(room).emit('new_message', {
            id:          result.systemMessage.id,
            sender:      'system',
            content:     PROOF_NOTICE,
            messageType: 'SYSTEM_URGENCY',
            createdAt:   result.systemMessage.createdAt
        });
        io.to(room).emit('trade_update', { status: 'PAID', proofUrl });

        // C-3: emit p2p_action_required to vendor (needs to release)
        io.to(`user_${result.updatedTrade.vendorId}`).emit('p2p_action_required', {
            tradeId: tradeIdInt,
            status:  'PAID',
            count:   1,
        });

        // Phase N: deliver vendor notification via full pipeline (DB + socket + FCM).
        // Replaces the raw io.emit('new_notification') + pushIfOffline which only
        // delivered real-time but never persisted to the notification table.
        setImmediate(async () => {
            try {
                await _getNotificationService(req).sendNotification({
                    userId:   result.updatedTrade.vendorId,
                    title:    'Payment Proof Uploaded',
                    body:     `Buyer uploaded proof of payment for Trade #${tradeIdInt}. Please review and release.`,
                    category: 'VENDOR_PRIORITY',
                    actionPayload: {
                        route:   `/trade/${tradeIdInt}`,
                        action:  'OPEN_TRADE',
                        tradeId: String(tradeIdInt)
                    }
                });
            } catch (err) {
                logger.error({ err: err }, '[markAsPaid] notification non-fatal');
            }
        });

        return res.status(200).json({ success: true, trade: result.updatedTrade });
    } catch (error) {
        if (require('../services/uploadCleaner').answerRefused(res, error)) return undefined;
        if (stored && !committed) {
            try {
                // If the commit response was lost, the saved trade still owns the image.
                const current = await prisma.trade.findUnique({ where: { id: tradeIdInt }, select: { proofUrl: true } });
                if (current?.proofUrl !== stored.url) {
                    await storage.removeFromStore({ publicId: stored.publicId, resourceType: 'image' });
                }
            } catch (cleanupError) {
                logger.error({ err: cleanupError, tradeId: tradeIdInt }, 'Trade proof cleanup could not be verified');
            }
        }
        if (error.tradeStatus) return res.status(error.tradeStatus).json({ success: false, message: error.message });
        logger.error({ err: error }, 'markAsPaid error');
        return res.status(503).json({ success: false, message: 'Check the trade status before trying again.' });
    }
};

// =============================================================================
// 4. GET TRADE HISTORY
//
// Phase I: cursor pagination. Default limit 20. Optional ?status=... filter
// (single status name or comma-separated list — useful for the home
// "Active Trades" widget which only wants {PENDING, PENDING_PAYMENT, PAID,
// DISPUTED}). Composite indexes (userId, createdAt DESC) and (vendorId,
// createdAt DESC) cover the OR predicate efficiently.
// =============================================================================
exports.getTradeHistory = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;

    try {
        const { take, cursor, mode, page, skip } = parsePagination(req.query);

        const where = { OR: [{ userId }, { vendorId: userId }] };
        if (req.query.status) {
            const statuses = String(req.query.status)
                .split(',')
                .map(s => s.trim())
                .filter(Boolean);
            if (statuses.length === 1) where.status = statuses[0];
            else if (statuses.length > 1) where.status = { in: statuses };
        }

        // Offset mode (?page=, no cursor) skips the pages before this one.
        // It was not skipped, so ?page=2 answered page 1 again.
        const findArgs = {
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            ...(mode === 'offset' && skip > 0 ? { skip } : {}),
        };
        if (cursor) {
            // Phase H10 BUGFIX (2026-05-27): the previous code called
            // parseInt(cursor, 10) here even though parsePagination
            // already returns the cursor as a Number when it parsed
            // cleanly. If the FE sends a non-numeric cursor (junk
            // payload, paste error), parsePagination passes the raw
            // string through and parseInt(...) returns NaN, which
            // Prisma rejects with a P2009 type-coercion error. Trade
            // ids are always integers, so we coerce + validate here
            // and return a clean 400 instead of an opaque 500.
            const cursorId = typeof cursor === 'number'
                ? cursor
                : parseInt(String(cursor), 10);
            if (!Number.isFinite(cursorId)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid cursor — must be a numeric trade id.'
                });
            }
            findArgs.cursor = { id: cursorId };
            findArgs.skip = 1;
        }

        const { rows: history, more } = splitProbe(await prisma.trade.findMany(findArgs), take);

        const envelope = buildPageEnvelope(history, take, mode, page, undefined, { more });
        // Backwards-compat: legacy callers (no pagination params at all)
        // get the bare `history` array shape. Opted-in callers get the
        // cursor envelope.
        const optedIn = ('cursor' in req.query) || ('limit' in req.query)
            || ('page' in req.query) || ('status' in req.query);
        if (optedIn) {
            res.status(200).json({ success: true, history, ...envelope });
        } else {
            res.status(200).json({ success: true, history });
        }
    } catch (error) {
        logger.error({ err: error }, 'getTradeHistory error');
        res.status(500).json({ success: false, message: 'Could not fetch history.' });
    }
};

// =============================================================================
// 5. RAISE DISPUTE
// =============================================================================
exports.disputeTrade = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io     = req.app.get('socketio');

    try {
        const { tradeId, reason } = req.body;
        const userId = req.user.id;
        const id     = parseInt(tradeId, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, message: 'Invalid trade id.' });

        // Only the buyer or the vendor may dispute (freeze) a trade.
        const parties = await prisma.trade.findUnique({ where: { id }, select: { userId: true, vendorId: true } });
        if (!parties || !_isTradeParty(parties, req.user)) {
            return res.status(404).json({ success: false, message: 'Trade not found.' });
        }

        const trade = await prisma.trade.update({
            where: { id },
            data:  { status: 'DISPUTED' },
            include: {
                vendor: { select: PUSH_FIELDS },
                user:   { select: PUSH_FIELDS }
            }
        });

        io.to(`trade_${id}`).emit('trade_update', {
            status:        'DISPUTED',
            message:       'Trade has been paused by Support. An admin will join shortly.',
            disputeReason: reason
        });

        // C-3: emit p2p_action_required to the other party
        const otherPartyId = trade.userId === userId ? trade.vendorId : trade.userId;
        io.to(`user_${otherPartyId}`).emit('p2p_action_required', {
            tradeId: id,
            status:  'DISPUTED',
            count:   1,
        });

        io.to('admin_ops_room').emit('admin_alert', { type: 'DISPUTE', tradeId: id, reason });

        // B-11: structured alert to the admin spy room + email (fire-and-forget).
        // This is the shape the admin portal's AlertBanner / Notification Center
        // consume (severity/title); the raw io.emit above is kept for any legacy
        // listener. Never blocks the dispute flow.
        const alertService = req.app.get('adminAlertService');
        if (alertService) {
            setImmediate(() => alertService.emit('DISPUTE_FILED', {
                tradeId: id,
                userId,
                message: `Trade #${id} disputed${reason ? `: ${reason}` : ''}`,
            }));
        }

        await pushTo(userId === trade.vendorId ? trade.user : trade.vendor, {
            title: 'Trade Disputed',
            body: `The other party has reported an issue: "${reason}". Support has been notified.`,
            data: { tradeId: id.toString() },
            category: 'MONEY',
        });

        await audit(prisma, {
            actorId: userId, actorName: req.user.username,
            action: 'TRADE_DISPUTED', targetType: 'TRADE', targetId: String(id),
            metadata: { reason }, ipAddress: req.ip,
        });

        res.status(200).json({ success: true, message: 'Dispute raised successfully.' });
    } catch (error) {
        logger.error({ err: error }, 'disputeTrade error');
        res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// 6. SUBMIT TRADE REVIEW
//
// Phase I4 (2026-05-25): Vendor XP/achievement scan deferred off the request
// path via setImmediate after the HTTP response flushes. Mirrors the Phase I3
// pattern in services/p2p.service.js completeTrade. The review row + the
// reviewee's positiveReviews/negativeReviews counter still update atomically
// inside the transaction (this is what the FE waits to render). The XP +
// achievement scan now runs in its own transaction post-flush via
// gamificationService.processReviewGamification, which emits the same
// gamification_update socket event the FE used to receive after the response.
//
// `gamification` field is kept in the immediate response body (always null
// now) for forward-compat with any caller that still destructures it.
// =============================================================================
exports.submitReview = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const { tradeId, isPositive, comment } = req.body;
        const reviewerId = req.user.id;

        const number = parseInt(tradeId, 10);
        const trade = Number.isInteger(number) ? await prisma.trade.findUnique({ where: { id: number } }) : null;
        if (!trade) return res.status(404).json({ success: false, message: 'Trade not found.' });
        if (trade.status !== 'COMPLETED')
            return res.status(400).json({ success: false, message: 'Can only review completed trades.' });

        let revieweeId;
        if (reviewerId === trade.userId)        revieweeId = trade.vendorId;
        else if (reviewerId === trade.vendorId) revieweeId = trade.userId;
        else return res.status(403).json({ success: false, message: 'You are not a part of this trade.' });

        // Atomic part: review row + reviewee review-count counter only.
        // Vendor XP / achievement scan is deferred (see setImmediate below).
        const review = await prisma.$transaction(async (tx) => {
            const created = await tx.review.create({
                data: { isPositive, comment, tradeId: trade.id, reviewerId, revieweeId }
            });

            await tx.user.update({
                where: { id: revieweeId },
                data: isPositive
                    ? { positiveReviews: { increment: 1 } }
                    : { negativeReviews: { increment: 1 } }
            });

            return created;
        });

        // Whether the reviewee qualifies for vendor gamification — only
        // when the buyer is reviewing the vendor (XP rewards are vendor-only
        // by design; buyers do not have an XP/level surface).
        const shouldRunVendorGamification = revieweeId === trade.vendorId;

        // Respond immediately. The FE only waits on review create + counter
        // bump (status 201). XP / achievement-unlock arrive via the
        // `gamification_update` socket event a few ms after this response
        // flushes — same surface the FE already used to receive these
        // updates from when this code was inline.
        res.status(201).json({
            success:      true,
            review,
            gamification: null
        });

        // Deferred: XP + achievement scan + socket emit. Runs after the
        // response flushes via setImmediate so a slow gamification path
        // can never delay the FE's "Thanks for reviewing!" snackbar.
        // Errors are caught and logged inside processReviewGamification —
        // the review row is already committed, gamification failures are
        // non-fatal and forward-only on the next review or trade.
        if (shouldRunVendorGamification) {
            setImmediate(async () => {
                try {
                    const gamResult = await gamification.processReviewGamification(prisma, {
                        revieweeId,
                        isPositive,
                        tradeId: trade.id
                    });

                    if (gamResult) {
                        const io = req.app.get('socketio');
                        if (io) {
                            io.to(`user_${revieweeId}`).emit('gamification_update', {
                                type:            'REVIEW_RECEIVED',
                                isPositive,
                                xp:              gamResult.xpResult,
                                newAchievements: gamResult.newAchievements || []
                            });
                        }
                    }
                    // processReviewGamification already logs internally,
                    // so we don't double-log on the gamResult === null case.
                } catch (deferredErr) {
                    logger.error(
                        `[submitReview.deferred] tradeId=${trade.id} revieweeId=${revieweeId} ` +
                        `unexpected error: ${deferredErr.message}`
                    );
                }
            });
        }
    } catch (error) {
        if (error.code === 'P2002')
            return res.status(400).json({ success: false, message: 'You have already reviewed this trade.' });
        logger.error({ err: error }, 'submitReview error');
        res.status(500).json({ success: false, error: error.message });
    }
};

// =============================================================================
// B-1: GET /api/trades/active — active trades count for nav badge
// =============================================================================
exports.getActiveTrades = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;

    try {
        const ACTION_STATUSES = ['PENDING_PAYMENT', 'PAID', 'DISPUTED'];

        const trades = await prisma.trade.findMany({
            where: {
                OR: [{ userId }, { vendorId: userId }],
                status: { in: ACTION_STATUSES },
            },
            select: {
                id: true, status: true, type: true,
                amountCrypto: true, amountFiat: true,
                rate: true, expiresAt: true, createdAt: true,
                userId: true, vendorId: true,
            },
            orderBy: { createdAt: 'desc' },
        });

        return res.json({ success: true, trades, count: trades.length });
    } catch (error) {
        logger.error({ err: error }, 'getActiveTrades error');
        return res.status(500).json({ success: false, message: error.message });
    }
};
