// services/disputeResolutionService.js
// =============================================================================
// AZAMAN — DISPUTE RESOLUTION SERVICE (Phase Q14)
//
// Structured admin dispute workflow:
//   1. Admin views disputed trade details (chat, proofs, history)
//   2. Admin rules: BUYER_WINS | VENDOR_WINS | SPLIT
//   3. System auto-executes escrow release based on ruling
//   4. Both parties notified, stats updated
//
const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const ledger = require('./ledgerService');
// Escrow math (the amount is this trade's frozen dispute amount, never the
// holder's whole disputeEscrowBalance), all in exact Prisma.Decimal at the
// balance columns' 8 decimal places:
//   - BUYER_WINS: the trade's amount → buyer's availableBalance
//   - VENDOR_WINS: the trade's amount → vendor's availableBalance
//   - SPLIT: buyerAmount = amount × buyerPercent / 100, rounded DOWN to 8
//     places; vendorAmount = amount − buyerAmount. Any indivisible remainder
//     (at most 0.00000001) therefore goes to the VENDOR, whose funds were
//     frozen, and the two credits always sum exactly to the frozen amount.
// =============================================================================

const SCALE = 8;
const ZERO = new Prisma.Decimal(0);

// The amounts of a ruling, exact. Exported for tests.
function rulingAmounts(totalEscrow, ruling, buyerPercent) {
    const total = new Prisma.Decimal(totalEscrow);
    switch (ruling) {
        case 'BUYER_WINS':
            return { buyerAmount: total, vendorAmount: ZERO };
        case 'VENDOR_WINS':
            return { buyerAmount: ZERO, vendorAmount: total };
        case 'SPLIT': {
            const buyerAmount = total.times(new Prisma.Decimal(buyerPercent)).div(100)
                .toDecimalPlaces(SCALE, Prisma.Decimal.ROUND_DOWN);
            return { buyerAmount, vendorAmount: total.minus(buyerAmount) };
        }
        default:
            throw new Error('Invalid ruling. Must be BUYER_WINS, VENDOR_WINS, or SPLIT');
    }
}

// An amount for a notification: at least two decimals, and every further
// decimal that is not zero (5.00000001 stays 5.00000001; 18 shows 18.00).
function displayUsdc(amount) {
    const [whole, frac = ''] = new Prisma.Decimal(amount).toFixed(SCALE).replace(/0+$/, '').split('.');
    return `${whole}.${frac.padEnd(2, '0')}`;
}

class DisputeResolutionService {
    constructor(prisma, notificationService) {
        this.prisma = prisma;
        this.notificationService = notificationService;
    }

    /**
     * Resolve a disputed trade.
     *
     * @param {Object} params
     * @param {number} params.tradeId
     * @param {number} params.adminId
     * @param {string} params.ruling - BUYER_WINS | VENDOR_WINS | SPLIT
     * @param {string} params.reason - Admin's explanation
     * @param {number} [params.buyerPercent] - For SPLIT: % to buyer (0-100)
     */
    async resolveDispute({ tradeId, adminId, ruling, reason, buyerPercent }) {
        // Validate ruling
        if (!['BUYER_WINS', 'VENDOR_WINS', 'SPLIT'].includes(ruling)) {
            throw new Error('Invalid ruling. Must be BUYER_WINS, VENDOR_WINS, or SPLIT');
        }

        if (ruling === 'SPLIT') {
            let pct = null;
            try {
                pct = buyerPercent == null || buyerPercent === '' ? null : new Prisma.Decimal(buyerPercent);
            } catch (_) {
                pct = null;
            }
            if (!pct || !pct.isFinite() || pct.lessThan(0) || pct.greaterThan(100)) {
                throw new Error('SPLIT ruling requires buyerPercent between 0 and 100');
            }
        }

        if (!reason || reason.trim().length < 10) {
            throw new Error('Reason is required and must be at least 10 characters');
        }

        // Fetch the trade
        const trade = await this.prisma.trade.findUnique({
            where: { id: tradeId },
            select: {
                id: true,
                status: true,
                userId: true,
                vendorId: true,
                amountCrypto: true,
                crypto: true,
                type: true,
            },
        });

        if (!trade) throw new Error('Trade not found');
        if (trade.status !== 'DISPUTED') {
            throw new Error(`Trade is not in DISPUTED status. Current: ${trade.status}`);
        }

        // Check no existing resolution
        const existing = await this.prisma.disputeResolution.findUnique({
            where: { tradeId },
        });
        if (existing) {
            throw new Error('This dispute has already been resolved');
        }

        // What this trade has in dispute escrow, and on whom. A user's
        // disputeEscrowBalance is one bucket shared by every dispute they are
        // part of (other trades' frozen overpayments, SmartEscrow disputes),
        // so the ruling used to pay out the WHOLE bucket: with two open
        // disputes on the same holder, one ruling paid out both. The only
        // move of a trade's money into the bucket is the overpayment freeze
        // (p2p.service flagOverpayment), which freezes the vendor's funds and
        // records the exact amount as TransactionHistory
        // OVERPAYMENT_FREEZE_<tradeId> (ledger credit user:{vendor}:dispute).
        // That amount, on the vendor, is what this ruling settles.
        const freeze = await this.prisma.transactionHistory.findUnique({
            where: { txHash: `OVERPAYMENT_FREEZE_${tradeId}` },
            select: { amountUsdc: true },
        });
        const escrowHolderId = trade.vendorId;
        const totalEscrow = freeze && freeze.amountUsdc != null
            ? new Prisma.Decimal(freeze.amountUsdc).toDecimalPlaces(SCALE, Prisma.Decimal.ROUND_DOWN)
            : ZERO;
        if (!totalEscrow.greaterThan(0)) {
            throw new Error('No escrow funds found for this trade. Cannot resolve.');
        }

        // Split amounts, exact: the two shares sum to totalEscrow.
        const { buyerAmount, vendorAmount } = rulingAmounts(totalEscrow, ruling, buyerPercent);
        if (!buyerAmount.plus(vendorAmount).equals(totalEscrow) || buyerAmount.isNegative() || vendorAmount.isNegative()) {
            throw new Error('Dispute shares do not add up to the frozen amount. Cannot resolve.');
        }

        // Execute atomically
        const resolution = await this.prisma.$transaction(async (tx) => {
            // 0. Claim the trade first: a conditional write that only one
            //    ruling can win. A second ruling (run twice, or two admins at
            //    once) finds the trade no longer DISPUTED and pays nothing;
            //    on PostgreSQL the second waits on the row lock and then
            //    matches no row. The disputeResolution UNIQUE(tradeId) below
            //    and the ledger idempotency key are further backstops.
            const claimed = await tx.trade.updateMany({
                where: { id: tradeId, status: 'DISPUTED' },
                data: { status: 'COMPLETED', completedAt: new Date() },
            });
            if (claimed.count !== 1) {
                throw new Error('This dispute has already been resolved');
            }

            // §P.4 AUTHORITATIVE LEDGER — dispute escrow settlement, same
            // transaction:
            //   D user:{holder}:dispute — dispute restriction released
            //   C user:{buyer}:liability  — buyer share
            //   C user:{vendor}:liability  — vendor share
            // The shares are exact and sum to the released amount, so the
            // posting balances with no residual line.
            {
                const lines = [
                    { account: `user:${escrowHolderId}:dispute`, debit: totalEscrow.toFixed(SCALE) },
                ];
                if (buyerAmount.greaterThan(0)) lines.push({ account: `user:${trade.userId}:liability`, credit: buyerAmount.toFixed(SCALE) });
                if (vendorAmount.greaterThan(0)) lines.push({ account: `user:${trade.vendorId}:liability`, credit: vendorAmount.toFixed(SCALE) });
                await ledger.post(tx, {
                    idempotencyKey: `ledger:p2p:dispute-resolve:${tradeId}`,
                    entryType: 'ESCROW_RELEASE',
                    description: `Trade dispute resolved ${ruling} — restricted dispute funds released to parties`,
                    userId: escrowHolderId,
                    relatedEntity: 'trade',
                    relatedEntityId: tradeId,
                    metadata: { ruling, buyerAmount: buyerAmount.toFixed(SCALE), vendorAmount: vendorAmount.toFixed(SCALE), remainderTo: 'VENDOR' },
                    lines,
                });
            }

            // 1. Release this trade's amount from the holder's dispute bucket.
            //    Guarded: the bucket must still hold it, or nothing moves.
            const released = await tx.user.updateMany({
                where: { id: escrowHolderId, disputeEscrowBalance: { gte: totalEscrow } },
                data: { disputeEscrowBalance: { decrement: totalEscrow } },
            });
            if (released.count !== 1) {
                throw new Error('The dispute escrow no longer holds this trade\'s amount. Cannot resolve.');
            }

            // 2. Credit buyer
            if (buyerAmount.greaterThan(0)) {
                await tx.user.update({
                    where: { id: trade.userId },
                    data: { availableBalance: { increment: buyerAmount } },
                });
            }

            // 3. Credit vendor
            if (vendorAmount.greaterThan(0)) {
                await tx.user.update({
                    where: { id: trade.vendorId },
                    data: { availableBalance: { increment: vendorAmount } },
                });
            }

            // 4. Create resolution record
            const res = await tx.disputeResolution.create({
                data: {
                    tradeId,
                    adminId,
                    ruling,
                    reason: reason.trim(),
                    buyerAmount,
                    vendorAmount,
                    totalEscrow,
                    status: 'EXECUTED',
                    executedAt: new Date(),
                },
            });

            return res;
        });

        // 6. Notify both parties (fire-and-forget)
        const rulingText = ruling === 'BUYER_WINS' ? 'in your favor'
            : ruling === 'VENDOR_WINS' ? 'in the vendor\'s favor'
            : `split (${buyerPercent}% / ${100 - buyerPercent}%)`;

        setImmediate(async () => {
            try {
                // Notify buyer
                await this.notificationService.sendNotification({
                    userId: trade.userId,
                    title: 'Dispute Resolved',
                    body: `Trade #${tradeId} dispute resolved ${ruling === 'BUYER_WINS' ? 'in your favor' : ruling === 'VENDOR_WINS' ? 'in the vendor\'s favor' : 'with a split'}. ${buyerAmount.greaterThan(0) ? `$${displayUsdc(buyerAmount)} credited.` : ''}`,
                    category: 'SECURITY_ACCOUNT', // canonical dispute category (notificationService.formatDisputeUpdated); 'TRADE' is not a NotificationCategory value
                    actionPayload: { action: 'OPEN_TRADE', tradeId: String(tradeId) },
                });

                // Notify vendor
                await this.notificationService.sendNotification({
                    userId: trade.vendorId,
                    title: 'Dispute Resolved',
                    body: `Trade #${tradeId} dispute resolved ${ruling === 'VENDOR_WINS' ? 'in your favor' : ruling === 'BUYER_WINS' ? 'in the buyer\'s favor' : 'with a split'}. ${vendorAmount.greaterThan(0) ? `$${displayUsdc(vendorAmount)} credited.` : ''}`,
                    category: 'SECURITY_ACCOUNT', // canonical dispute category (notificationService.formatDisputeUpdated); 'TRADE' is not a NotificationCategory value
                    actionPayload: { action: 'OPEN_TRADE', tradeId: String(tradeId) },
                });
            } catch (err) {
                logger.error({ err: err }, '[DisputeResolution] notification error');
            }
        });

        return resolution;
    }

    /**
     * Get resolution history (admin view).
     */
    async getResolutionHistory({ limit = 20, cursor } = {}) {
        const where = {};
        const findArgs = {
            where,
            orderBy: { createdAt: 'desc' },
            take: limit,
            include: {
                trade: {
                    select: { id: true, userId: true, vendorId: true, amountCrypto: true, type: true },
                },
            },
        };

        if (cursor) {
            findArgs.cursor = { id: cursor };
            findArgs.skip = 1;
        }

        return this.prisma.disputeResolution.findMany(findArgs);
    }
}

module.exports = DisputeResolutionService;
module.exports.rulingAmounts = rulingAmounts;
