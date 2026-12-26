// controllers/adminController.js
const logger = require('../src/config/logger');
const { getReadPrisma } = require('../src/config/readReplica');
const { parsePagination, buildPageEnvelope, probeTake, splitProbe } = require('../utils/pagination');
const { audit, auditAct, reasonOf } = require('../utils/audit');
const { REAL_BUSINESS, OF_REAL_BUSINESS } = require('../services/testingBusiness');
const { Prisma } = require('@prisma/client');
const ledger = require('../services/ledgerService');
const restrictedObligations = require('../services/restrictedObligationService');
const withdrawalBridge = require('../services/withdrawalBridgeService'); // r18 durable orphan-adoption claim
const rbac = require('./adminRbacController'); // r272 finding 3 — the declared approval-tier authority
const _exact = (n) => (n instanceof Prisma.Decimal ? n.toFixed(8) : Number(n).toFixed(8));
const financeService = require('../services/finance.service');
const nativeGhsWithdrawalService = require('../src/services/nativeGhsWithdrawalService');
const { resolvePayoutOwner } = require('../services/payoutProviderOwnership');
const { recordReconciliationException } = require('../services/reconciliationExceptionService');
const { withdrawalNoticeFigure } = require('../utils/withdrawalNoticeAmount');
const { dropEndedPhone } = require('../services/pushTokens');
const { aboutEscrows } = require('../services/disputeView');

/**
 * Helper: retrieve the singleton NotificationService from app context.
 * Falls back to a lazy-init from prisma + io if needed (belt-and-braces).
 */
function _getNotificationService(req) {
    const svc = req.app.get('notificationService');
    if (svc) return svc;
    const NotificationService = require('../services/notificationService');
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    return new NotificationService(prisma, io);
}

/**
 * Helper: format seconds into human-readable uptime string
 */
function _formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

/**
 * 1. GET ALL DISPUTED TRADES
 *
 * Phase I5 (2026-05-25): pagination added. Was unbounded — a high-dispute
 * day could push hundreds of rows on every dashboard refresh. Default
 * page size is 100 (preserves the natural admin-war-room read size);
 * cap is the shared `MAX_LIMIT = 100` from `utils/pagination`. Cursor
 * mode (`?cursor=ID&limit=N`) and offset mode (`?page=N&limit=M`) both
 * accepted. Bare `disputes` top-level key preserved for the existing
 * `lib/screens/admin_war_room_screen.dart` consumer; new `pagination`
 * envelope alongside it.
 */
exports.getAllDisputes = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const queryHasNoPaginationParams =
            req.query.cursor == null &&
            req.query.limit == null &&
            req.query.page == null;
        // When no pagination param is passed we keep the previous
        // unbounded-feeling default by raising the take to 100. Opted-in
        // callers get the standard 20-row default unless they specify.
        if (queryHasNoPaginationParams) req.query.limit = '100';

        const { take, cursor, mode, page, skip } = parsePagination(req.query);

        const where = { status: 'DISPUTED' };
        const findArgs = {
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            include: {
                user: { select: { id: true, username: true, email: true } },
                vendor: { select: { id: true, username: true, email: true } },
                // Who starred a message is private to them.
                messages: { orderBy: { createdAt: 'asc' }, omit: { isStarred: true } }
            }
        };
        if (cursor) {
            findArgs.cursor = { id: parseInt(cursor, 10) };
            findArgs.skip = 1;
        } else if (skip > 0) {
            findArgs.skip = skip;
        }

        // Only count on page-1 of offset mode — admin dashboards show
        // pagination chips, but we don't need to recompute the total on
        // every page navigation. Cursor mode never needs a total.
        const wantsTotal = mode === 'offset' && page === 1;
        const [fetched, total] = await Promise.all([
            prisma.trade.findMany(findArgs),
            wantsTotal ? prisma.trade.count({ where }) : Promise.resolve(undefined)
        ]);
        const { rows: pageTrades, more } = splitProbe(fetched, take);

        // The exact amount a ruling moves: the trade's frozen dispute amount,
        // the TransactionHistory OVERPAYMENT_FREEZE_<tradeId> row that
        // disputeResolutionService.resolveDispute settles (rounded down to
        // 8 places, as it does). The admin portal's ruling confirmation must
        // state it. null when the trade has no freeze (a ruling then refuses).
        const freezes = pageTrades.length
            ? await prisma.transactionHistory.findMany({
                where: { txHash: { in: pageTrades.map((t) => `OVERPAYMENT_FREEZE_${t.id}`) } },
                select: { txHash: true, amountUsdc: true },
            })
            : [];
        const frozenByTrade = new Map(freezes.map((f) => [f.txHash, f.amountUsdc]));
        const disputes = pageTrades.map((t) => {
            const amount = frozenByTrade.get(`OVERPAYMENT_FREEZE_${t.id}`);
            return {
                ...t,
                frozenAmountUsdc: amount == null
                    ? null
                    : new Prisma.Decimal(String(amount)).toDecimalPlaces(8, Prisma.Decimal.ROUND_DOWN).toFixed(8),
            };
        });

        const envelope = buildPageEnvelope(disputes, take, mode, page, total, { more });
        res.status(200).json({ success: true, disputes, pagination: envelope });
    } catch (error) {
        logger.error("Fetch Disputes Error:", error);
        res.status(500).json({ success: false, message: "Could not fetch disputes." });
    }
};

/**
 * 2. GET ALL LIVE TRADES (THE WAR ROOM FEED)
 *
 * ADMIN BUG FIX: The previous filter used 'PENDING' which doesn't exist
 * in the TradeStatus enum. The actual enum values are:
 *   PENDING, PENDING_PAYMENT, PAID, COMPLETED, CANCELLED, DISPUTED
 *
 * We now fetch ALL non-terminal trades so nothing slips through.
 *
 * Phase I5 (2026-05-25): pagination added. The hardcoded `take: 100`
 * cap was a silent ceiling — a war-room admin during peak hours
 * couldn't see trade #101+. Cap is preserved as the default page size
 * (matches MAX_LIMIT) but admins can now navigate past it via
 * `?cursor=ID&limit=N` (cursor mode, append-stable) or
 * `?page=N&limit=M` (offset mode, classic page chips). Bare `trades`
 * top-level key preserved for the existing
 * `lib/screens/admin_war_room_screen.dart` consumer.
 */
exports.getLiveTrades = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const queryHasNoPaginationParams =
            req.query.cursor == null &&
            req.query.limit == null &&
            req.query.page == null;
        if (queryHasNoPaginationParams) req.query.limit = '100';

        const { take, cursor, mode, page, skip } = parsePagination(req.query);

        const where = { status: { notIn: ['COMPLETED', 'CANCELLED'] } };
        const findArgs = {
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            include: {
                user: { select: { id: true, username: true, email: true } },
                vendor: { select: { id: true, username: true, email: true } },
                // Who starred a message is private to them.
                messages: { orderBy: { createdAt: 'asc' }, omit: { isStarred: true } }
            }
        };
        if (cursor) {
            findArgs.cursor = { id: parseInt(cursor, 10) };
            findArgs.skip = 1;
        } else if (skip > 0) {
            findArgs.skip = skip;
        }

        const wantsTotal = mode === 'offset' && page === 1;
        const [fetched, total] = await Promise.all([
            prisma.trade.findMany(findArgs),
            wantsTotal ? prisma.trade.count({ where }) : Promise.resolve(undefined)
        ]);
        const { rows: trades, more } = splitProbe(fetched, take);

        logger.info(`📊 Admin War Room: Returning ${trades.length} live trades (page ${page}, mode ${mode})`);

        const envelope = buildPageEnvelope(trades, take, mode, page, total, { more });
        res.status(200).json({ success: true, trades, pagination: envelope });
    } catch (error) {
        logger.error("Fetch Live Trades Error:", error);
        res.status(500).json({ success: false, message: "Could not fetch live network trades." });
    }
};

/**
 * 3. FORCE RELEASE (Admin override)
 *
 * V2: delegates to services/p2p.service.completeTrade — single source of
 * truth. Admin authorization passes through `releasedByUserId` as the
 * counterparty receiving fiat, identified from the trade type.
 */
exports.forceRelease = async (req, res) => {
    const prisma            = req.app.get('prisma');
    const io                = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const { tradeId, adminNotes } = req.body;
        const id = parseInt(tradeId);

        const trade = await prisma.trade.findUnique({ where: { id } });
        if (!trade)                          return res.status(404).json({ success: false, message: "Trade not found." });
        if (trade.status !== 'DISPUTED')     return res.status(400).json({ success: false, message: "Trade is not disputed." });

        // The party authorized to release is the one receiving fiat.
        const releasedByUserId = trade.type === 'SELL' ? trade.vendorId : trade.userId;

        // Issue #48: The separate DISPUTED → PAID claim is removed.
        // completeTrade now accepts adminOverride and atomically claims
        // DISPUTED → COMPLETED in one transaction. If the settlement fails,
        // the trade remains DISPUTED (full rollback). Concurrent admins
        // get TRADE_ALREADY_FINALIZED from the atomic claim, mapped to 409.
        const p2pService = require('../services/p2p.service');
        const result     = await p2pService.completeTrade(prisma, { tradeId: id, releasedByUserId, adminOverride: true });

        // Lazy-create conversation, drop ADMIN_INTERVENTION message
        let conversation = await prisma.conversation.findUnique({ where: { tradeId: String(id) } });
        if (!conversation) {
            conversation = await prisma.conversation.create({
                data: {
                    type:    'TRADE',
                    tradeId: String(id),
                    participants: { connect: [{ id: trade.userId }, { id: trade.vendorId }] }
                }
            });
        }
        await prisma.message.create({
            data: {
                conversationId: conversation.id,
                senderId:       req.user.id,
                tradeId:        id,
                messageType:    'ADMIN_INTERVENTION',
                content:        `Admin force-released the trade. Notes: ${adminNotes ?? 'Resolved by admin.'}`
            }
        });

        if (emitBalanceUpdate) {
            await emitBalanceUpdate(trade.userId);
            await emitBalanceUpdate(trade.vendorId);
        }

        io.to(`trade_${id}`).emit('trade_update', {
            status:  'COMPLETED',
            message: `ADMIN RESOLUTION: Assets force-released. Notes: ${adminNotes ?? 'Resolved.'}`
        });
        io.to(`user_${trade.userId}`).emit('new_notification',   { title: 'Trade Resolved — Assets Released' });
        io.to(`user_${trade.vendorId}`).emit('new_notification', { title: 'Trade Resolved by Admin' });

        res.status(200).json({ success: true, message: 'Force Release Successful.', data: result });

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'FORCE_RELEASE_TRADE', targetType: 'TRADE', targetId: String(tradeId),
            metadata: { adminNotes: adminNotes || null, previousStatus: 'DISPUTED' },
            ipAddress: req.ip,
        });
    } catch (error) {
        logger.error("Force Release Error:", error);
        if (error.message === 'TRADE_ALREADY_FINALIZED') {
            return res.status(409).json({
                success: false,
                message: 'Trade is no longer disputed (concurrent admin action).'
            });
        }
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 4. FORCE CANCEL (Admin override)
 *
 * V2: refunds escrow using the V2 ledger fields. SELL ad → vendor's
 * `escrowLockedBalance` returns to `vendorUnallocatedBalance`. BUY ad →
 * buyer's escrowed USDC is restored to `availableBalance` (Phase D-2).
 * Writes an ADMIN_INTERVENTION message.
 */
exports.forceCancel = async (req, res) => {
    const prisma            = req.app.get('prisma');
    const io                = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const { tradeId, adminNotes } = req.body;
        const id = parseInt(tradeId);

        const trade = await prisma.trade.findUnique({ where: { id } });
        if (!trade)                       return res.status(404).json({ success: false, message: "Trade not found." });
        if (trade.status !== 'DISPUTED')  return res.status(400).json({ success: false, message: "Trade is not disputed." });

        const isSellAd = trade.type === 'SELL';

        await prisma.$transaction(async (tx) => {
            // Phase H9 BUGFIX (2026-05-27): atomic conditional status
            // flip. Two concurrent forceCancel calls (two admins or one
            // admin double-clicking the override button on the dispute
            // resolution page) would both pass the DISPUTED check above
            // (which runs OUTSIDE the transaction) and both refund the
            // escrow. Fix: claim the row FIRST inside the transaction.
            const claimed = await tx.trade.updateMany({
                where: { id, status: 'DISPUTED' },
                data:  { status: 'CANCELLED' }
            });
            if (claimed.count === 0) {
                throw new Error('TRADE_NO_LONGER_DISPUTED');
            }

            if (isSellAd) {
                // Vendor's escrow returns to their unallocated pool (V2 fields).
                await tx.user.update({
                    where: { id: trade.vendorId },
                    data: {
                        escrowLockedBalance:      { decrement: trade.amountCrypto },
                        vendorUnallocatedBalance: { increment: trade.amountCrypto }
                    }
                });
            } else {
                // BUY ad: refund the user's escrowed USDC (Phase F correction).
                await tx.user.update({
                    where: { id: trade.userId },
                    data: {
                        escrowLockedBalance: { decrement: trade.amountCrypto },
                        availableBalance:    { increment: trade.amountCrypto }
                    }
                });
            }

            // §P.4 AUTHORITATIVE LEDGER — admin force-cancel refund, same
            // transaction. The DISPUTED → CANCELLED atomic claim above is the
            // single-winner boundary, so the posting is exactly-once on this
            // identity. Mirrors the tradeWorker auto-cancel accounting:
            //   SELL ad → D escrow:trade-{id}:locked  C user:{vendor}:unallocated
            //   BUY  ad → D escrow:trade-{id}:locked  C user:{user}:liability
            await ledger.post(tx, {
                idempotencyKey: `ledger:p2p:force-cancel:${id}`,
                entryType: isSellAd ? 'VENDOR_ALLOCATE' : 'ESCROW_REFUND',
                description: isSellAd
                    ? 'Admin force-cancel — vendor escrow returned to unallocated trading pool'
                    : 'Admin force-cancel — buyer escrow refunded to available balance',
                userId: isSellAd ? trade.vendorId : trade.userId,
                relatedEntity: 'trade',
                relatedEntityId: id,
                metadata: { adminId: req.user.id, adminNotes: adminNotes ?? null },
                lines: isSellAd
                    ? [
                        { account: `escrow:trade-${id}:locked`, debit: _exact(trade.amountCrypto) },
                        { account: `user:${trade.vendorId}:unallocated`, credit: _exact(trade.amountCrypto) },
                      ]
                    : [
                        { account: `escrow:trade-${id}:locked`, debit: _exact(trade.amountCrypto) },
                        { account: `user:${trade.userId}:liability`, credit: _exact(trade.amountCrypto) },
                      ],
            });

            // Trade was already stamped CANCELLED at the top of this
            // transaction (atomic conditional flip).

            // Lazy-create conversation, drop ADMIN_INTERVENTION message
            let conversation = await tx.conversation.findUnique({ where: { tradeId: String(id) } });
            if (!conversation) {
                conversation = await tx.conversation.create({
                    data: {
                        type:    'TRADE',
                        tradeId: String(id),
                        participants: { connect: [{ id: trade.userId }, { id: trade.vendorId }] }
                    }
                });
            }
            await tx.message.create({
                data: {
                    conversationId: conversation.id,
                    senderId:       req.user.id,
                    tradeId:        id,
                    messageType:    'ADMIN_INTERVENTION',
                    content:        `Admin cancelled the trade. Assets refunded. Notes: ${adminNotes ?? 'Resolved by admin.'}`
                }
            });

            // Control-plane atomicity (issue #252, PR #241 contract): the
            // FORCE_CANCEL_TRADE audit row is part of the SAME transaction as
            // the DISPUTED -> CANCELLED claim, the escrow refund and the
            // ADMIN_INTERVENTION message. Strict mode propagates an
            // AuditLog.create failure so the whole financial reversal rolls
            // back — a successful refund can never exist without its audit
            // evidence, and a rolled-back refund never leaves an audit row.
            // The conditional claim above stays first so it remains the
            // concurrency winner.
            await audit(tx, {
                actorId: req.user.id, actorName: req.user.username,
                action: 'FORCE_CANCEL_TRADE', targetType: 'TRADE', targetId: String(tradeId),
                metadata: { adminNotes: adminNotes || null, previousStatus: 'DISPUTED' },
                ipAddress: req.ip,
            }, { throwOnError: true });
        });

        if (emitBalanceUpdate) {
            await emitBalanceUpdate(trade.vendorId);
            await emitBalanceUpdate(trade.userId);
        }

        io.to(`trade_${id}`).emit('trade_update', {
            status:  'CANCELLED',
            message: `ADMIN RESOLUTION: Trade cancelled. Notes: ${adminNotes ?? 'Resolved.'}`
        });
        io.to(`user_${trade.userId}`).emit('new_notification',   { title: 'Trade Cancelled by Admin' });
        io.to(`user_${trade.vendorId}`).emit('new_notification', { title: 'Trade Resolved — Assets Returned' });

        // The mandatory FORCE_CANCEL_TRADE audit row committed atomically with
        // the financial reversal above — nothing audit-related runs here.
        res.status(200).json({ success: true, message: 'Force Cancel Successful.' });
    } catch (error) {
        // Phase H9: another concurrent admin already finalized this
        // trade. Surface a 409 so the FE can refresh and show the new
        // state instead of a generic 500.
        if (error.message === 'TRADE_NO_LONGER_DISPUTED') {
            return res.status(409).json({
                success: false,
                message: 'Trade is no longer disputed (concurrent admin action).'
            });
        }
        logger.error("Force Cancel Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 5. PLATFORM METRICS
 */
exports.getPlatformStats = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const totalUsers = await prisma.user.count();
        const activeDisputes = await prisma.trade.count({ where: { status: 'DISPUTED' } });
        
        const completedTrades = await prisma.trade.aggregate({
            where: { status: 'COMPLETED' },
            _sum: { amountFiat: true, amountCrypto: true, vendorProfitCut: true }
        });

        const totalFiat = completedTrades._sum.amountFiat || 0;
        const estimatedPlatformProfitGhs = (totalFiat * 0.015).toFixed(2);

        res.status(200).json({
            success: true,
            stats: {
                totalUsers,
                activeDisputes,
                totalFiatVolume: totalFiat,
                totalAdminProfit: estimatedPlatformProfitGhs
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 6. GET PENDING KYC APPLICATIONS
 *
 * Phase I5 (2026-05-25): pagination added. Was unbounded; a backlog of
 * pending KYCs would push every applicant on every dashboard refresh.
 * Default page size 100; opt-in via `?cursor=ID&limit=N` or
 * `?page=N&limit=M`. Bare `applications` top-level key preserved for
 * the existing `lib/screens/admin_war_room_screen.dart` consumer.
 */
exports.getPendingKyc = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const queryHasNoPaginationParams =
            req.query.cursor == null &&
            req.query.limit == null &&
            req.query.page == null;
        if (queryHasNoPaginationParams) req.query.limit = '100';

        const { take, cursor, mode, page, skip } = parsePagination(req.query);

        const where = { kycStatus: 'PENDING' };
        const findArgs = {
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            select: {
                id: true,
                username: true,
                email: true,
                legalName: true,
                idType: true,
                idNumber: true,
                idImageFront: true,
                idImageBack: true,
                kycStatus: true,
                createdAt: true,
            }
        };
        if (cursor) {
            findArgs.cursor = { id: parseInt(cursor, 10) };
            findArgs.skip = 1;
        } else if (skip > 0) {
            findArgs.skip = skip;
        }

        const wantsTotal = mode === 'offset' && page === 1;
        const [fetched, total] = await Promise.all([
            prisma.user.findMany(findArgs),
            wantsTotal ? prisma.user.count({ where }) : Promise.resolve(undefined)
        ]);
        const { rows: applications, more } = splitProbe(fetched, take);

        // Decrypt the at-rest-encrypted idNumber for the authorized admin
        // review view (this endpoint is adminOnly). Legacy plaintext rows
        // pass through unchanged; tryDecrypt returns null on any failure
        // so a bad row degrades to null instead of 500-ing the queue.
        const fieldCipher = require('../services/crypto/fieldCipher');
        const { dressPerson } = require('../services/privatePapers');
        const decrypted = applications.map((u) => ({
            ...dressPerson(req, u),
            idNumber: u.idNumber ? fieldCipher.tryDecrypt(u.idNumber) : null,
        }));

        const envelope = buildPageEnvelope(decrypted, take, mode, page, total, { more });
        res.status(200).json({ success: true, applications: decrypted, pagination: envelope });
    } catch (error) {
        logger.error("Fetch KYC Error:", error);
        res.status(500).json({ success: false, message: "Could not fetch KYC applications." });
    }
};

/**
 * 7. APPROVE KYC APPLICATION
 *
 * Phase K — bumps the user's tokenVersion in the same transaction as the
 * role flip USER -> VENDOR, and revokes every active refresh token. The
 * client's NEXT request hits `protect`, sees its access JWT's
 * `tokenVersion` claim is below the live row, gets a `TOKEN_STALE` 401,
 * tries `/api/auth/refresh` — but every refresh token is revoked too, so
 * that fails with `REFRESH_INVALID`, and the client is forced to log in
 * again. After the fresh login, the new JWT carries `role: 'VENDOR'` and
 * the matching new tokenVersion. The privilege change has propagated
 * exactly once, atomically.
 */
exports.approveKyc = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ success: false, message: "userId is required." });

        const targetId = parseInt(userId);

        const user = await prisma.user.findUnique({ where: { id: targetId } });
        if (!user) return res.status(404).json({ success: false, message: "User not found." });
        if (user.kycStatus !== 'PENDING') return res.status(400).json({ success: false, message: "User is not pending KYC review." });

        // Run the role flip + the tokenVersion bump + refresh-token
        // revocation as one atomic transaction. If any step fails, none
        // of them apply. This is critical: a partial state where the
        // role is VENDOR but the tokenVersion isn't bumped would leave
        // an old-claim USER access token still able to act for up to
        // 15 more minutes, blocking the vendor surface from activating.
        //
        // Phase H12 BUGFIX (2026-05-27): atomic conditional flip on the
        // user.update so two admins approving simultaneously can't both
        // bump tokenVersion + fire two notifications. The standard
        // updateMany-with-precondition pattern from H8.
        const claimed = await prisma.$transaction(async (tx) => {
            const upd = await tx.user.updateMany({
                where: { id: targetId, kycStatus: 'PENDING' },
                data: {
                    kycStatus: 'VERIFIED',
                    role: 'VENDOR',
                    tokenVersion: { increment: 1 },
                }
            });
            if (upd.count === 0) return { ok: false };
            await tx.refreshToken.updateMany({
                where: { userId: targetId, revokedAt: null },
                data: { revokedAt: new Date() },
            });
            return { ok: true };
        });

        if (!claimed.ok) {
            return res.status(409).json({
                success: false,
                message: 'KYC was already finalized by another admin (concurrent action).'
            });
        }

        // Notify the user
        await _getNotificationService(req).sendNotification({
            userId: targetId,
            title: "KYC Approved",
            body: "Congratulations! Your identity has been verified. You are now a Verified Vendor.",
            category: 'ADMIN_SYSTEM',
            actionPayload: { action: 'KYC_STATUS', status: 'VERIFIED' }
        });

        io.to(`user_${userId}`).emit('kyc_update', { status: 'VERIFIED' });
        // Tell the client to refresh its session — the access token it's
        // holding is now stale (we bumped tokenVersion). The mobile app
        // should listen for this event in the auth-bound provider and
        // call POST /api/auth/refresh to get a new pair.
        io.to(`user_${userId}`).emit('session_refresh_required', {
            reason: 'role_changed',
            newRole: 'VENDOR',
        });

        res.status(200).json({ success: true, message: "KYC approved. User promoted to Vendor." });

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'APPROVE_KYC', targetType: 'USER', targetId: String(targetId),
            metadata: { previousStatus: 'PENDING', newStatus: 'VERIFIED', newRole: 'VENDOR' },
            ipAddress: req.ip,
        });
        // Their sessions ended above. After the notice, so that it still arrives.
        await dropEndedPhone(prisma, targetId);
    } catch (error) {
        logger.error("Approve KYC Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 8. REJECT KYC APPLICATION
 */
exports.rejectKyc = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const { userId, reason } = req.body;
        if (!userId) return res.status(400).json({ success: false, message: "userId is required." });

        const user = await prisma.user.findUnique({ where: { id: parseInt(userId) } });
        if (!user) return res.status(404).json({ success: false, message: "User not found." });
        if (user.kycStatus !== 'PENDING') return res.status(400).json({ success: false, message: "User is not pending KYC review." });

        // Phase H12 BUGFIX (2026-05-27): atomic conditional flip — same
        // race protection as approveKyc. Without this, two admins both
        // rejecting would both fire a notification + websocket emit.
        const upd = await prisma.user.updateMany({
            where: { id: parseInt(userId), kycStatus: 'PENDING' },
            data: { kycStatus: 'REJECTED' }
        });
        if (upd.count === 0) {
            return res.status(409).json({
                success: false,
                message: 'KYC was already finalized by another admin (concurrent action).'
            });
        }

        await _getNotificationService(req).sendNotification({
            userId: parseInt(userId),
            title: "KYC Rejected",
            body: reason || "Your identity verification was not approved. Please resubmit with clearer documents.",
            category: 'ADMIN_SYSTEM',
            actionPayload: { action: 'KYC_STATUS', status: 'REJECTED', reason: reason || null }
        });

        io.to(`user_${userId}`).emit('kyc_update', { status: 'REJECTED' });

        res.status(200).json({ success: true, message: "KYC rejected." });

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'REJECT_KYC', targetType: 'USER', targetId: String(userId),
            metadata: { previousStatus: 'PENDING', newStatus: 'REJECTED', reason: reason || null },
            ipAddress: req.ip,
        });
    } catch (error) {
        logger.error("Reject KYC Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 9. INJECT ADMIN MESSAGE INTO CHAT
 */
exports.sendAdminMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io     = req.app.get('socketio');

    try {
        const { tradeId, message } = req.body;
        const adminId = req.user.id;
        const id      = parseInt(tradeId, 10);

        if (!message || !message.trim()) {
            return res.status(400).json({ success: false, message: 'Message content is required.' });
        }

        const trade = await prisma.trade.findUnique({
            where:  { id },
            select: { id: true, userId: true, vendorId: true }
        });
        if (!trade) return res.status(404).json({ success: false, message: 'Trade not found.' });

        // Lazy-create the trade conversation (V2 schema)
        let conversation = await prisma.conversation.findUnique({ where: { tradeId: String(id) } });
        if (!conversation) {
            conversation = await prisma.conversation.create({
                data: {
                    type:    'TRADE',
                    tradeId: String(id),
                    participants: { connect: [{ id: trade.userId }, { id: trade.vendorId }] }
                }
            });
        }

        const savedMessage = await prisma.message.create({
            data: {
                conversationId: conversation.id,
                senderId:       adminId,
                tradeId:        id,
                messageType:    'ADMIN_INTERVENTION',
                content:        message.trim()
            },
            include: { sender: { select: { id: true, username: true, role: true } } }
        });

        // Phase N: route through notificationService for socket + FCM delivery
        const notifSvc = _getNotificationService(req);
        await Promise.all([
            notifSvc.sendNotification({
                userId:        trade.userId,
                title:         'Admin Message',
                body:          message.substring(0, 200),
                category:      'ADMIN_SYSTEM',
                actionPayload: { action: 'OPEN_TRADE', tradeId: String(id) }
            }),
            notifSvc.sendNotification({
                userId:        trade.vendorId,
                title:         'Admin Message',
                body:          message.substring(0, 200),
                category:      'ADMIN_SYSTEM',
                actionPayload: { action: 'OPEN_TRADE', tradeId: String(id) }
            })
        ]);

        await require('../services/teamBadgeService').addTeamBadges(prisma, [savedMessage.sender]);
        io.to(`trade_${id}`).emit('new_message', {
            id:          savedMessage.id,
            sender:      savedMessage.sender,
            content:     savedMessage.content,
            messageType: savedMessage.messageType,
            createdAt:   savedMessage.createdAt
        });

        res.status(200).json({ success: true, message: 'Admin message injected successfully.' });
    } catch (error) {
        logger.error('Admin Chat Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * 10. LIQUIDATE PLATFORM PROFITS
 *     Moves accumulated profit from SystemProfitFees → SystemFiatPool.
 *     V2 FIX: Delegates to finance.service.js; uses V2 singleton models
 *     (SystemProfitFees, SystemFiatPool) — the old SystemLedger is removed.
 */
exports.liquidateProfits = async (req, res) => {
    const prisma   = req.app.get('prisma');
    const io       = req.app.get('socketio');
    const financeService = require('../services/finance.service');

    try {
        const { amountUsdc } = req.body;

        if (!amountUsdc || Number(amountUsdc) <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid liquidation amount.' });
        }

        const data = await financeService.liquidateProfits(
            prisma,
            parseFloat(amountUsdc),
            req.user.id,
            { actorId: req.user.id, actorName: req.user.username, ipAddress: req.ip }
        );

        try {
            io.to('admin_ops_room').emit('admin_alert', {
                type:             'PROFIT_LIQUIDATION',
                amountLiquidated: data.amountLiquidated,
                newProfitFees:    data.newProfitFees,
                newFiatPool:      data.newFiatPool,
                newFiatPoolUnit:   data.newFiatPoolUnit,
                newFiatPoolRegime: data.newFiatPoolRegime,
                fiatPoolCredited:  data.fiatPoolCredited,
                treasuryOpeningRecorded: data.treasuryOpeningRecorded,
                timestamp:        new Date().toISOString()
            });
        } catch (socketErr) {
            logger.error({ err: socketErr }, '[liquidateProfits] Failed to emit socket alert');
        }

        return res.status(200).json({
            success: true,
            message: data.treasuryOpeningRecorded
                ? `Liquidated ${data.amountLiquidated} USDC from profit fees and recorded a NON-AVAILABLE AZM treasury opening. No spendable GHS entered the fiat pool.`
                : `Liquidated ${data.amountLiquidated} USDC from profit fees to fiat pool.`,
            data
        });
    } catch (error) {
        logger.error({ err: error }, '[liquidateProfits] error');
        return res.status(400).json({ success: false, message: error.message });
    }
};



// =============================================================================
// V4: NEW ADMIN ENDPOINTS — Full Command Center
// =============================================================================

/**
 * 11. ENHANCED PLATFORM STATS
 *     GET /api/admin/stats
 *     Returns comprehensive metrics: 24h volume, new users today, active
 *     vendors, revenue breakdown, trade counts by status.
 */
// (Replaces the old getPlatformStats above — we keep the old one as fallback
//  but the route now points here)
const _originalGetPlatformStats = exports.getPlatformStats;
exports.getPlatformStats = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
        const thisWeek = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);

        const [
            totalUsers,
            newUsersToday,
            activeVendors,
            totalTrades,
            activeDisputes,
            pendingKyc,
            liveTrades,
            completedToday,
            completedAllTime,
            volume24h,
            volumeAllTime,
            profitFees,
            pendingWithdrawals,
            activeEscrows,
            disputedEscrows,
            pendingBusinessKyb,
            activeInvoices,
            paidInvoicesToday,
            activeLocations
        ] = await Promise.all([
            // Total users
            prisma.user.count(),
            // New users today
            prisma.user.count({ where: { createdAt: { gte: today } } }),
            // Active vendors (VENDOR role + at least 1 active ad)
            prisma.user.count({ where: { role: 'VENDOR', banStatus: 'ACTIVE' } }),
            // Total trades (all time)
            prisma.trade.count(),
            // Active disputes
            prisma.trade.count({ where: { status: 'DISPUTED' } }),
            // Pending KYC
            prisma.user.count({ where: { kycStatus: 'PENDING' } }),
            // Live trades (non-terminal)
            prisma.trade.count({ where: { status: { notIn: ['COMPLETED', 'CANCELLED'] } } }),
            // Completed today
            prisma.trade.count({ where: { status: 'COMPLETED', completedAt: { gte: today } } }),
            // Completed all time aggregate
            prisma.trade.aggregate({
                where: { status: 'COMPLETED' },
                _sum: { amountFiat: true, amountCrypto: true, vendorProfitCut: true },
                _count: true
            }),
            // 24h volume
            prisma.trade.aggregate({
                where: { status: 'COMPLETED', completedAt: { gte: yesterday } },
                _sum: { amountFiat: true, amountCrypto: true }
            }),
            // All-time volume
            prisma.trade.aggregate({
                where: { status: 'COMPLETED' },
                _sum: { amountFiat: true, amountCrypto: true }
            }),
            // System profit fees
            prisma.systemProfitFees.findUnique({ where: { id: 1 } }).catch(() => null),
            // Pending withdrawals
            prisma.withdrawal.count({ where: { status: 'PENDING' } }),
            // Active escrows — value currently locked (funded, not yet settled/disputed)
            prisma.smartEscrow.count({ where: { status: { in: ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'] } } }),
            // Disputed escrows — escalated, awaiting/under admin ruling
            prisma.smartEscrow.count({ where: { status: { in: ['DISPUTED', 'ADMIN_REVIEW'] } } }),
            // Businesses awaiting KYB review
            // (Azaman's own testing businesses are in none of these totals. The
            // escrow counts above need no filter: one can hold no escrow.)
            prisma.businessProfile.count({ where: { kybStatus: 'PENDING', ...REAL_BUSINESS } }),
            // Discovery Sprint (2026-06-20): live invoices (sent or paid)
            prisma.businessInvoice.count({ where: { status: { in: ['SENT', 'PAID'] }, ...OF_REAL_BUSINESS } }),
            // Invoices paid today
            prisma.businessInvoice.count({ where: { status: 'PAID', paidAt: { gte: today }, ...OF_REAL_BUSINESS } }),
            // Active branch locations
            prisma.businessLocation.count({ where: { isActive: true, ...OF_REAL_BUSINESS } })
        ]);

        const totalFiatVolume = volumeAllTime._sum.amountFiat || 0;
        const totalCryptoVolume = volumeAllTime._sum.amountCrypto || 0;
        const fiatVolume24h = volume24h._sum.amountFiat || 0;
        const cryptoVolume24h = volume24h._sum.amountCrypto || 0;
        const totalAdminProfit = profitFees?.balance || 0;
        const totalVendorProfit = completedAllTime._sum.vendorProfitCut || 0;

        return res.status(200).json({
            success: true,
            stats: {
                // User metrics
                totalUsers,
                newUsersToday,
                activeVendors,

                // Trade metrics
                totalTrades,
                liveTrades,
                completedToday,
                completedAllTime: completedAllTime._count || 0,
                activeDisputes,

                // Volume
                totalFiatVolume,
                totalCryptoVolume,
                fiatVolume24h,
                cryptoVolume24h,

                // Revenue
                totalAdminProfit,
                totalVendorProfit,
                estimatedDailyRevenue: (fiatVolume24h * 0.015).toFixed(2),

                // Operations
                pendingKyc,
                pendingWithdrawals,

                // Escrow & Business (WS4)
                activeEscrows,
                disputedEscrows,
                pendingBusinessKyb,

                // Discovery Sprint (2026-06-20): Invoices & Locations
                activeInvoices,
                paidInvoicesToday,
                totalActiveLocations: activeLocations,

                // Timestamps
                generatedAt: now.toISOString()
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[getPlatformStats] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


/**
 * 12. PROFIT BREAKDOWN
 *     GET /api/admin/profit-breakdown is served by
 *     controllers/adminProfitBreakdownController (period-aware, revenue only).
 *     This export delegates to it so no second, older calculation exists: the
 *     one that lived here summed every AdminProfitLog row, withdrawal
 *     principal and referrer payouts included.
 */
exports.getProfitBreakdown = (req, res) => require('./adminProfitBreakdownController').getProfitBreakdown(req, res);


/**
 * 13. GET ALL USERS (paginated with search + filters)
 *     GET /api/admin/users?page=1&limit=20&search=john&role=VENDOR&banStatus=ACTIVE
 */
exports.getUsers = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const skip = (page - 1) * limit;
        const search = String(req.query.search || '').trim();
        const role = req.query.role || '';
        const banStatus = req.query.banStatus || '';
        const kycStatus = req.query.kycStatus || '';

        // Build where clause
        const where = { isDeleted: false };

        if (search) {
            where.OR = [
                { username: { contains: search, mode: 'insensitive' } },
                { email: { contains: search, mode: 'insensitive' } },
                { legalName: { contains: search, mode: 'insensitive' } },
                { displayName: { contains: search, mode: 'insensitive' } },
                { azamanId: { contains: search.replace(/\s/g, ''), mode: 'insensitive' } }
            ];
        }
        if (role) where.role = role;
        if (banStatus) where.banStatus = banStatus;
        if (kycStatus) where.kycStatus = kycStatus;

        const [users, totalCount] = await Promise.all([
            prisma.user.findMany({
                where,
                skip,
                take: limit,
                orderBy: { createdAt: 'desc' },
                select: {
                    id: true,
                    username: true,
                    displayName: true,
                    azamanId: true,
                    profilePictureUrl: true,
                    email: true,
                    role: true,
                    kycStatus: true,
                    banStatus: true,
                    banUntil: true,
                    strikeCount: true,
                    tradesCompleted: true,
                    completionRate: true,
                    availableBalance: true,
                    azmBalance: true,
                    vendorLevel: true,
                    loyaltyTier: true,
                    loginStreak: true,
                    lastLoginAt: true,
                    createdAt: true,
                    _count: {
                        select: {
                            tradesAsBuyer: true,
                            tradesAsVendor: true,
                            ads: true
                        }
                    }
                }
            }),
            prisma.user.count({ where })
        ]);

        return res.status(200).json({
            success: true,
            data: {
                users,
                pagination: {
                    page,
                    limit,
                    totalCount,
                    totalPages: Math.ceil(totalCount / limit),
                    hasNext: page * limit < totalCount,
                    hasPrev: page > 1
                }
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[getUsers] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


/**
 * 14. BAN / UNBAN USER
 *     POST /api/admin/users/:id/ban
 *     Body: { action: 'BAN_24H' | 'BAN_1W' | 'BAN_INDEF' | 'UNBAN', reason? }
 */
exports.banUser = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const userId = parseInt(req.params.id);
        const { action, reason } = req.body;

        if (!userId || isNaN(userId)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID.' });
        }

        const validActions = ['BAN_24H', 'BAN_1W', 'BAN_INDEF', 'UNBAN'];
        if (!action || !validActions.includes(action)) {
            return res.status(400).json({
                success: false,
                message: `action must be one of: ${validActions.join(', ')}`
            });
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        // r273 tranche 1 — action-level least privilege inside the ban/unban
        // lifecycle endpoint. The route gate (requireEffectivePermission)
        // admits holders of EITHER users.ban OR users.unban; this narrows to
        // the permission matching the ACTUAL action, resolved against the
        // authoritative effective role (set by the gate in this request, or
        // re-resolved here for direct handler invocations — same resolver,
        // never the JWT claim).
        const actingRole = req.effectiveAdminRole
            || await rbac.resolveEffectiveAdminRole(prisma, req.user.id);
        const actionPermission = action === 'UNBAN' ? 'users.unban' : 'users.ban';
        if (!rbac.checkAdminPermission({ id: req.user.id, role: actingRole }, actionPermission)) {
            return res.status(403).json({
                success: false,
                message: `Admin permission required: ${actionPermission}`,
                yourRole: actingRole
            });
        }

        let banStatus, banUntil;
        const now = new Date();

        switch (action) {
            case 'BAN_24H':
                banStatus = 'BANNED_24H';
                banUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
                break;
            case 'BAN_1W':
                banStatus = 'BANNED_1W';
                banUntil = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
                break;
            case 'BAN_INDEF':
                banStatus = 'BANNED_INDEF';
                banUntil = null;
                break;
            case 'UNBAN':
                banStatus = 'ACTIVE';
                banUntil = null;
                break;
        }

        await prisma.user.update({
            where: { id: userId },
            data: { banStatus, banUntil }
        });

        // Notify the user
        await _getNotificationService(req).sendNotification({
            userId,
            title: action === 'UNBAN' ? 'Account Restored' : 'Account Restricted',
            body: action === 'UNBAN'
                ? 'Your account restrictions have been lifted. You can trade again.'
                : `Your account has been restricted. ${reason || 'Contact support for details.'}`,
            category: 'SECURITY_ACCOUNT',
            actionPayload: { action: 'ACCOUNT_STATUS', banStatus, reason: reason || null }
        });

        // Real-time notification
        io.to(`user_${userId}`).emit('account_restricted', {
            banStatus,
            banUntil,
            reason: reason || null
        });

        // ---- Phase B2 (2026-05-25): force-disconnect any open sockets ----
        // Without this, a banned user's open WebSocket connections keep
        // receiving server pushes (and could keep emitting events the
        // socket auth middleware admitted at connect time) until the
        // client manually refreshes. Phase K's protect middleware closes
        // the gap on every NEW HTTP/WS request; this closes the gap on
        // EXISTING connections.
        //
        // Scope: only on actual ban actions, not UNBAN. We don't want to
        // disturb a user we're un-banning.
        if (action !== 'UNBAN') {
            try {
                io.in(`user_${userId}`).disconnectSockets();
            } catch (sockErr) {
                // Disconnect failure must not fail the ban — the DB row
                // is already flipped, the next request will be rejected.
                logger.error(`[banUser] socket disconnect non-fatal: ${sockErr.message}`);
            }
        }

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: action === 'UNBAN' ? 'UNBAN_USER' : 'BAN_USER',
            targetType: 'USER', targetId: String(userId),
            metadata: { banAction: action, reason: reason || null, banStatus, banUntil },
            ipAddress: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: action === 'UNBAN'
                ? `User ${user.username} has been unbanned.`
                : `User ${user.username} has been banned (${action}).`,
            data: { userId, banStatus, banUntil }
        });
    } catch (error) {
        logger.error({ err: error }, '[banUser] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


/**
 * 15. CHANGE USER ROLE
 *     POST /api/admin/users/:id/role
 *     Body: { role: 'USER' | 'VENDOR' | 'ADMIN' }
 */
exports.changeUserRole = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const userId = parseInt(req.params.id);
        const { role } = req.body;

        if (!userId || isNaN(userId)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID.' });
        }

        const validRoles = ['USER', 'VENDOR', 'ADMIN'];
        if (!role || !validRoles.includes(role)) {
            return res.status(400).json({
                success: false,
                message: `role must be one of: ${validRoles.join(', ')}`
            });
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        // Prevent self-demotion
        if (userId === req.user.id && role !== 'ADMIN') {
            return res.status(400).json({ success: false, message: 'You cannot demote yourself.' });
        }

        // Phase K — same cascade as approveKyc. The role flip MUST land
        // atomically with the tokenVersion bump and the refresh-token
        // revocation, so the user can't keep acting under their old role
        // for the remaining lifetime of an in-flight access JWT (≤ 15 min)
        // or indefinitely via a still-valid refresh token. If we updated
        // role only, an admin demoting a user to USER would leave that
        // user with their old admin JWT working against `protect` until
        // the JWT expired naturally, which is exactly the "JWT staleness"
        // the audit called out.
        //
        // Skip the cascade only if the role isn't actually changing (admin
        // re-saving the same role) — we don't want to needlessly invalidate
        // every device for a no-op write.
        const isActualChange = user.role !== role;

        // Once somebody leads the team, administrators are added and removed on
        // the team page only: there each gets one job, and the last leader
        // cannot be removed. Here the account would have every right.
        if (isActualChange && [user.role, role].includes('ADMIN')
            && await require('./adminRoleAdminController').teamIsLed(prisma)) {
            return res.status(409).json({
                success: false, code: 'USE_AZAMAN_TEAM',
                message: 'Add or remove administrators on the Azaman team page, where each gets one job.',
            });
        }

        if (isActualChange) {
            await prisma.$transaction(async (tx) => {
                await tx.user.update({
                    where: { id: userId },
                    data: { role, tokenVersion: { increment: 1 } }
                });
                await tx.refreshToken.updateMany({
                    where: { userId, revokedAt: null },
                    data: { revokedAt: new Date() },
                });
                await auditAct(tx, req, {
                    action: 'CHANGE_ROLE', targetType: 'USER', targetId: userId,
                    metadata: { username: user.username, from: user.role, to: role, reason: reasonOf(req.body?.reason) },
                });
            });
        } else {
            await prisma.user.update({
                where: { id: userId },
                data: { role }
            });
        }

        // Notify user — only when role actually changed.
        if (isActualChange) {
            await _getNotificationService(req).sendNotification({
                userId,
                title: 'Role Updated',
                body: `Your account role has been changed to ${role}.`,
                category: 'ADMIN_SYSTEM',
                actionPayload: { action: 'ROLE_CHANGE', newRole: role }
            });

            io.to(`user_${userId}`).emit('role_update', { role });
            // Tell the client to refresh its session — same socket event
            // approveKyc emits, so the FE has a single handler.
            io.to(`user_${userId}`).emit('session_refresh_required', {
                reason: 'role_changed',
                newRole: role,
            });
            // Their sessions ended above. After the notice, so that it still arrives.
            await dropEndedPhone(prisma, userId);
        }

        return res.status(200).json({
            success: true,
            message: `User ${user.username} role changed to ${role}.`,
            data: { userId, previousRole: user.role, newRole: role }
        });
    } catch (error) {
        logger.error({ err: error }, '[changeUserRole] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


/**
 * 16. GET PENDING WITHDRAWALS
 *     GET /api/admin/withdrawals/pending
 *
 * Phase I5 (2026-05-25): pagination added on the `pending` array.
 * Was unbounded; a treasury backlog could push every pending
 * withdrawal on every dashboard refresh. Default page size 100; opt-in
 * via `?cursor=ID&limit=N` or `?page=N&limit=M`. The `frozen` array
 * remains capped at 20 (separate small list, no pagination needed).
 * Response shape extended: `data: { pending, frozen, counts,
 * pagination }`. `counts.pending` keeps its original page-length
 * semantic; the real backlog total is exposed on `pagination.total`
 * (only populated on page-1 of offset mode, for cost reasons).
 * UIs that want a "X queued" chip should prefer
 * `pagination.total ?? counts.pending`. No FE consumer today, free
 * to evolve.
 */
exports.getPendingWithdrawals = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const queryHasNoPaginationParams =
            req.query.cursor == null &&
            req.query.limit == null &&
            req.query.page == null;
        if (queryHasNoPaginationParams) req.query.limit = '100';

        const { take, cursor, mode, page, skip } = parsePagination(req.query);

        const where = { status: 'PENDING' };
        const findArgs = {
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            include: {
                user: {
                    select: {
                        id: true,
                        username: true,
                        email: true,
                        kycStatus: true,
                        banStatus: true,
                        strikeCount: true,
                        tradesCompleted: true
                    }
                }
            }
        };
        if (cursor) {
            findArgs.cursor = { id: parseInt(cursor, 10) };
            findArgs.skip = 1;
        } else if (skip > 0) {
            findArgs.skip = skip;
        }

        const wantsTotal = mode === 'offset' && page === 1;
        // Run pending list + frozen list + count in parallel.
        const [fetchedPending, frozen, totalPending] = await Promise.all([
            prisma.withdrawal.findMany(findArgs),
            prisma.transactionHistory.findMany({
                where: { status: 'FROZEN_DISPUTE' },
                include: {
                    user: { select: { id: true, username: true, email: true } }
                },
                orderBy: { createdAt: 'desc' },
                take: 20
            }),
            wantsTotal ? prisma.withdrawal.count({ where }) : Promise.resolve(undefined)
        ]);

        const { rows: pending, more } = splitProbe(fetchedPending, take);
        const envelope = buildPageEnvelope(pending, take, mode, page, totalPending, { more });

        return res.status(200).json({
            success: true,
            data: {
                pending: pending.map(projectWithdrawalForOperator),
                frozen,
                counts: {
                    // Page length only — the original contract.
                    // Total backlog now lives in `pagination.total`
                    // (only populated on page-1 of offset mode for cost
                    // reasons). UIs that want a "X queued" chip should
                    // read `pagination.total ?? counts.pending`.
                    pending: pending.length,
                    frozen: frozen.length
                },
                pagination: envelope
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[getPendingWithdrawals] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


/**
 * 17. APPROVE WITHDRAWAL
 *     POST /api/admin/withdrawals/:id/approve
 *     Body: { adminNotes? }
 */
exports.approveWithdrawal = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const withdrawalId = parseInt(req.params.id);
        const { adminNotes } = req.body;

        if (!withdrawalId || isNaN(withdrawalId)) {
            return res.status(400).json({ success: false, message: 'Invalid withdrawal ID.' });
        }

        const withdrawal = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
        if (!withdrawal) return res.status(404).json({ success: false, message: 'Withdrawal not found.' });
        if (withdrawal.status !== 'PENDING') {
            return res.status(400).json({ success: false, message: `Cannot approve: status is ${withdrawal.status}.` });
        }

        // r272 finding 3 — the declared RBAC approval tiers are now
        // AUTHORITATIVE at this boundary. Until now APPROVAL_TIERS
        // (>= $10k → 2 approvals, >= $50k → 3 with Finance/Compliance
        // participation) was a parallel ledger no enforcement point ever
        // consulted: any ADMIN could single-handedly approve a withdrawal
        // of ANY size, and the AdminApprovalRequest workflow was pure
        // ceremony (advisory-only RBAC). Two gates now run INSIDE the same
        // transaction as the status flip:
        //
        //   1. Action permission — the approver must hold
        //      `withdrawals.approve` per the role catalog.
        //   2. Tier quorum — when the declared tier for this amount
        //      requires more than one approval, an APPROVED
        //      AdminApprovalRequest (type WITHDRAWAL, entityId = this
        //      withdrawal) must exist and is consumed EXACTLY ONCE here
        //      (APPROVED → EXECUTED, claimed by updateMany in the same
        //      atomic unit). The request itself already enforced who may
        //      approve and the >= $50k Finance/Compliance invariant.
        // Below the $10k tier (requiredApprovals <= 1) the acting admin's
        // own authorization remains sufficient, preserving today's
        // low-value flow. No second authority is created: the
        // AdminApprovalRequest ledger stays the single approval authority.
        // r272 P0 follow-up: the acting admin's authority is resolved from
        // the authoritative role source, never from the JWT's role claim.
        const actingRole = await rbac.resolveEffectiveAdminRole(prisma, req.user.id);
        if (!rbac.hasApprovalActionPermission({ id: req.user.id, role: actingRole }, 'WITHDRAWAL')) {
            return res.status(403).json({
                success: false,
                message: 'You are not authorized to approve withdrawals.',
                yourRole: actingRole
            });
        }

        // Phase H12 BUGFIX (2026-05-27): atomic conditional flip. Without
        // this, two admins both clicking approve would both fire the
        // user notification + websocket event. Effect is mostly cosmetic
        // (no money moves on approve — that happens in the disbursement
        // worker), but consistent with the rejectWithdrawal fix.
        let approvalRequest = null;
        const claimed = await prisma.$transaction(async (tx) => {
            // P0 (r272 follow-up): re-read the authoritative withdrawal INSIDE
            // the transaction — the pre-tx read above is a fast-path only.
            // The amount that decides the tier is the persisted one, never a
            // client-supplied value.
            const authoritative = await tx.withdrawal.findUnique({
                where: { id: withdrawalId },
                select: { amount: true, amountGhs: true, settlementCurrency: true, status: true }
            });
            if (!authoritative) {
                const err = new Error('Withdrawal not found.');
                err.statusCode = 404;
                throw err;
            }
            if (authoritative.status !== 'PENDING') {
                // The pre-tx fast-path above already 400'd a genuinely
                // non-PENDING withdrawal — reaching here with a different
                // status means another admin finalized it between the two
                // reads: a concurrent action, surfaced as 409.
                const err = new Error('Withdrawal was already finalized by another admin (concurrent action).');
                err.statusCode = 409;
                throw err;
            }
            // The tier is sized from the payout's real value: a native cedi
            // payout is stored with amount 0 and its value in amountGhs, so
            // sizing it from `amount` let one admin approve any cedi payout.
            const tierValue = await rbac.withdrawalApprovalValue(tx, authoritative);
            const requirement = rbac.getApprovalRequirement('WITHDRAWAL', tierValue);

            if (requirement.requiredApprovals > 1) {
                // P0 (r272 follow-up) — approval-evidence binding. The old
                // consumption matched ONLY type/entityId/status and
                // bulk-transitioned every APPROVED request, so a quorum
                // approved for a LOWER amount could authorize a withdrawal
                // whose actual amount requires a HIGHER tier. The evidence
                // must now prove, per request, that it was approved for THIS
                // withdrawal exactly:
                const withdrawalAmount = new Prisma.Decimal(authoritative.amount);
                const requiresFinCompliance = tierValue >= 50000;
                const candidates = await tx.adminApprovalRequest.findMany({
                    where: { type: 'WITHDRAWAL', entityId: String(withdrawalId), status: 'APPROVED' },
                    orderBy: { id: 'asc' },
                });

                let chosen = null;
                let reason = 'No approval request exists for this withdrawal yet.';
                for (const cand of candidates) {
                    // 1. Exact amount — Decimal equality, never float.
                    const candAmount = new Prisma.Decimal(cand.amount);
                    if (!candAmount.equals(withdrawalAmount)) {
                        reason = `Approval request #${cand.id} was approved for ${candAmount.toString()} but this withdrawal is ${withdrawalAmount.toString()}.`;
                        continue;
                    }
                    // 2. Re-derived tier — the request's declared quorum must
                    //    match the authoritative tier for the ACTUAL amount.
                    if (cand.requiredApprovals !== requirement.requiredApprovals) {
                        reason = `Approval request #${cand.id} was formed under a ${cand.requiredApprovals}-approval tier but ${withdrawalAmount.toString()} requires ${requirement.requiredApprovals}.`;
                        continue;
                    }
                    // 3. Recorded quorum satisfies the required count.
                    const approvals = Array.isArray(cand.approvals) ? cand.approvals : [];
                    if (approvals.length < requirement.requiredApprovals) {
                        reason = `Approval request #${cand.id} records ${approvals.length} of ${requirement.requiredApprovals} required approvals.`;
                        continue;
                    }
                    // 4. r272 P0 follow-up — the recorded approvals must come
                    //    from DISTINCT, ELIGIBLE approvers whose roles are
                    //    re-derived from the AUTHORITATIVE source
                    //    (AdminRoleAssignment + live User row) inside this
                    //    transaction. Role strings in the approvals JSON are
                    //    audit records, never the trust basis: a forged,
                    //    stale, or revoked stamp cannot authorize anything.
                    const distinctUserIds = [...new Set(
                        approvals.map((a) => a?.userId).filter((uid) => Number.isInteger(uid))
                    )];
                    if (distinctUserIds.length < requirement.requiredApprovals) {
                        reason = `Approval request #${cand.id} records only ${distinctUserIds.length} distinct approvers; ${requirement.requiredApprovals} required.`;
                        continue;
                    }
                    const resolvedRoles = await Promise.all(
                        distinctUserIds.map((uid) => rbac.resolveEffectiveAdminRole(tx, uid))
                    );
                    if (resolvedRoles.some((role) => !role)) {
                        reason = `Approval request #${cand.id} includes an approver who no longer holds a verified admin role.`;
                        continue;
                    }
                    if (resolvedRoles.some((role) => !rbac.isApprovalRoleEligible(role, requirement.requiredRoles))) {
                        reason = `Approval request #${cand.id} includes an approver whose admin role is not eligible for the ${withdrawalAmount.toString()} tier.`;
                        continue;
                    }
                    // 5. >= 50,000 requires Finance/Compliance participation,
                    //    proven against the authoritative role source.
                    if (requiresFinCompliance) {
                        const hasFinCompliance = resolvedRoles.some(
                            (role) => role === 'FINANCE_ADMIN' || role === 'COMPLIANCE_ADMIN'
                        );
                        if (!hasFinCompliance) {
                            reason = `Approval request #${cand.id} lacks the Finance/Compliance participation required for withdrawals of 50,000 or more.`;
                            continue;
                        }
                    }
                    chosen = cand;
                    break;
                }
                if (!chosen) {
                    // Fail closed: nothing consumed, withdrawal untouched.
                    const err = new Error(
                        `Withdrawal #${withdrawalId} (${withdrawalAmount.toString()}) requires ${requirement.requiredApprovals} approvals under the RBAC tier policy. ` +
                        `No consumable approval evidence: ${reason}`
                    );
                    err.statusCode = 403;
                    err.code = 'WITHDRAWAL_APPROVAL_QUORUM_REQUIRED';
                    throw err;
                }

                // Consume ONE specific validated request by ID — a
                // compare-and-swap on status = APPROVED, never a bulk
                // transition of every request for this withdrawal.
                const consumed = await tx.adminApprovalRequest.updateMany({
                    where: { id: chosen.id, status: 'APPROVED' },
                    data: { status: 'EXECUTED', executedAt: new Date() }
                });
                if (consumed.count === 0) {
                    // Lost the consumption race or the state moved under us.
                    // Fail closed; distinguish concurrent approval from
                    // evidence that went stale between validation and claim.
                    const current = await tx.withdrawal.findUnique({
                        where: { id: withdrawalId },
                        select: { status: true }
                    });
                    if (current && current.status !== 'PENDING') {
                        const err = new Error('Withdrawal was already finalized by another admin (concurrent action).');
                        err.statusCode = 409;
                        throw err;
                    }
                    const err = new Error(
                        'The approval request for this withdrawal changed while approving it. Refresh and retry.'
                    );
                    err.statusCode = 409;
                    err.code = 'WITHDRAWAL_APPROVAL_CONFLICT';
                    throw err;
                }
                approvalRequest = { id: chosen.id, approvals: chosen.approvals };
            }

            const flip = await tx.withdrawal.updateMany({
                where: { id: withdrawalId, status: 'PENDING' },
                data: { status: 'APPROVED' }
            });
            if (flip.count === 0) {
                const err = new Error('Withdrawal was already finalized by another admin (concurrent action).');
                err.statusCode = 409;
                throw err;
            }
            return flip.count;
        });
        if (claimed !== 1) {
            return res.status(409).json({
                success: false,
                message: 'Withdrawal was already finalized by another admin (concurrent action).'
            });
        }

        // Notify user. Same figure rule as the rejection notice: a native-GHS
        // payout's `amount` is a zero USDC mirror and must never be shown.
        const approvedFigure = withdrawalNoticeFigure(withdrawal);
        await _getNotificationService(req).sendNotification({
            userId: withdrawal.userId,
            title: 'Withdrawal Approved',
            body: approvedFigure
                ? `Your withdrawal of ${approvedFigure} has been approved and is being processed.`
                : 'Your withdrawal has been approved and is being processed.',
            category: 'GENERAL',
            actionPayload: { action: 'WITHDRAWAL_STATUS', withdrawalId: String(withdrawalId), status: 'APPROVED' }
        });

        io.to(`user_${withdrawal.userId}`).emit('withdrawal_update', {
            withdrawalId,
            status: 'APPROVED',
            message: 'Your withdrawal has been approved.'
        });

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'APPROVE_WITHDRAWAL', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
            metadata: { previousStatus: 'PENDING', userId: withdrawal.userId, amount: withdrawal.amount, adminNotes: adminNotes || null },
            ipAddress: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: `Withdrawal #${withdrawalId} approved.`,
            data: { withdrawalId, userId: withdrawal.userId, amount: withdrawal.amount, adminNotes }
        });
    } catch (error) {
        if (error?.statusCode && error?.code === 'WITHDRAWAL_APPROVAL_QUORUM_REQUIRED') {
            return res.status(403).json({ success: false, code: error.code, message: error.message });
        }
        if (error?.statusCode && error?.code === 'WITHDRAWAL_APPROVAL_CONFLICT') {
            return res.status(409).json({ success: false, code: error.code, message: error.message });
        }
        if (error?.statusCode === 409) {
            return res.status(409).json({ success: false, message: error.message });
        }
        logger.error({ err: error }, '[approveWithdrawal] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


/**
 * 18. REJECT WITHDRAWAL
 *     POST /api/admin/withdrawals/:id/reject
 *     Body: { reason }
 */
exports.rejectWithdrawal = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const withdrawalId = parseInt(req.params.id);
        const { reason } = req.body;

        if (!withdrawalId || isNaN(withdrawalId)) {
            return res.status(400).json({ success: false, message: 'Invalid withdrawal ID.' });
        }
        if (!reason || !reason.trim()) {
            return res.status(400).json({ success: false, message: 'Rejection reason is required.' });
        }

        const withdrawal = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
        if (!withdrawal) return res.status(404).json({ success: false, message: 'Withdrawal not found.' });
        // P0 (APPROVED dead-end): an admin-approved withdrawal that has NOT
        // been claimed by the payout worker is still provably undispatched —
        // the dispatch claim is the only writer of PROCESSING and no provider
        // evidence can exist yet (the safety gate below re-verifies this
        // live). Rejection from APPROVED refunds exactly like rejection from
        // PENDING; without it, an approved row could never be undone and the
        // debited funds stranded permanently.
        if (withdrawal.status !== 'PENDING' && withdrawal.status !== 'APPROVED') {
            return res.status(400).json({ success: false, message: `Cannot reject: status is ${withdrawal.status}.` });
        }

        // ── r16 P0-C: canonical-state-safe rejection ────────────────────────
        // The old path refunded purely on the PENDING mirror status, without
        // checking the linked canonical TransactionHistory — an admin could
        // refund a payout the provider had already accepted or settled (a
        // real double-credit/double-spend). The refund must now go through
        // the canonical fiat reversal state machine (finance.service), and
        // the mirror transition + canonical reversal commit in ONE
        // transaction so no state exists where the mirror says REJECTED but
        // the canonical reservation is still PENDING (or vice versa).
        const canonical = await _resolveCanonicalWithdrawalTx(prisma, withdrawal);

        if (canonical) {
            const gate = await _rejectionSafetyGate(prisma, withdrawal, canonical);
            if (!gate.safe) {
                return res.status(409).json({
                    success: false,
                    message: gate.message,
                    data: { withdrawalId, canonicalStatus: canonical.status, evidence: gate.evidence || null }
                });
            }

            // Mirror claim + canonical reversal in ONE transaction. The
            // canonical claim inside reverseFiatWithdrawal (PENDING → FAILED)
            // is the single-winner guard: a concurrent settlement or reversal
            // rolls the whole rejection back.
            let reversed;
            try {
                if (canonical.settlementCurrency === 'GHS_NATIVE') {
                    // Native GHS: the USDC reversal would refund zero (the
                    // canonical amount is 0 — the money is in amountGhs).
                    // §P1-1: NO pre-claim here. Moving the mirror out of its
                    // admin state outside the reversal's transaction left it
                    // sitting at PENDING after a refusal — claimable by the
                    // dispatcher — while the operator was told nothing was
                    // refunded. The reversal now claims the state it observes,
                    // atomically, and a refusal leaves the row untouched.
                    reversed = await _reverseCanonicalForAdmin(prisma, {
                        canonical,
                        withdrawalId,
                        reason: `admin_rejection:${reason}`
                    });
                    // No status write here: the GHS reversal already marked the
                    // mirror FAILED inside its own transaction, which is the
                    // honest label (the payout failed and the money came back).
                    // Forcing REJECTED afterwards would contradict it.
                } else {
                    reversed = await prisma.$transaction(async (tx) => {
                        const claimed = await tx.withdrawal.updateMany({
                            where: { id: withdrawalId, status: { in: ['PENDING', 'APPROVED'] } },
                            data: { status: 'REJECTED' }
                        });
                        if (claimed.count === 0) {
                            throw new Error('WITHDRAWAL_ALREADY_FINALIZED');
                        }
                        const result = await financeService.reverseFiatWithdrawal(prisma, canonical.txHash, {
                            tx,
                            reason: `admin_rejection:${reason}`
                        });
                        if (!result || result.alreadyReversed) {
                            // The canonical row moved under us (settled or
                            // already reversed) — the mirror claim must roll back.
                            throw new Error('WITHDRAWAL_CANONICAL_ALREADY_FINALIZED');
                        }
                        return result;
                    });
                }
            } catch (err) {
                if (err.message === 'WITHDRAWAL_ALREADY_FINALIZED') throw err;
                if (err.message === 'NATIVE_GHS_REVERSAL_REFUSED') {
                    return res.status(409).json({
                        success: false,
                        message: 'The GHS payout could not be reversed safely; nothing was refunded. It stays visible for reconciliation.',
                        data: { withdrawalId, canonicalStatus: canonical.status, evidence: err.detail || null }
                    });
                }
                if (err.message === 'WITHDRAWAL_CANONICAL_ALREADY_FINALIZED') {
                    return res.status(409).json({
                        success: false,
                        message: 'The linked withdrawal transaction was finalized concurrently. Refusing to refund twice — please refresh.'
                    });
                }
                throw err;
            }

            await _notifyRejection(req, { withdrawal, withdrawalId, reason, io, emitBalanceUpdate, refundedAmount: reversed.refundedAmount, refundedCurrency: reversed.refundedCurrency });

            await audit(prisma, {
                actorId: req.user.id, actorName: req.user.username,
                action: 'REJECT_WITHDRAWAL', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
                metadata: {
                    previousStatus: 'PENDING', userId: withdrawal.userId, amount: withdrawal.amount,
                    reason: reason || null, canonicalReference: canonical.txHash,
                    refundedAmount: reversed.refundedAmount
                },
                ipAddress: req.ip,
            });

            return res.status(200).json({
                success: true,
                message: `Withdrawal #${withdrawalId} rejected. Funds refunded through the canonical reversal state machine.`,
                data: {
                    withdrawalId, userId: withdrawal.userId, amount: withdrawal.amount, reason,
                    canonicalReference: canonical.txHash, refundedAmount: reversed.refundedAmount
                }
            });
        }

        // ── LEGACY PATH (no canonical TransactionHistory at all) ───────────
        // Pre-P4 mirror-only rows: the refund draws on the restricted reserve
        // when a deterministic, identity-derived P4 obligation exists
        // (withdrawal:wallet:{id} / withdrawal:smartroute:{id}), otherwise on
        // platform equity. r16c: the previous lookup also matched ANY active
        // `withdrawal:fiat:*` obligation with a startsWith prefix — an
        // arbitrary, unrelated obligation (any user, any payout) could be
        // consumed here. A mirror-only legacy row has NO canonical reference
        // to derive a fiat obligation from, so no fiat obligation is ever
        // guessed for it. Never guess a financial obligation identity.
        await prisma.$transaction(async (tx) => {
            const claimed = await tx.withdrawal.updateMany({
                where: { id: withdrawalId, status: { in: ['PENDING', 'APPROVED'] } },
                data: { status: 'REJECTED' }
            });
            if (claimed.count === 0) {
                throw new Error('WITHDRAWAL_ALREADY_FINALIZED');
            }

            // Refund the balance that was deducted (Phase D-2: unified on availableBalance)
            await tx.user.update({
                where: { id: withdrawal.userId },
                data: { availableBalance: { increment: withdrawal.amount } }
            });

            // §P.4 AUTHORITATIVE LEDGER — rejection refund, same transaction.
            const refundExact = new Prisma.Decimal(_exact(withdrawal.amount));
            // r17 P0: resolve the withdrawal's own obligation through the
            // DURABLE RELATION (sourceEntity='withdrawal' +
            // sourceEntityId=withdrawal.id — the columns every
            // createForPendingWithdrawal call populates), with the
            // identity-derived legacy wallet reference kept as a
            // compatibility alias for pre-sourceEntity rows. The phantom
            // `withdrawal:smartroute:` family (never written by any creation
            // path in the repository's history) is gone, and no
            // prefix/startsWith guessing remains anywhere on this path.
            const activeObligation = await restrictedObligations.findActiveForSource(tx, 'withdrawal', withdrawal.id);
            // A wallet withdrawal reserved the amount less its platform fee;
            // the fee went to revenue at the request. The customer gets the
            // full amount back: the reserve returns what it holds, and the
            // fee comes back out of revenue (equity, the profit bucket, and a
            // reversing profit-log entry), so Azaman never books a fee it
            // returned.
            const reservedExact = activeObligation ? new Prisma.Decimal(activeObligation.amount) : null;
            const feeBackExact = reservedExact && refundExact.gt(reservedExact)
                ? refundExact.minus(reservedExact)
                : new Prisma.Decimal(0);
            const refundPost = await ledger.post(tx, {
                idempotencyKey: `ledger:admin:reject-withdrawal:${withdrawal.id}`,
                entryType: 'WITHDRAWAL',
                description: activeObligation
                    ? 'Withdrawal rejected by admin — reserved funds refunded to customer'
                    : 'Withdrawal rejected by admin — pre-P4 withdrawal refunded from platform equity',
                userId: withdrawal.userId,
                relatedEntity: 'withdrawal',
                relatedEntityId: String(withdrawal.id),
                metadata: {
                    status: 'REJECTED', reason: reason || null, reserved: Boolean(activeObligation),
                    ...(feeBackExact.gt(0) ? { platformFeeRefundedUsdc: feeBackExact.toFixed(8) } : {}),
                },
                lines: activeObligation
                    ? [
                        { account: 'restricted:reserves', debit: (feeBackExact.gt(0) ? reservedExact : refundExact).toFixed(8) },
                        ...(feeBackExact.gt(0) ? [{ account: 'equity:treasury', debit: feeBackExact.toFixed(8) }] : []),
                        { account: `user:${withdrawal.userId}:liability`, credit: refundExact.toFixed(8) },
                    ]
                    : [
                        { account: 'equity:treasury', debit: refundExact.toFixed(8) },
                        { account: `user:${withdrawal.userId}:liability`, credit: refundExact.toFixed(8) },
                    ],
            });
            if (feeBackExact.gt(0)) {
                const bucket = await tx.systemProfitFees.updateMany({
                    where: { id: 1, balance: { gte: feeBackExact } },
                    data: { balance: { decrement: feeBackExact } },
                });
                await tx.adminProfitLog.create({
                    data: {
                        amountUsdc: feeBackExact.negated(),
                        source: 'WITHDRAWAL_FEE',
                        relatedTxId: `wallet_wd_fee_reversal_${withdrawal.id}`,
                    },
                });
                if (bucket.count !== 1) {
                    // The fee already left the profit bucket (swept): the
                    // customer is refunded in full either way; finance
                    // settles the bucket.
                    const { recordReconciliationExceptionLoud } = require('../services/reconciliationExceptionService');
                    await recordReconciliationExceptionLoud(tx, {
                        entityType: 'WITHDRAWAL',
                        entityId: String(withdrawal.id),
                        reference: `wallet_wd_fee_reversal_${withdrawal.id}`,
                        reason: 'PROFIT_BUCKET_SHORT',
                        details: {
                            feeUsdc: feeBackExact.toFixed(8),
                            action: 'A rejected withdrawal returned its platform fee, but the profit bucket no longer held it. Reduce the bucket by this amount when funds allow, then resolve this.',
                        },
                    });
                }
            }
            if (activeObligation) {
                await restrictedObligations.cancelOnReversal(tx, {
                    reference: activeObligation.reference,
                    releaseLedgerTransactionId: refundPost.transaction.id,
                });
            }
        });

        await _notifyRejection(req, { withdrawal, withdrawalId, reason, io, emitBalanceUpdate, refundedAmount: withdrawal.amount });

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'REJECT_WITHDRAWAL', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
            metadata: { previousStatus: 'PENDING', userId: withdrawal.userId, amount: withdrawal.amount, reason: reason || null, path: 'LEGACY_MIRROR_ONLY' },
            ipAddress: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: `Withdrawal #${withdrawalId} rejected. Funds refunded.`,
            data: { withdrawalId, userId: withdrawal.userId, amount: withdrawal.amount, reason }
        });
    } catch (error) {
        // Phase H12: another admin already finalized this row. Return
        // 409 instead of a generic 500 so the FE can refresh and show
        // the new state.
        if (error.message === 'WITHDRAWAL_ALREADY_FINALIZED') {
            return res.status(409).json({
                success: false,
                message: 'Withdrawal was already finalized by another admin (concurrent action).'
            });
        }
        logger.error({ err: error }, '[rejectWithdrawal] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── r16 P0-C helpers ───────────────────────────────────────────────────────

/**
 * Resolve the canonical TransactionHistory row behind a Withdrawal mirror:
 * the durable transactionHistoryId bridge first; if absent, the reconciler's
 * conservative legacy match (WITHDRAWAL_FIAT, amount ±, createdAt window),
 * backfilled onto the bridge. Returns null for mirror-only legacy rows.
 */
/**
 * r17 P0 — drop candidate canonical rows that are durably linked to ANY
 * Withdrawal row via the transactionHistoryId bridge. A linked canonical
 * belongs to that withdrawal's economic identity; the guessed amount±5s
 * fallback may only ever adopt an ORPHAN (pre-bridge legacy) row.
 */
async function _excludeBridgeLinked(prisma, candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    const ids = candidates.map((c) => c.id);
    const linked = await prisma.$queryRawUnsafe(
        'SELECT "transactionHistoryId" FROM "Withdrawal" WHERE "transactionHistoryId" = ANY($1::text[])',
        ids
    );
    const linkedSet = new Set((linked || []).map((r) => r.transactionHistoryId));
    return candidates.filter((c) => !linkedSet.has(c.id));
}

/**
 * The canonical TransactionHistory row for a withdrawal mirror.
 *
 * opts.readOnly: never write. A legacy row with a single orphan candidate is
 * normally ADOPTED here through a durable claim; read-only callers (the
 * review listing) get the candidate back without claiming it. Evaluating
 * eligibility against the candidate is the stricter view (canonical checks
 * only add blockers), so a listing never offers more than resolve allows.
 */
async function _resolveCanonicalWithdrawalTx(prisma, withdrawal, opts = {}) {
    let linkedId = null;
    if (typeof prisma.$queryRawUnsafe === 'function') {
        const rows = await prisma.$queryRawUnsafe(
            'SELECT "transactionHistoryId" FROM "Withdrawal" WHERE "id" = $1 LIMIT 1',
            withdrawal.id
        );
        linkedId = rows?.[0]?.transactionHistoryId || null;
    }

    if (linkedId) {
        const linked = await prisma.transactionHistory.findUnique({ where: { id: linkedId } });
        if (linked) return linked;
        // Dangling bridge — treat as unresolved rather than guessing.
        return null;
    }

    // r17 P0 identity guard: a withdrawal that OWNS its own obligation
    // (sourceEntity='withdrawal', e.g. the wallet reservation path) has its
    // own economic identity. It must NEVER adopt a fiat canonical through
    // the guessed fallback below — that would reverse one withdrawal's
    // canonical reservation while leaving the adopted row's own obligation
    // active (refund/obligation divergence). Its refund economics belong to
    // the durable relation alone.
    const ownObligation = await restrictedObligations.findActiveForSource(prisma, 'withdrawal', withdrawal.id);
    if (ownObligation) {
        return null;
    }

    // Legacy fallback match (mirrors the reconciliation worker's contract):
    // a single WITHDRAWAL_FIAT row for this user, this amount, within ±5s.
    // r17 P0: the guessed match may only adopt a GENUINELY ORPHAN canonical
    // — a TransactionHistory row that is not durably linked to ANY
    // Withdrawal row via the bridge. A linked canonical belongs to another
    // withdrawal's economic identity; adopting it here would reject THIS
    // row while reversing ANOTHER row's reservation (cross-identity
    // hijack). Post-bridge fiat rows are always linked, so this constraint
    // confines adoption to the pre-bridge legacy rows the fallback was
    // built for.
    const txRowsRaw = await prisma.transactionHistory.findMany({
        where: {
            userId: withdrawal.userId,
            type: 'WITHDRAWAL_FIAT',
            amountUsdc: withdrawal.amount,
            createdAt: {
                gte: new Date(withdrawal.createdAt.getTime() - 5_000),
                lte: new Date(withdrawal.createdAt.getTime() + 5_000)
            }
        },
        orderBy: { createdAt: 'desc' },
        take: 10
    });
    const txRows = await _excludeBridgeLinked(prisma, txRowsRaw);

    if (txRows.length === 1) {
        const txRow = txRows[0];
        if (opts.readOnly) return txRow;
        // r18: adopting the orphan is a DURABLE OWNERSHIP CLAIM, not a
        // fire-and-forget backfill. Exactly one concurrent caller can win
        // the unique bridge per canonical; a loser (another mirror claimed
        // the canonical first) never receives the canonical row — it falls
        // through to the mirror-only legacy path instead of reversing
        // another withdrawal's reservation.
        const claim = await withdrawalBridge.claimOrphanCanonical(prisma, withdrawal.id, txRow.id);
        if (!claim.won) {
            logger.warn({
                withdrawalId: withdrawal.id,
                canonicalId: txRow.id,
                owner: claim.owner,
                reason: claim.reason,
            }, '[rejectWithdrawal] orphan canonical claim lost — refusing canonical adoption');
            return null;
        }
        return txRow;
    }
    // Zero or ambiguous — the mirror-only legacy path handles it.
    return null;
}

/**
 * The rejection safety gate: NO admin action may restore spendable balance
 * once provider money may have left Azaman control. Fail-closed checks on
 * the canonical state and every durable dispatch evidence source.
 */
async function _rejectionSafetyGate(prisma, withdrawal, canonical) {
    const reference = canonical.txHash;
    if (!reference) {
        return { safe: false, message: 'The linked transaction has no provider reference — refusing blind rejection. Escalate to reconciliation.', evidence: 'NO_REFERENCE' };
    }
    if (canonical.status === 'COMPLETED') {
        return { safe: false, message: 'The linked withdrawal has SETTLED at the provider — the customer already has the cash. Rejection would double-spend.', evidence: 'SETTLED' };
    }
    if (canonical.status === 'FAILED') {
        return { safe: false, message: 'The linked withdrawal was already reversed/refunded through the canonical state machine.', evidence: 'ALREADY_REVERSED' };
    }
    if (canonical.status !== 'PENDING') {
        return { safe: false, message: `The linked transaction is in non-reversible state ${canonical.status}.`, evidence: String(canonical.status) };
    }

    // Any durable outbound evidence for this reference — the r16
    // DISPATCH_INTENT row (written before ANY provider I/O), the dispatch
    // acceptance observation, or a provider callback — means the cash
    // position is unknown: never auto-refund.
    const outboundEvidence = await prisma.fiatProviderEvent.count({
        where: { relatedReference: reference, direction: 'OUTBOUND' }
    });
    if (outboundEvidence > 0) {
        return { safe: false, message: 'Provider dispatch evidence exists for this payout — cash may be in flight. Rejection is refused; reconcile the payout instead.', evidence: 'DISPATCH_EVIDENCE' };
    }

    // Durable owner evidence (canonical metadata or recovered from the
    // dispatch observation) — the provider owns this payout.
    const ownership = await resolvePayoutOwner(prisma, canonical);
    if (ownership.status === 'CONFLICT') {
        return { safe: false, message: 'Multiple providers hold owner evidence for this payout — parked for operator review. Rejection refused.', evidence: 'OWNERSHIP_CONFLICT' };
    }
    if (ownership.status !== 'UNKNOWN') {
        return { safe: false, message: 'A provider has accepted/owns this payout — rejection would double-spend. Reconcile the payout instead.', evidence: 'OWNER_KNOWN' };
    }

    // Durable reconciliation exceptions (r16b P0-B): an OPEN
    // ReconciliationException attached to this withdrawal or its canonical
    // reference — POST_DISPATCH_BOOKKEEPING_FAILED,
    // POST_DISPATCH_OWNERSHIP_WRITE_FAILED, DISPATCH_IDENTITY_UNKNOWN /
    // _CONTRADICTION, or any other operational failure — means the payout
    // may have reached the provider and the bookkeeping could not prove
    // the state. The payout stays protected for the reconciliation worker;
    // admin rejection must never guess past durable anomaly evidence.
    // Raw SQL — the exception queue is a migration-backed table without a
    // Prisma model (same pattern as the control-plane tables).
    const openExceptions = await prisma.$queryRawUnsafe(
        'SELECT COUNT(*)::int AS n FROM "ReconciliationException" ' +
        'WHERE "status" = \'OPEN\' AND (' +
        '("entityType" = $1 AND "entityId" = $2) OR ' +
        '("entityType" = $3 AND "entityId" = $4))',
        'WITHDRAWAL', String(withdrawal.id),
        'TRANSACTION', String(canonical.txHash || reference)
    );
    if ((openExceptions?.[0]?.n || 0) > 0) {
        return {
            safe: false,
            message: 'An OPEN reconciliation exception is attached to this payout — the cash position may be unproven. Refusing rejection; the reconciliation worker owns recovery.',
            evidence: 'OPEN_RECONCILIATION_EXCEPTION',
        };
    }

    // Canonical PENDING, zero dispatch evidence, unknown owner, no open
    // exceptions: the cash never left — safe to reject through the
    // canonical reversal.
    return { safe: true };
}

async function _notifyRejection(req, { withdrawal, withdrawalId, reason, io, emitBalanceUpdate, refundedAmount, refundedCurrency }) {
    // A native-GHS payout's `amount` is a zero USDC mirror; the figure comes
    // from what was refunded (or amountGhs). With no known figure the notice
    // is worded without one rather than saying 0.
    const figure = withdrawalNoticeFigure(withdrawal, { refundedAmount, refundedCurrency });
    await _getNotificationService(req).sendNotification({
        userId: withdrawal.userId,
        title: 'Withdrawal Rejected',
        body: figure
            ? `Your withdrawal of ${figure} was rejected: ${reason}. Funds have been returned to your wallet.`
            : `Your withdrawal was rejected: ${reason}. Funds have been returned to your wallet.`,
        category: 'GENERAL',
        actionPayload: { action: 'WITHDRAWAL_STATUS', withdrawalId: String(withdrawalId), status: 'REJECTED' }
    });

    if (emitBalanceUpdate) await emitBalanceUpdate(withdrawal.userId);

    if (io) {
        io.to(`user_${withdrawal.userId}`).emit('withdrawal_update', {
            withdrawalId,
            status: 'REJECTED',
            reason,
            message: 'Your withdrawal was rejected. Funds returned.'
        });
    }
}

/**
 * 19. SYSTEM HEALTH
 *     GET /api/admin/system-health
 *     Returns all 4 system pool balances + operational status.
 */
exports.getSystemHealth = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const fiatPoolMode = await require('../src/services/fiatLiquidityActivationService').readModeAndPool(prisma);
        const [masterCrypto, hotWallet, fiatPool, profitFees, settings, recentTrades, recentDeposits] = await Promise.all([
            prisma.systemMasterCrypto.findUnique({ where: { id: 1 } }).catch(() => null),
            prisma.systemHotWallet.findUnique({ where: { id: 1 } }).catch(() => null),
            prisma.systemFiatPool.findUnique({ where: { id: 1 } }).catch(() => null),
            prisma.systemProfitFees.findUnique({ where: { id: 1 } }).catch(() => null),
            prisma.globalSettings.findUnique({ where: { id: 1 } }),
            // Last 5 completed trades (to verify engine is running)
            prisma.trade.findMany({
                where: { status: 'COMPLETED' },
                orderBy: { completedAt: 'desc' },
                take: 5,
                select: { id: true, completedAt: true, amountFiat: true }
            }),
            // Last 5 deposits
            prisma.transactionHistory.findMany({
                where: { type: { in: ['DEPOSIT_FIAT', 'DEPOSIT_CRYPTO'] }, status: 'COMPLETED' },
                orderBy: { createdAt: 'desc' },
                take: 5,
                select: { id: true, type: true, amountUsdc: true, createdAt: true }
            })
        ]);

        const lastTradeTime = recentTrades[0]?.completedAt || null;
        const lastDepositTime = recentDeposits[0]?.createdAt || null;

        return res.status(200).json({
            success: true,
            data: {
                ...(require('../src/observability/operations').enabled && { operationsAvailable: true }),
                ...(process.env.LOCAL_TRACE_SUMMARY === '1' && { traceSummaryAvailable: true }),
                pools: (() => {
                    // §P.5-D UNIT DISCIPLINE: once the GHS authority is latched,
                    // SystemFiatPool is a GHS projection. Adding it to a USDC total
                    // would silently mix units, so it is reported separately and
                    // excluded from the USDC total.
                    const mode = fiatPoolMode;
                    // The USDC contribution comes from the SAME snapshot as the
                    // displayed value. A separately fetched SystemFiatPool could
                    // already hold GHS if activation committed in between, and
                    // adding that to a USDC total is a mixed-unit lie.
                    const fiatPoolInUsdc = mode.active ? 0 : (Number(mode.balance) || 0);
                    return {
                        masterCrypto: masterCrypto?.balance || 0,
                        hotWallet: hotWallet?.balance || 0,
                        fiatPool: mode.balance,
                        fiatPoolUnit: mode.currency,
                        fiatPoolRegime: mode.active ? 'GHS_AUTHORITY' : 'LEGACY_USDC_POOL',
                        profitFees: profitFees?.balance || 0,
                        totalSystemValue: (Number(masterCrypto?.balance) || 0) + (Number(hotWallet?.balance) || 0)
                            + fiatPoolInUsdc + (Number(profitFees?.balance) || 0),
                        totalSystemValueUnit: 'USDC',
                        fiatPoolExcludedFromUsdcTotal: mode.active,
                    };
                })(),

                oracle: {
                    liveUsdToGhs: settings?.liveUsdToGhs || 0,
                    liveRetailRate: settings?.liveRetailRate || 0,
                    liveCorporateRate: settings?.liveCorporateRate || 0,
                    rateSource: settings?.liveRateSource || 'UNKNOWN',
                    lastRateSync: settings?.lastRateSync || null,
                    // Truthful rate provenance (issue #271 / PR 271B)
                    lastExternalSync: settings?.lastExternalSync || null,
                    lastAdminSetAt: settings?.lastAdminSetAt || null,
                    lastEchoAt: settings?.lastEchoAt || null
                },

                engine: {
                    status: 'ONLINE',
                    lastTradeCompleted: lastTradeTime,
                    lastDeposit: lastDepositTime,
                    uptime: _formatUptime(process.uptime()),
                    memoryUsage: `${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)} MB`,
                    nodeVersion: process.version
                },

                recentActivity: {
                    trades: recentTrades,
                    deposits: recentDeposits
                },

                timestamp: new Date().toISOString()
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[getSystemHealth] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// =============================================================================
// PHASE Q8 — AUTONOMOUS PAYOUT ENDPOINTS
// =============================================================================

/**
 * POST /api/admin/payouts/batch-process
 * Manual trigger for the payout batch worker.
 * Body: { force?: boolean }
 * - force=true: processes even if autoPayoutEnabled is false
 */
exports.batchProcessPayouts = async (req, res) => {
    try {
        const payoutBatchWorker = req.app.get('payoutBatchWorker');
        if (!payoutBatchWorker) {
            return res.status(503).json({
                success: false,
                message: 'Payout batch worker is not initialized.'
            });
        }

        const { force } = req.body || {};
        const result = await payoutBatchWorker.processNow({ force: !!force });

        return res.status(200).json({
            success: result.success !== false,
            ...result
        });
    } catch (error) {
        logger.error({ err: error }, '[batchProcessPayouts] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/admin/payouts/settings
 * Returns the current auto-payout configuration from GlobalSettings.
 */
exports.getPayoutSettings = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        if (!settings) {
            return res.status(404).json({ success: false, message: 'GlobalSettings not found.' });
        }

        // ONE snapshot: a concurrent activation must never make the admin UI
        // show a GHS projection under a USDC label (or the reverse).
        const fiatPoolView = await require('../src/services/fiatLiquidityActivationService').readModeAndPool(prisma);
        const fiatPool = { balance: fiatPoolView.balance };
        const fiatPoolMode = fiatPoolView;
        const fiatPoolUnit = fiatPoolView.currency;
        const fiatPoolAlertThreshold = fiatPoolUnit === 'GHS'
            ? new Prisma.Decimal(require('../services/finance.service').FIAT_POOL_ALERT_THRESH)
                .times(new Prisma.Decimal(String(settings?.liveRetailRate || 0)))
                .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
            : new Prisma.Decimal(require('../services/finance.service').FIAT_POOL_ALERT_THRESH);

        return res.status(200).json({
            success: true,
            settings: {
                autoPayoutEnabled: settings.autoPayoutEnabled,
                autoPayoutThresholdUsdc: settings.autoPayoutThresholdUsdc,
                autoPayoutMaxAmountUsdc: settings.autoPayoutMaxAmountUsdc,
                autoPayoutIntervalMs: settings.autoPayoutIntervalMs
            },
            pool: {
                balance: fiatPool ? fiatPool.balance : 0,
                // §P.5-D: this column is a GHS projection once the authority is
                // latched; the unit is stated rather than assumed.
                currency: fiatPoolUnit,
                // The floor is stated IN THE POOL'S UNIT: a GHS projection is
                // never compared with (or published beside) a 5000 USDC floor.
                alertThreshold: fiatPoolAlertThreshold,
                alertThresholdUsdc: 5000,
                alertThresholdCurrency: fiatPoolUnit,
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[getPayoutSettings] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * PUT /api/admin/payouts/settings
 * Updates the auto-payout configuration.
 * Body: { autoPayoutEnabled?, autoPayoutThresholdUsdc?, autoPayoutMaxAmountUsdc?, autoPayoutIntervalMs? }
 */
exports.updatePayoutSettings = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const {
            autoPayoutEnabled,
            autoPayoutThresholdUsdc,
            autoPayoutMaxAmountUsdc,
            autoPayoutIntervalMs
        } = req.body;

        const updateData = {};

        if (typeof autoPayoutEnabled === 'boolean') {
            updateData.autoPayoutEnabled = autoPayoutEnabled;
        }
        if (autoPayoutThresholdUsdc != null) {
            const val = parseFloat(autoPayoutThresholdUsdc);
            if (isNaN(val) || val < 0) {
                return res.status(400).json({ success: false, message: 'autoPayoutThresholdUsdc must be >= 0.' });
            }
            updateData.autoPayoutThresholdUsdc = val;
        }
        if (autoPayoutMaxAmountUsdc != null) {
            const val = parseFloat(autoPayoutMaxAmountUsdc);
            if (isNaN(val) || val < 0) {
                return res.status(400).json({ success: false, message: 'autoPayoutMaxAmountUsdc must be >= 0.' });
            }
            updateData.autoPayoutMaxAmountUsdc = val;
        }
        if (autoPayoutIntervalMs != null) {
            const val = parseInt(autoPayoutIntervalMs, 10);
            if (isNaN(val) || val < 10000) {
                return res.status(400).json({ success: false, message: 'autoPayoutIntervalMs must be >= 10000 (10 seconds).' });
            }
            updateData.autoPayoutIntervalMs = val;
        }

        if (Object.keys(updateData).length === 0) {
            return res.status(400).json({ success: false, message: 'No valid fields to update.' });
        }

        const updated = await prisma.globalSettings.update({
            where: { id: 1 },
            data: updateData
        });

        logger.info(`[updatePayoutSettings] admin ${req.user.id} updated:`, JSON.stringify(updateData));

        return res.status(200).json({
            success: true,
            message: 'Payout settings updated.',
            settings: {
                autoPayoutEnabled: updated.autoPayoutEnabled,
                autoPayoutThresholdUsdc: updated.autoPayoutThresholdUsdc,
                autoPayoutMaxAmountUsdc: updated.autoPayoutMaxAmountUsdc,
                autoPayoutIntervalMs: updated.autoPayoutIntervalMs
            }
        });
    } catch (error) {
        logger.error({ err: error }, '[updatePayoutSettings] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/admin/payouts/needs-review
 * Returns withdrawals flagged as NEEDS_MANUAL_REVIEW.
 * Supports cursor pagination.
 */
// ── OPERATOR DISPLAY PROJECTION ─────────────────────────────────────────────
// A legacy BANK withdrawal row can store a FULL account number in `destination`
// (masking was added later; old rows were never rewritten). Both operator read
// paths return the stored Withdrawal object, so without a projection the queue
// hands the review client a complete account number. This is a DISPLAY
// projection: it never touches the row, the beneficiary, dispatch, the provider
// or reconciliation — only what an operator is shown.
const ACCOUNT_MASK_VISIBLE_DIGITS = 4;

function maskBankDestinationForDisplay(value) {
    if (value === null || value === undefined) return null;
    const raw = String(value).trim();
    if (raw === '') return null;
    // Already masked: preserve the existing representation rather than
    // degrading it (re-masking "*********0123" would shorten its shield).
    if (raw.includes('*')) return raw;
    const digits = raw.replace(/\D/g, '');
    if (!digits) return null; // nothing displayable, and nothing to guess at
    if (digits.length <= ACCOUNT_MASK_VISIBLE_DIGITS) return `****${digits}`;
    const visible = digits.slice(-ACCOUNT_MASK_VISIBLE_DIGITS);
    const hidden = Math.min(12, digits.length - ACCOUNT_MASK_VISIBLE_DIGITS);
    return `${'*'.repeat(hidden)}${visible}`;
}

/**
 * Returns the withdrawal safe for an operator response. BANK destinations are
 * masked; every other payout type (MoMo, crypto) is passed through untouched so
 * a wallet address or phone number is never mangled into a bank mask.
 */
function projectWithdrawalForOperator(withdrawal) {
    if (!withdrawal) return withdrawal;
    const isBank = String(withdrawal.payoutMethod || '').toUpperCase() === 'BANK';
    if (!isBank) return { ...withdrawal };
    return { ...withdrawal, destination: maskBankDestinationForDisplay(withdrawal.destination) };
}

exports.getNeedsManualReview = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const queryHasNoPaginationParams =
            req.query.cursor == null &&
            req.query.limit == null &&
            req.query.page == null;
        if (queryHasNoPaginationParams) req.query.limit = '50';

        const { take, cursor, mode, page, skip } = parsePagination(req.query);

        const where = { status: 'NEEDS_MANUAL_REVIEW' };
        const findArgs = {
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            include: {
                user: {
                    select: {
                        id: true,
                        username: true,
                        email: true,
                        kycStatus: true,
                        banStatus: true,
                        tradesCompleted: true,
                        phoneNumber: true
                    }
                }
            }
        };
        if (cursor) {
            findArgs.cursor = { id: parseInt(cursor, 10) };
            findArgs.skip = 1;
        } else if (skip > 0) {
            findArgs.skip = skip;
        }

        const wantsTotal = mode === 'offset' && page === 1;
        const [fetched, total] = await Promise.all([
            prisma.withdrawal.findMany(findArgs),
            wantsTotal ? prisma.withdrawal.count({ where }) : Promise.resolve(undefined)
        ]);
        const { rows: withdrawals, more } = splitProbe(fetched, take);

        const envelope = buildPageEnvelope(withdrawals, take, mode, page, total, { more });

        // P0 (NEEDS_MANUAL_REVIEW dead-end): attach the durable parking
        // evidence (reason + phase) so the operator can see WHY the row is
        // parked and which resolution actions are backend-provable. Rows
        // parked before the fail-closed evidence fix carry no phase — the
        // backend then only ever proves ESCALATE for them.
        //
        // The options come from _reviewEligibility, the same rule the resolve
        // endpoint enforces, so the listing offers exactly what resolve would
        // accept for each row at the time of reading. Resolve re-checks on
        // the primary, so a stale listing can never move money.
        const parkingEvidence = await _manualReviewParkingEvidence(prisma, withdrawals);
        const eligibilityById = await _reviewEligibilityForListing(prisma, withdrawals);
        for (const w of withdrawals) {
            const evidence = parkingEvidence.get(w.id) || { reasons: [] };
            const eligibility = eligibilityById.get(w.id);
            w.manualReview = {
                ...evidence,
                resolutionOptions: eligibility ? eligibility.resolutionOptions : ['ESCALATE'],
                blockers: eligibility ? [...eligibility.blockers, ...eligibility.resumeBlockers] : [],
            };
        }
        const projected = withdrawals.map(projectWithdrawalForOperator);

        return res.status(200).json({
            success: true,
            withdrawals: projected,
            count: withdrawals.length,
            pagination: envelope
        });
    } catch (error) {
        logger.error({ err: error }, '[getNeedsManualReview] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Admin-side canonical reversal, rail-aware.
 *
 * A native-GHS payout is NOT a USDC withdrawal: its canonical row carries
 * amountUsdc 0 and the real money in amountGhs, so the legacy USDC reversal
 * would mark the payout FAILED while refunding nothing — the customer's GHS
 * stays debited and the operator sees a "refunded" payout. The GHS authority
 * refunds the exact GHS and is atomic across the liability, any USDC shortfall
 * funding, the conversion posting and the reservation.
 *
 * The GHS reversal only accepts a payout it can still claim (PENDING /
 * DISPATCHING). Admin states (APPROVED, NEEDS_MANUAL_REVIEW) are moved to
 * PENDING as the claim and put back if the reversal refuses, so a refusal can
 * never destroy the row's state.
 */
async function _reverseCanonicalForAdmin(prisma, { canonical, withdrawalId, reason }) {
    if (canonical.settlementCurrency !== 'GHS_NATIVE') {
        return { nativeGhs: false };
    }
    const mirror = await prisma.withdrawal.findFirst({
        where: { id: withdrawalId },
        select: { status: true },
    });
    // §P1-1: the observed admin/review state is the state the reversal is
    // allowed to claim. There is no separate claim and therefore no
    // compensation to get wrong: success, refusal and failure are all decided
    // inside the reversal's single transaction, and a refusal mutates nothing.
    const observed = mirror?.status ? String(mirror.status) : null;
    const result = await nativeGhsWithdrawalService.reverseNativeGhsWithdrawal(prisma, {
        reference: canonical.txHash,
        reason,
        allowedMirrorStatuses: observed ? [observed] : [],
    });
    if (!result || result.reversed !== true) {
        // One message for every refusal reason: the caller (and the operator)
        // need "nothing was refunded", not a taxonomy. The specific reason
        // travels in `code` and in the evidence payload.
        const err = new Error('NATIVE_GHS_REVERSAL_REFUSED');
        err.code = result?.reason || 'NATIVE_GHS_REVERSAL_REFUSED';
        err.detail = result || null;
        throw err;
    }
    return {
        nativeGhs: true,
        alreadyReversed: false,
        refundedAmount: Number(result.amountGhs),
        refundedCurrency: 'GHS',
        amountGhs: result.amountGhs,
    };
}

// =============================================================================
// NEEDS_MANUAL_REVIEW RESOLUTION (P0 dead-end fix, 2026-10-08)
// =============================================================================
// Parking was durable but had NO exit: no admin action accepted the status,
// no worker scanned it, and the parking reason was not durably recorded for
// most sites — the operator could not even prove whether provider dispatch
// had occurred. This module gives every parked row a deterministic,
// backend-proven resolution:
//   RESUME   — provably-undispatched rows re-enter the payout pipeline.
//   REJECT   — provably-undispatched rows are refunded through the SAME
//              canonical reversal state machine as admin rejection.
//   ESCALATE — rows where the provider may have paid are handed, durably,
//              to the withdrawalReconciliationWorker (the repository's
//              existing reconciliation authority), which resolves them from
//              provider truth or parks them visibly. NEVER refunded here.
// The operator NEVER asserts the cash position: the backend derives
// eligibility from durable evidence (parking phase, canonical state,
// dispatch evidence, payout ownership, the exception queue) and refuses
// fail-closed.

// Parking reasons that PROVE the provider never paid this payout:
// PRE_DISPATCH parks happen before the PENDING/APPROVED → PROCESSING claim
// (no provider I/O has run at all); DISBURSEMENT_DISPATCH_FAILED parks
// happen after the claim but the adapter PROVABLY never invoked the provider
// or the provider explicitly refused (NOT_DISPATCHED / DEFINITIVE_REJECTION).
const REVIEW_SAFE_PARKING_REASONS = new Set([
    'AMOUNT_EXCEEDS_THRESHOLD',
    'ORPHAN_ADOPTION_CLAIM_LOST',
    'AMBIGUOUS_TRANSACTION_REFERENCE',
    'MISSING_TRANSACTION_REFERENCE',
    'MISSING_RECIPIENT_PHONE',
    'AUTHORITY_HEADROOM_BELOW_THRESHOLD',
    'INSUFFICIENT_POOL_LIQUIDITY',
    'DISBURSEMENT_DISPATCH_FAILED',
    // §6: the saved payee no longer matches the destination confirmed at
    // acceptance. The check runs BEFORE the dispatch claim, so the provider
    // was provably never called — RESUME/REJECT are both provable.
    'BANK_DESTINATION_CHANGED'
]);

// Anomaly reasons where the provider MAY have paid and the external outcome
// is unknowable from inside the system. These rows may ONLY be escalated —
// an admin refund/re-dispatch would double-spend or double-pay.
const REVIEW_UNKNOWABLE_REASONS = new Set([
    'DISPATCH_IDENTITY_UNKNOWN',
    'DISPATCH_IDENTITY_CONTRADICTION',
    'POST_DISPATCH_BOOKKEEPING_FAILED',
    'POST_DISPATCH_OWNERSHIP_WRITE_FAILED',
    'DISPATCHED_OWNERSHIP_NOT_DURABLE',
    'PAYOUT_OWNERSHIP_CONFLICT',
    'SETTLEMENT_EVIDENCE_REJECTED',
    'PROVIDER_STATUS_UNAVAILABLE',
    'PROVIDER_REFERENCE_NOT_FOUND',
    'SMART_ROUTE_DISPATCH_INTENT_FAILED'
]);

const REVIEW_SAFE_PHASES = new Set(['PRE_DISPATCH', 'DISPATCH_FAILED_PROVEN']);

/**
 * Open WITHDRAWAL-entity exception rows for a set of withdrawal ids,
 * bucketed for the review listing. Raw SQL — the exception queue is a
 * migration-backed table without a Prisma model.
 */
/**
 * Allowlist for the post-dispatch bookkeeping steps an operator may see. Any
 * value that is not a known step name is dropped rather than echoed: the
 * projection must never become a channel for raw error text.
 */
const BOOKKEEPING_STEPS = new Set(['PARK_METADATA', 'PROVIDER_EVENT', 'OWNERSHIP', 'IN_TRANSIT']);

function _allowlistedBookkeepingSteps(value) {
    if (!Array.isArray(value)) return [];
    return value
        .map((step) => String(step))
        .filter((step) => BOOKKEEPING_STEPS.has(step));
}

async function _manualReviewParkingEvidence(prisma, withdrawals) {
    const evidence = new Map();
    const rows = Array.isArray(withdrawals) ? withdrawals : [];
    if (rows.length === 0) return evidence;

    // §P1-2 EVIDENCE MUST NAME THIS PAYOUT. ReconciliationException.entityId is
    // a bare string with no foreign key, so rows survive the payout they were
    // written for, and a re-provisioned database can hand a fresh withdrawal an
    // id an old row already names. Grouping by entityId alone therefore showed
    // one payout's exception reason and resolution options on another's review
    // card. The canonical reference is the durable identity, so evidence is
    // matched on it.
    const txIds = rows.map((w) => w.transactionHistoryId).filter((v) => v !== null && v !== undefined);
    const referenceByWithdrawal = new Map();
    if (txIds.length > 0) {
        const txs = await prisma.transactionHistory.findMany({
            where: { id: { in: txIds } },
            select: { id: true, txHash: true },
        });
        const refByTxId = new Map((txs || []).map((t) => [t.id, t.txHash || null]));
        for (const w of rows) {
            referenceByWithdrawal.set(w.id, refByTxId.get(w.transactionHistoryId) || null);
        }
    }

    const raw = await prisma.$queryRawUnsafe(
        'SELECT "entityId", "reason", "reference", "details", "firstSeenAt", "lastSeenAt" FROM "ReconciliationException" ' +
        'WHERE "status" = \'OPEN\' AND "entityType" = $1 AND "entityId" = ANY($2::text[]) ' +
        'ORDER BY "lastSeenAt" DESC',
        'WITHDRAWAL', rows.map((w) => String(w.id))
    );

    for (const row of raw || []) {
        const id = Number(row.entityId);
        const expectedReference = referenceByWithdrawal.get(id) || null;
        const rowReference = row.reference ? String(row.reference) : null;
        if (expectedReference) {
            // The payout's identity is known: only evidence naming it describes
            // it. A null-reference row cannot be shown to belong here.
            if (rowReference !== expectedReference) continue;
        } else if (rowReference) {
            // No canonical reference of our own, but the evidence names one:
            // it belongs to some other payout, provably not this one.
            continue;
        }
        const entry = evidence.get(id) || { reasons: [] };
        const projected = {
            reason: String(row.reason),
            phase: row.details?.phase || null,
            reference: rowReference,
            firstSeenAt: row.firstSeenAt,
            lastSeenAt: row.lastSeenAt
        };
        // §1 OPERATOR VISIBILITY. A bookkeeping failure after a transfer POST is
        // only useful to an operator if they can see WHICH steps landed. Read-only
        // projection: allowlisted step names and a decision only. Raw database
        // errors, SQL, payloads, account numbers and beneficiary data stay in the
        // durable row and are never sent to the review client.
        if (String(row.reason) === 'PARK_BOOKKEEPING_INCOMPLETE') {
            const detail = row.details || {};
            projected.failedSteps = _allowlistedBookkeepingSteps(detail.failedSteps);
            projected.recordedSteps = _allowlistedBookkeepingSteps(detail.recordedSteps);
            projected.decision = typeof detail.decision === 'string' ? detail.decision.slice(0, 40) : null;
        }
        entry.reasons.push(projected);
        evidence.set(id, entry);
    }
    return evidence;
}

/**
 * The actions resolveManualReview accepts, given an eligibility verdict.
 * ESCALATE is always available; REJECT needs positive proof the provider
 * never dispatched (mayMove); RESUME additionally needs a real redispatch
 * path. This is the ONE place the rule lives: resolve gates on it and the
 * review listing reports it.
 */
function _resolutionOptionsFor({ mayMove, resumeBlocked }) {
    if (!mayMove) return ['ESCALATE'];
    return resumeBlocked ? ['REJECT', 'ESCALATE'] : ['RESUME', 'REJECT', 'ESCALATE'];
}

// How many rows' eligibility the listing evaluates at once. Each row is a
// handful of reads; a bound keeps one listing from taking the whole pool.
const REVIEW_LISTING_ELIGIBILITY_CONCURRENCY = 5;

/**
 * Eligibility for every row on a review-listing page, keyed by withdrawal id.
 * A row whose eligibility cannot be read is left out, so the listing falls
 * back to ESCALATE for it (fail closed) instead of failing the whole page.
 */
async function _reviewEligibilityForListing(prisma, withdrawals) {
    const out = new Map();
    const rows = Array.isArray(withdrawals) ? withdrawals : [];
    let next = 0;
    async function worker() {
        while (next < rows.length) {
            const w = rows[next++];
            try {
                const canonical = await _resolveCanonicalWithdrawalTx(prisma, w, { readOnly: true });
                out.set(w.id, await _reviewEligibility(prisma, w, canonical));
            } catch (err) {
                logger.warn({ err, withdrawalId: w.id }, '[getNeedsManualReview] eligibility unavailable; offering ESCALATE only');
            }
        }
    }
    const workers = Array.from({ length: Math.min(REVIEW_LISTING_ELIGIBILITY_CONCURRENCY, rows.length) }, worker);
    await Promise.all(workers);
    return out;
}

/**
 * Backend-enforced eligibility for NEEDS_MANUAL_REVIEW resolution.
 * mayMove (RESUME/REJECT) requires POSITIVE proof that the provider never
 * dispatched: a durable safe-phase parking record, zero unknowable-class
 * anomalies, zero canonical-entity anomalies, zero outbound dispatch
 * evidence, unknown payout ownership, and a PENDING canonical (when a
 * canonical exists). Everything else fails closed to ESCALATE.
 */
async function _reviewEligibility(prisma, withdrawal, canonical) {
    const blockers = [];

    // IDENTITY SCOPING. entityId is a bare string with no foreign key, and the
    // queue is raw SQL: rows survive row deletes, and a reprovisioned or
    // swept database can hand a fresh withdrawal a numeric id that an older
    // row already names. Binding another payout's anomaly to THIS withdrawal
    // would either block a provably-safe reversal or, worse, present the wrong
    // evidence to an operator. So when the payout's durable reference is known,
    // only rows naming that reference (or naming none, which is the legacy
    // shape) may describe it.
    const canonicalReference = canonical?.txHash ? String(canonical.txHash) : null;
    const withdrawalExceptions = await prisma.$queryRawUnsafe(
        'SELECT "reason", "reference", "details", "lastSeenAt" FROM "ReconciliationException" ' +
        'WHERE "status" = \'OPEN\' AND "entityType" = $1 AND "entityId" = $2 ' +
        'AND ($3::text IS NULL OR "reference" IS NULL OR "reference" = $3) ' +
        'ORDER BY "lastSeenAt" DESC',
        'WITHDRAWAL', String(withdrawal.id), canonicalReference
    );

    const safeReasons = [];
    for (const row of withdrawalExceptions || []) {
        const reason = String(row.reason || '');
        const phase = row.details?.phase || null;
        if (REVIEW_UNKNOWABLE_REASONS.has(reason)) {
            blockers.push(`Durable anomaly ${reason} means the provider may have been paid.`);
        } else if (REVIEW_SAFE_PARKING_REASONS.has(reason) && REVIEW_SAFE_PHASES.has(phase)) {
            safeReasons.push({ reason, phase, reference: row.reference || null, lastSeenAt: row.lastSeenAt });
        } else if (REVIEW_SAFE_PARKING_REASONS.has(reason)) {
            blockers.push(`Parking record ${reason} carries no provable phase — treated as legacy/unknown.`);
        } else {
            blockers.push(`Unrecognized OPEN anomaly ${reason} is attached to this withdrawal.`);
        }
    }
    if (safeReasons.length === 0) {
        blockers.push('No durable provably-not-dispatched parking record exists for this withdrawal.');
    }

    if (canonical?.txHash) {
        const txAnomalies = await prisma.$queryRawUnsafe(
            'SELECT "reason" FROM "ReconciliationException" ' +
            'WHERE "status" = \'OPEN\' AND "entityType" = $1 AND "entityId" = $2',
            'TRANSACTION', String(canonical.txHash)
        );
        for (const row of txAnomalies || []) {
            blockers.push(`OPEN anomaly ${row.reason} is attached to the canonical transaction.`);
        }

        if (canonical.status !== 'PENDING') {
            blockers.push(`Canonical transaction status is ${canonical.status}, not PENDING.`);
        }

        const outboundEvidence = await prisma.fiatProviderEvent.count({
            where: { relatedReference: canonical.txHash, direction: 'OUTBOUND' }
        });
        if (outboundEvidence > 0) {
            blockers.push('Provider dispatch evidence exists for this payout — the cash position is not provably undispatched.');
        }

        const ownership = await resolvePayoutOwner(prisma, canonical);
        if (ownership.status === 'CONFLICT') {
            blockers.push('Multiple providers hold owner evidence for this payout.');
        } else if (ownership.status !== 'UNKNOWN') {
            blockers.push('A provider has accepted/owns this payout — a refund would double-spend.');
        }
    }

    // §P1-1 A RESUME NEEDS A DISPATCHER. Setting NEEDS_MANUAL_REVIEW back to
    // PENDING only re-enters a pipeline that actually selects the row. Two cases
    // have no such consumer:
    //   - native-GHS rows: the fiat batch worker deliberately excludes them
    //     (their amount is a zero-valued USDC mirror), and native GHS is
    //     dispatched inline at acceptance, so nothing re-runs that gate. RESUME
    //     would leave the customer's money reserved forever while the operator
    //     was told the payout "resumed".
    //   - BANK_DESTINATION_CHANGED: the saved payee no longer matches the
    //     destination accepted with the quote. Re-running dispatch against the
    //     NEW payee would silently redirect an accepted payout to an account the
    //     customer never confirmed, and re-running it against the OLD details is
    //     impossible (that is what changed). Neither is a redispatch path.
    // Until a customer-confirmed destination-reconfirmation flow exists, these
    // are rejected/reversed, never resumed.
    const resumeBlockers = [];
    const isNativeGhs = String(withdrawal.settlementCurrency || '') === 'GHS_NATIVE';
    const destinationChanged = safeReasons.some((r) => r.reason === 'BANK_DESTINATION_CHANGED')
        || (withdrawalExceptions || []).some((r) => String(r.reason) === 'BANK_DESTINATION_CHANGED');
    if (isNativeGhs) {
        resumeBlockers.push('No dispatcher claims native-GHS withdrawals: a resume would re-enter a pipeline that never selects this row.');
    }
    if (destinationChanged) {
        resumeBlockers.push('The accepted destination changed. Re-dispatching would pay an account the customer never confirmed; reject and let the customer create a new withdrawal against the re-validated payee.');
    }

    const mayMove = blockers.length === 0;
    const resumeBlocked = resumeBlockers.length > 0;
    return {
        mayMove,
        blockers,
        safeReasons,
        resumeBlocked,
        resumeBlockers,
        // Previously REJECT was listed whenever RESUME was not, including
        // when mayMove was false and resolve refuses REJECT.
        resolutionOptions: _resolutionOptionsFor({ mayMove, resumeBlocked }),
        canonicalReference: canonical?.txHash || null,
        canonicalStatus: canonical ? canonical.status : null
    };
}

/**
 * POST /api/admin/withdrawals/:id/resolve-review
 * Body: { action: 'RESUME' | 'REJECT' | 'ESCALATE', reason }
 *
 * Deterministic, single-winner resolution of a parked withdrawal. All
 * mirror transitions are CAS claims from NEEDS_MANUAL_REVIEW; the REJECT
 * refund runs through the SAME canonical reversal state machine as admin
 * rejection (single economic winner vs. callbacks/reconcilers); ESCALATE
 * performs an atomic status claim + durable handoff exception so the
 * reconciliation worker owns the row afterwards.
 */
exports.resolveManualReview = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');

    try {
        const withdrawalId = parseInt(req.params.id);
        const action = String(req.body?.action || '').trim().toUpperCase();
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

        if (!withdrawalId || Number.isNaN(withdrawalId)) {
            return res.status(400).json({ success: false, message: 'Invalid withdrawal ID.' });
        }
        if (!['RESUME', 'REJECT', 'ESCALATE'].includes(action)) {
            return res.status(400).json({ success: false, message: 'action must be RESUME, REJECT or ESCALATE.' });
        }
        if (reason.length < 3 || reason.length > 500) {
            return res.status(400).json({ success: false, message: 'A resolution reason between 3 and 500 characters is required.' });
        }

        const withdrawal = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
        if (!withdrawal) return res.status(404).json({ success: false, message: 'Withdrawal not found.' });
        if (withdrawal.status !== 'NEEDS_MANUAL_REVIEW') {
            return res.status(409).json({
                success: false,
                message: `Withdrawal #${withdrawalId} is ${withdrawal.status}, not NEEDS_MANUAL_REVIEW — this endpoint only resolves parked rows.`
            });
        }

        const canonical = await _resolveCanonicalWithdrawalTx(prisma, withdrawal);
        const eligibility = await _reviewEligibility(prisma, withdrawal, canonical);

        // The gate is the same option list the review listing reports, so the
        // listing and this endpoint cannot disagree about what is allowed.
        const actionAllowed = eligibility.resolutionOptions.includes(action);
        if (!actionAllowed && !eligibility.mayMove) {
            return res.status(409).json({
                success: false,
                message: 'Resolution is refused: the backend cannot prove the provider never dispatched this payout. Escalate to the reconciliation authority instead.',
                data: { withdrawalId, blockers: eligibility.blockers, availableActions: eligibility.resolutionOptions }
            });
        }

        // §P1-1 RESUME is only honest where a real redispatch path exists.
        if (!actionAllowed) {
            return res.status(409).json({
                success: false,
                code: 'RESUME_NOT_AVAILABLE',
                message: 'Resuming is not available for this payout. Reject it to restore the customer\'s funds through the canonical reversal, and the customer can create a new withdrawal once the destination is confirmed.',
                data: {
                    withdrawalId,
                    blockers: eligibility.resumeBlockers,
                    availableActions: eligibility.resolutionOptions
                }
            });
        }

        // ── RESUME: provably-undispatched row re-enters the payout pipeline.
        // The worker re-runs every eligibility gate on its next tick and
        // re-parks (with fresh durable evidence) if a gate still refuses —
        // a deterministic loop an operator can see, never a silent strand.
        if (action === 'RESUME') {
            const resumed = await prisma.withdrawal.updateMany({
                where: { id: withdrawalId, status: 'NEEDS_MANUAL_REVIEW' },
                data: { status: 'PENDING' }
            });
            if (resumed.count === 0) {
                return res.status(409).json({ success: false, message: 'Withdrawal was resolved concurrently — refresh to see its final state.' });
            }

            await _getNotificationService(req).sendNotification({
                userId: withdrawal.userId,
                title: 'Withdrawal Review Completed',
                body: 'Your withdrawal has cleared review and is being processed again.',
                category: 'GENERAL'
            }).catch(() => {});

            await audit(prisma, {
                actorId: req.user.id, actorName: req.user.username,
                action: 'RESOLVE_MANUAL_REVIEW_RESUME', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
                metadata: {
                    previousStatus: 'NEEDS_MANUAL_REVIEW', userId: withdrawal.userId, amount: withdrawal.amount,
                    reason, safeReasons: eligibility.safeReasons
                },
                ipAddress: req.ip
            });

            return res.status(200).json({
                success: true,
                message: `Withdrawal #${withdrawalId} resumed into the payout pipeline.`,
                data: { withdrawalId, status: 'PENDING', reason }
            });
        }

        // ── ESCALATE: atomic status claim + durable handoff record. The
        // reconciliation worker (which scans PROCESSING rows) now owns the
        // row: it resolves from provider truth — owner-only polling, r20
        // evidence binding, terminal CAS claims — or parks it durably and
        // visibly when the outcome is unknowable. No money moves here.
        if (action === 'ESCALATE') {
            await prisma.$transaction(async (tx) => {
                const claimed = await tx.withdrawal.updateMany({
                    where: { id: withdrawalId, status: 'NEEDS_MANUAL_REVIEW' },
                    data: { status: 'PROCESSING' }
                });
                if (claimed.count === 0) {
                    throw new Error('WITHDRAWAL_ALREADY_FINALIZED');
                }
                await recordReconciliationException(tx, {
                    entityType: 'WITHDRAWAL',
                    entityId: String(withdrawalId),
                    reference: eligibility.canonicalReference,
                    reason: 'MANUAL_REVIEW_ESCALATED_TO_RECONCILIATION',
                    details: {
                        action: 'ESCALATE',
                        reason,
                        escalatedByUserId: req.user.id,
                        handedTo: 'withdrawalReconciliationWorker'
                    }
                });
            });

            await _getNotificationService(req).sendNotification({
                userId: withdrawal.userId,
                title: 'Withdrawal Under Final Verification',
                body: 'Your withdrawal is in final verification with our payments provider. This usually completes within a few hours.',
                category: 'GENERAL'
            }).catch(() => {});

            await audit(prisma, {
                actorId: req.user.id, actorName: req.user.username,
                action: 'RESOLVE_MANUAL_REVIEW_ESCALATE', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
                metadata: {
                    previousStatus: 'NEEDS_MANUAL_REVIEW', userId: withdrawal.userId, amount: withdrawal.amount,
                    reason, canonicalReference: eligibility.canonicalReference, blockers: eligibility.blockers
                },
                ipAddress: req.ip
            });

            return res.status(200).json({
                success: true,
                message: `Withdrawal #${withdrawalId} escalated to the reconciliation authority.`,
                data: { withdrawalId, status: 'PROCESSING', reason }
            });
        }

        // ── REJECT: refund through the SAME state machines as admin
        // rejection, with the mirror claim taken from NEEDS_MANUAL_REVIEW
        // instead of PENDING/APPROVED. Single economic winner: the canonical
        // PENDING → FAILED claim inside reverseFiatWithdrawal (canonical rows)
        // or the mirror CAS (legacy rows) rolls the whole transaction back if
        // anything moved concurrently.
        if (canonical) {
            let reversed;
            try {
                if (canonical.settlementCurrency === 'GHS_NATIVE') {
                    // Native GHS: refund the REAL GHS through its own authority
                    // (the USDC reversal would refund zero). The reversal also
                    // flips the canonical row FAILED, single-winner.
                    // §P1-1: no pre-claim. A refusal used to leave this row at
                    // PENDING (claimable by the dispatcher) while the operator
                    // was told it "stays in review". The reversal now claims
                    // NEEDS_MANUAL_REVIEW inside its own transaction, so a
                    // refusal genuinely leaves the row in review.
                    reversed = await _reverseCanonicalForAdmin(prisma, {
                        canonical,
                        withdrawalId,
                        reason: `manual_review_rejection:${reason}`
                    });
                    // See above: the GHS reversal owns the terminal mirror
                    // status (FAILED), so it is not overwritten here.
                } else {
                    reversed = await prisma.$transaction(async (tx) => {
                        const claimed = await tx.withdrawal.updateMany({
                            where: { id: withdrawalId, status: 'NEEDS_MANUAL_REVIEW' },
                            data: { status: 'REJECTED' }
                        });
                        if (claimed.count === 0) {
                            throw new Error('WITHDRAWAL_ALREADY_FINALIZED');
                        }
                        const result = await financeService.reverseFiatWithdrawal(prisma, canonical.txHash, {
                            tx,
                            reason: `manual_review_rejection:${reason}`
                        });
                        if (!result || result.alreadyReversed) {
                            throw new Error('WITHDRAWAL_CANONICAL_ALREADY_FINALIZED');
                        }
                        return result;
                    });
                }
            } catch (err) {
                if (err.message === 'WITHDRAWAL_ALREADY_FINALIZED') {
                    return res.status(409).json({ success: false, message: 'Withdrawal was resolved concurrently — refresh to see its final state.' });
                }
                if (err.message === 'NATIVE_GHS_REVERSAL_REFUSED') {
                    return res.status(409).json({
                        success: false,
                        message: 'The GHS payout could not be reversed safely; nothing was refunded and the row stays in review.',
                        data: { withdrawalId, canonicalStatus: canonical.status, evidence: err.detail || null }
                    });
                }
                if (err.message === 'WITHDRAWAL_CANONICAL_ALREADY_FINALIZED') {
                    return res.status(409).json({ success: false, message: 'The linked withdrawal transaction was finalized concurrently. Refusing to refund twice — please refresh.' });
                }
                throw err;
            }

            await _notifyRejection(req, { withdrawal, withdrawalId, reason, io, emitBalanceUpdate, refundedAmount: reversed.refundedAmount, refundedCurrency: reversed.refundedCurrency });

            await audit(prisma, {
                actorId: req.user.id, actorName: req.user.username,
                action: 'RESOLVE_MANUAL_REVIEW_REJECT', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
                metadata: {
                    previousStatus: 'NEEDS_MANUAL_REVIEW', userId: withdrawal.userId, amount: withdrawal.amount,
                    reason, canonicalReference: canonical.txHash,
                    refundedAmount: reversed.refundedAmount, safeReasons: eligibility.safeReasons
                },
                ipAddress: req.ip
            });

            return res.status(200).json({
                success: true,
                message: `Withdrawal #${withdrawalId} rejected from manual review. Funds refunded through the canonical reversal state machine.`,
                data: {
                    withdrawalId, userId: withdrawal.userId, amount: withdrawal.amount, reason,
                    canonicalReference: canonical.txHash, refundedAmount: reversed.refundedAmount
                }
            });
        }

        // LEGACY PATH (no canonical TransactionHistory at all) — identical
        // economics to admin rejection's legacy path: mirror claim from
        // NEEDS_MANUAL_REVIEW, balance refund, authoritative ledger post and
        // durable restricted-obligation cancellation, all in ONE transaction.
        await prisma.$transaction(async (tx) => {
            const claimed = await tx.withdrawal.updateMany({
                where: { id: withdrawalId, status: 'NEEDS_MANUAL_REVIEW' },
                data: { status: 'REJECTED' }
            });
            if (claimed.count === 0) {
                throw new Error('WITHDRAWAL_ALREADY_FINALIZED');
            }

            await tx.user.update({
                where: { id: withdrawal.userId },
                data: { availableBalance: { increment: withdrawal.amount } }
            });

            const refundExact = new Prisma.Decimal(_exact(withdrawal.amount));
            const activeObligation = await restrictedObligations.findActiveForSource(tx, 'withdrawal', withdrawal.id);
            const refundPost = await ledger.post(tx, {
                idempotencyKey: `ledger:admin:resolve-manual-review:${withdrawal.id}`,
                entryType: 'WITHDRAWAL',
                description: activeObligation
                    ? 'Manual review rejection — reserved funds refunded to customer'
                    : 'Manual review rejection — pre-P4 withdrawal refunded from platform equity',
                userId: withdrawal.userId,
                relatedEntity: 'withdrawal',
                relatedEntityId: String(withdrawal.id),
                metadata: { status: 'REJECTED', reason: reason || null, manualReview: true, reserved: Boolean(activeObligation) },
                lines: activeObligation
                    ? [
                        { account: 'restricted:reserves', debit: refundExact.toFixed(8) },
                        { account: `user:${withdrawal.userId}:liability`, credit: refundExact.toFixed(8) },
                    ]
                    : [
                        { account: 'equity:treasury', debit: refundExact.toFixed(8) },
                        { account: `user:${withdrawal.userId}:liability`, credit: refundExact.toFixed(8) },
                    ],
            });
            if (activeObligation) {
                await restrictedObligations.cancelOnReversal(tx, {
                    reference: activeObligation.reference,
                    releaseLedgerTransactionId: refundPost.transaction.id,
                });
            }
        });

        await _notifyRejection(req, { withdrawal, withdrawalId, reason, io, emitBalanceUpdate, refundedAmount: withdrawal.amount });

        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'RESOLVE_MANUAL_REVIEW_REJECT', targetType: 'WITHDRAWAL', targetId: String(withdrawalId),
            metadata: {
                previousStatus: 'NEEDS_MANUAL_REVIEW', userId: withdrawal.userId, amount: withdrawal.amount,
                reason: reason || null, path: 'LEGACY_MIRROR_ONLY'
            },
            ipAddress: req.ip
        });

        return res.status(200).json({
            success: true,
            message: `Withdrawal #${withdrawalId} rejected from manual review. Funds refunded.`,
            data: { withdrawalId, userId: withdrawal.userId, amount: withdrawal.amount, reason, refundedAmount: withdrawal.amount }
        });
    } catch (error) {
        logger.error({ err: error }, '[resolveManualReview] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// SMART ESCROW DISPUTES (2026-06-14)
// Admin/worker management of escrow disputes. Financial rulings are executed by
// services/escrowService.js (resolveDispute) inside prisma.$transaction.
// =============================================================================

const escrowService = require('../services/escrowService');
const { tellDisputeDecided } = require('../services/disputeNotices');

/** Inject a SYSTEM TicketMessage into a ticket and fan it out (best-effort). */
async function _injectEscrowSystemMessage(prisma, io, ticket, content, metadata = {}) {
    try {
        const message = await prisma.ticketMessage.create({
            data: {
                ticketId: ticket.id,
                senderId: ticket.creatorId,
                type: 'SYSTEM',
                content,
                metadata: { system: true, ...metadata }
            }
        });
        await prisma.ticket.update({
            where: { id: ticket.id },
            data: { lastActivityAt: new Date() }
        });
        if (io) {
            const payload = { ...message, ticketId: ticket.id };
            io.to(`ticket_${ticket.id}`).emit('ticket_message', payload);
            io.to(`user_${ticket.creatorId}`).emit('ticket_message', payload);
            io.to(`user_${ticket.counterpartyId}`).emit('ticket_message', payload);
        }
    } catch (err) {
        logger.error({ err: err }, '[admin._injectEscrowSystemMessage] error');
    }
}

// GET /api/admin/escrow-disputes?status=&page=&limit=
exports.getEscrowDisputes = async (req, res) => {
    const prisma = getReadPrisma(req.app);
    try {
        const { status } = req.query;
        const VALID = ['PENDING', 'ASSIGNED', 'UNDER_REVIEW', 'RESOLVED'];
        const where = {};
        if (status) {
            const upper = String(status).toUpperCase();
            if (!VALID.includes(upper)) {
                return res.status(400).json({ success: false, message: `status must be one of: ${VALID.join(', ')}` });
            }
            where.status = upper;
        }

        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const skip = (page - 1) * limit;

        const [disputes, total] = await Promise.all([
            prisma.escrowDispute.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
                include: {
                    escrow: {
                        include: {
                            ticket: { select: { id: true, name: true, status: true } },
                            payer: { select: { id: true, username: true } },
                            payee: { select: { id: true, username: true } }
                        }
                    },
                    raisedBy: { select: { id: true, username: true } },
                    assignedTo: { select: { id: true, username: true } }
                }
            }),
            prisma.escrowDispute.count({ where })
        ]);
        // The number both sides know, so the person ruling can find the bill.
        const about = await aboutEscrows(prisma, disputes.map((d) => d.escrowId));

        return res.status(200).json({
            success: true,
            disputes: disputes.map((d) => ({ ...d, about: about[d.escrowId] || null })),
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
        });
    } catch (error) {
        logger.error({ err: error }, '[getEscrowDisputes] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/admin/escrow-disputes/:id/assign   body: { assignedToId }
exports.assignEscrowDispute = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const { id } = req.params; // dispute id
        const { assignedToId } = req.body;
        if (!assignedToId) {
            return res.status(400).json({ success: false, message: 'assignedToId is required.' });
        }

        const dispute = await prisma.escrowDispute.findUnique({ where: { id } });
        if (!dispute) {
            return res.status(404).json({ success: false, message: 'Dispute not found.' });
        }

        const result = await escrowService.assignDisputeToAdmin(prisma, {
            escrowId: dispute.escrowId,
            assignedToId: Number(assignedToId),
            requestingAdminId: req.user.id
        });

        if (io) {
            io.to(`user_${Number(assignedToId)}`).emit('dispute_assigned', {
                disputeId: result.dispute.id,
                escrowId: result.escrow.id,
                status: result.dispute.status
            });
        }

        return res.status(200).json({ success: true, escrow: result.escrow, dispute: result.dispute });
    } catch (error) {
        logger.error({ err: error }, '[assignEscrowDispute] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/admin/escrow-disputes/:id/resolve
// body: { ruling: 'FULL_RELEASE'|'FULL_REFUND'|'SPLIT', rulingNotes, payerPct?, payeePct? }
exports.resolveEscrowDispute = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    try {
        const { id } = req.params; // dispute id
        const { ruling, rulingNotes, payerPct, payeePct } = req.body;

        if (!['FULL_RELEASE', 'FULL_REFUND', 'SPLIT'].includes(ruling)) {
            return res.status(400).json({ success: false, message: 'ruling must be FULL_RELEASE, FULL_REFUND, or SPLIT.' });
        }

        const dispute = await prisma.escrowDispute.findUnique({
            where: { id },
            include: {
                escrow: { include: { ticket: true, payer: { select: { id: true, username: true } }, payee: { select: { id: true, username: true } } } }
            }
        });
        if (!dispute) {
            return res.status(404).json({ success: false, message: 'Dispute not found.' });
        }
        const escrowRow = dispute.escrow;

        // WS3.1 IDEMPOTENCY: an already-resolved dispute (or an escrow that is no
        // longer in a resolvable state) must be rejected with 409 Conflict, never
        // re-executed — re-running a ruling would move money twice.
        const RESOLVABLE_ESCROW = ['DISPUTED', 'ADMIN_REVIEW'];
        if (dispute.status === 'RESOLVED' || !escrowRow || !RESOLVABLE_ESCROW.includes(escrowRow.status)) {
            return res.status(409).json({
                success: false,
                message: `Dispute already resolved or escrow not in a resolvable state (dispute=${dispute.status}, escrow=${escrowRow ? escrowRow.status : 'missing'}).`
            });
        }

        const result = await escrowService.resolveDispute(prisma, {
            escrowId: dispute.escrowId,
            adminId: req.user.id,
            ruling,
            rulingNotes,
            payerPct,
            payeePct
        });

        const payerName = escrowRow.payer ? escrowRow.payer.username : 'the payer';
        const payeeName = escrowRow.payee ? escrowRow.payee.username : 'the payee';

        // Emit escrow_resolved to both parties.
        if (io) {
            const payload = {
                escrowId: result.escrow.id,
                ticketId: result.escrow.ticketId,
                status: result.escrow.status,
                ruling,
                payerPct: result.dispute.payerPct,
                payeePct: result.dispute.payeePct
            };
            io.to(`user_${result.escrow.payerId}`).emit('escrow_resolved', payload);
            io.to(`user_${result.escrow.payeeId}`).emit('escrow_resolved', payload);
        }

        // SYSTEM TicketMessage describing the ruling.
        let msg;
        if (ruling === 'FULL_RELEASE') {
            msg = `🏆 Admin ruling: Funds released to ${payeeName}.`;
        } else if (ruling === 'FULL_REFUND') {
            msg = `↩️ Admin ruling: Funds refunded to ${payerName}.`;
        } else {
            msg = `⚖️ Admin ruling: ${payerPct}% refunded to ${payerName}, ${payeePct}% released to ${payeeName}.`;
        }
        // WS3.1 AUDIT: the SYSTEM TicketMessage is the persistent, queryable audit
        // record for the ruling (the dispute row also stamps ruling/rulingNotes/
        // resolvedAt/assignedToId). Capture adminId + reason + ruling + timestamp.
        await _injectEscrowSystemMessage(prisma, io, escrowRow.ticket, msg, {
            event: 'ESCROW_RESOLVED',
            escrowId: result.escrow.id,
            ruling,
            adminId: req.user.id,
            rulingNotes: rulingNotes || null,
            resolvedAt: new Date().toISOString()
        });

        // Close the parent ticket if still OPEN.
        if (escrowRow.ticket && escrowRow.ticket.status === 'OPEN') {
            await prisma.ticket.update({
                where: { id: escrowRow.ticket.id },
                data: { status: 'CLOSED', closedAt: new Date(), lastActivityAt: new Date() }
            });
        }

        // Append-only audit trail (fire-and-forget — never fails the request).
        await audit(prisma, {
            actorId: req.user.id, actorName: req.user.username,
            action: 'RESOLVE_ESCROW_DISPUTE', targetType: 'ESCROW', targetId: String(dispute.escrowId),
            metadata: { disputeId: id, ruling, rulingNotes: rulingNotes || null, payerPct: payerPct ?? null, payeePct: payeePct ?? null },
            ipAddress: req.ip,
        });

        if (!result.alreadyResolved) {
            await tellDisputeDecided({
                prisma, notifier: req.app.get('notificationService'), escrow: result.escrow, dispute: result.dispute,
            });
        }

        return res.status(200).json({ success: true, escrow: result.escrow, dispute: result.dispute });
    } catch (error) {
        logger.error({ err: error }, '[resolveEscrowDispute] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// GENERAL AUDIT LOG — paginated read of the append-only AuditLog (utils/audit).
// Exposed at GET /api/admin/audit-log/general (the bare /audit-log path is
// already taken by the settings audit log → adminSettingsController.getAuditLog).
// Filters: ?page=&limit=&action=&targetType=&actorId=
// =============================================================================
exports.getAuditLog = async (req, res) => {
    const prisma = getReadPrisma(req.app);
    try {
        const page  = Math.max(1, parseInt(req.query.page)  || 1);
        const limit = Math.min(100, parseInt(req.query.limit) || 50);
        const skip  = (page - 1) * limit;

        const where = {};
        if (req.query.action)     where.action     = req.query.action;
        if (req.query.targetType) where.targetType = req.query.targetType;
        if (req.query.actorId)    where.actorId    = parseInt(req.query.actorId);

        const [rows, total] = await Promise.all([
            prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }),
            prisma.auditLog.count({ where }),
        ]);

        return res.status(200).json({
            success: true,
            auditLog: rows,
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasNext: page * limit < total },
        });
    } catch (err) {
        logger.error({ err: err }, '[getAuditLog]');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─── ADMIN CREDIT (Demo: give users test USDC) ──────────────────────────────
// Extracted from routes/adminRoutes.js (r42) so the idempotency contract is
// testable against the real handler. Runs under the shared idempotency
// authority — the route mount REQUIRES an Idempotency-Key; the txHash below
// is derived from that key, so the TransactionHistory identity is durable
// across retries rather than a fresh Date.now() per attempt.
exports.creditUserBalance = async (req, res) => {
    const prisma = req.app.get('prisma');
    const emitBalanceUpdate = req.app.get('emitBalanceUpdate');
    try {
        const userId = parseInt(req.params.id, 10);
        const { amount, reason } = req.body;

        if (isNaN(userId)) return res.status(400).json({ success: false, message: 'Invalid user ID.' });
        if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
            return res.status(400).json({ success: false, message: 'amount must be a positive number.' });
        }

        const amountFloat = parseFloat(amount);

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, username: true } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        // §r42 wired pattern — the durable claim minted by the idempotency
        // authority. This route transitions the claim to COMMITTED INSIDE the
        // same economic transaction as the credit itself, so:
        //   FinancialOperation COMMITTED  ↔  the credit transaction committed
        // Atomicity makes the equivalence structural: there is never a
        // committed credit with a releasable IN_PROGRESS claim, and never a
        // COMMITTED claim without committed economics. HTTP status alone is
        // never rollback evidence.
        const operation = res.locals.financialOperation;
        if (!operation) {
            // Fail closed: no durable claim, no money movement.
            return res.status(500).json({ success: false, message: 'Idempotency claim missing — credit refused.' });
        }

        // The EXACT accepted response is built INSIDE the transaction and
        // stored on the claim, so a same-key retry replays these bytes
        // byte-identically and never re-executes the credit.
        let response;

        await prisma.$transaction(async (tx) => {
            await tx.user.update({
                where: { id: userId },
                data: { availableBalance: { increment: amountFloat } },
            });
            const history = await tx.transactionHistory.create({
                data: {
                    userId,
                    type: 'DEPOSIT_CRYPTO',
                    amountUsdc: amountFloat,
                    feeUsdc: 0,
                    // durable replay identity: scoped to (admin, target user, key) — the claim
                    // itself is unique on the same triple, so a replay never reaches this
                    // insert, and two independent operations can never collide on the
                    // TransactionHistory txHash UNIQUE constraint.
                    txHash: `ADMIN_CREDIT_${req.user.id}_${userId}_${req.headers['idempotency-key']}`,
                    status: 'COMPLETED',
                }
            });
            await tx.adminSettingsAuditLog.create({
                data: {
                    adminId: req.user.id,
                    adminName: req.user.username,
                    action: 'CREDIT_USER_BALANCE',
                    targetType: 'USER_BALANCE',
                    targetId: String(userId),
                    changes: { amount: amountFloat, reason: reason || 'Admin credit' },
                }
            });

            // §P.4 AUTHORITATIVE LEDGER — admin demo credit. This is NOT a
            // custody deposit: no real USDC arrived. The grant is funded by
            // platform equity so the books never mint unbacked customer
            // liability, idempotent on the history row created above:
            //   D equity:treasury        — platform equity funds the grant
            //   C user:{userId}:liability — customer credited
            await ledger.post(tx, {
                idempotencyKey: `ledger:admin:demo-credit:${history.id}`,
                entryType: 'ADJUSTMENT',
                description: 'Admin demo credit — platform equity granted to customer',
                userId,
                relatedEntity: 'transactionHistory',
                relatedEntityId: history.id,
                metadata: { adminId: req.user.id, reason: reason || 'Admin credit', amount: _exact(amountFloat) },
                lines: [
                    { account: 'equity:treasury', debit: _exact(amountFloat) },
                    { account: `user:${userId}:liability`, credit: _exact(amountFloat) },
                ],
            });

            response = {
                success: true,
                message: `Credited ${amountFloat} USDC to ${user.username}.`,
                data: { userId, username: user.username, credited: amountFloat }
            };

            // §r42 P0 — the claim transitions to COMMITTED in the SAME
            // transaction, immediately after the economic writes. count !== 1
            // means this row was not the IN_PROGRESS claim we minted — refuse
            // and roll back the ENTIRE credit.
            const wired = await tx.financialOperation.updateMany({
                where: { id: operation.id, status: 'IN_PROGRESS' },
                data: { status: 'COMMITTED', statusCode: 200, responseBody: JSON.stringify(response) },
            });
            if (wired.count !== 1) {
                throw new Error(`Idempotency claim ${operation.id} was not IN_PROGRESS at commit time — refusing to credit`);
            }
        });

        // Only now — transaction durably committed AND claim durably
        // COMMITTED — is the HTTP acceptance emitted. Any mid-transaction
        // throw reached the catch below with the claim still IN_PROGRESS
        // (rolled back atomically with the economics), where the authority's
        // RELEASE policy can safely free the key for retry.
        res.status(200).json(response);

        // Non-economic post-response phase — deliberately AFTER the wire. A
        // failure here is logged and dropped: it must NEVER turn the accepted
        // credit into a 500 that the authority would release, re-arming the
        // key for duplicate execution.
        if (emitBalanceUpdate) {
            try {
                await emitBalanceUpdate(userId);
            } catch (pushError) {
                logger.warn(
                    { err: pushError.message, userId },
                    '[admin.creditUser] post-response balance push failed — credit is durably committed'
                );
            }
        }
        return;
    } catch (error) {
        logger.error({ err: error }, '[admin.creditUser] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};
