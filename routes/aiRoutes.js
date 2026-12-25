const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
const aiController = require('../controllers/aiController');
const queueController = require('../controllers/queueController');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { require2FA } = require('../middleware/require2FA');
const { idempotency } = require('../middleware/idempotency');
const { requireKyc } = require('../middleware/requireKyc');
const { requireActionStepUp, whenStepUpEnforced, exclusiveSecondFactor } = require('../middleware/requireActionStepUp');
const { TRADE_INITIATE_STEP_UP } = require('../middleware/tradeInitiateStepUpSpec');

router.get('/capabilities', protect, adminOnly, requireEffectivePermission('reports.view'), aiController.getAiCapabilities);

router.post('/cfo/analyze', protect, adminOnly, requireEffectivePermission('fees.manage'), aiController.triggerCfoAnalysis);

// ── Queue-initiated trades share the canonical trade-initiation authority ──
// (2026-10-20 route-level review): this handler falls through to
// tradeController.initiateTrade whenever capacity is available or frees up
// under the admission lock — a direct controller call that does NOT execute
// the canonical route's middleware stack. It previously mounted with protect
// alone, so the queue entry point could reach trade creation without the
// active-user/ban guard, the 2FA step-up, or the durable idempotency claim
// (a response-disposition flag without a claim is not idempotency).
//
// The mount runs the SAME stack as POST /api/trades/initiate: the ban guard,
// the trade KYC gate, the second factor (require2FA, or the action-bound
// grant when step-up is enforced — never both), the idempotency claim and
// the TRADE_INITIATE step-up descriptor. The idempotency authority carries
// the EXPLICIT canonical identity 'POST /api/trades/initiate': one logical
// trade = one durable FinancialOperation claim no matter which entry path
// served it. The fingerprint (params + body) still guards the claim, so key
// reuse with a materially different body fails closed. No key → 400 before
// any claim or mutation. The grant is spent inside whichever transaction
// writes: the queue admission (queueController) or trade creation
// (tradeController.initiateTrade). The /api/admin/ai alias mount of this
// router shares the same stack by construction.
const queueInitiateStepUp = whenStepUpEnforced(requireActionStepUp(TRADE_INITIATE_STEP_UP));
router.post('/queue/initiate', protectActive, requireKyc('trade'), exclusiveSecondFactor(require2FA),
    idempotency({ identity: 'POST /api/trades/initiate' }), queueInitiateStepUp, queueController.initiateTradeWithQueue);
router.get('/queue/status', protect, queueController.getQueueStatus);
router.put('/queue/:queueId/leave', protect, queueController.leaveQueue);

router.post('/queue/process/:adId', protect, adminOnly, requireEffectivePermission('platform.settings'), async (req, res) => {
    try {
        const { adId } = req.params;
        const prisma = req.app.get('prisma');
        const io = req.app.get('socketio');
        const result = await queueController.processNextInQueue(adId, { prisma, io });
        res.status(200).json({ success: true, processed: result });
    } catch (error) {
        logger.error('[AI Routes] processNextInQueue error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;

// ── Phase 3: Admin AI Ops endpoints ───────────────────────────────────────────

// GET /api/ai/cfo-insights — generates AI CFO insights summary
router.get('/cfo-insights', protect, adminOnly, requireEffectivePermission('reports.view', 'reconciliation.view'), async (req, res) => {
    try {
        const prisma = req.app.get('prisma');

        // Gather financial data. These read Trade.amountUsd, prisma.fee,
        // escrow dispute status OPEN and prisma.susuPool, none of which
        // exist, and each .catch turned the failure into 0, so the summary
        // always said $0 volume, $0 fees, no disputes and no pools. Now:
        // completed trade volume (amountCrypto, USD-pegged), revenue to date,
        // escrow disputes not yet RESOLVED, and ACTIVE susu groups; a failing
        // read is a 500, not a zero.
        //
        // Revenue is read as the admin Revenue page reads it
        // (services/profitRevenueService readRevenue), never as a sum of
        // AdminProfitLog: that table is an audit trail holding each cash-out's
        // full principal, profit liquidations (counted twice), the referrer's
        // share of exit fees, and refunds as positive rows.
        const profitRevenue = require('../services/profitRevenueService');
        const [totalUsers, totalVolume, revenue, paidInvoices, pendingDisputes, activePools] = await Promise.all([
            prisma.user.count(),
            prisma.trade.aggregate({ where: { status: 'COMPLETED' }, _sum: { amountCrypto: true } }),
            profitRevenue.readRevenue(prisma, { from: new Date(0), to: new Date() }),
            prisma.businessInvoice.count({ where: { status: 'PAID', businessProfile: { isTesting: false } } }),
            prisma.escrowDispute.count({ where: { status: { not: 'RESOLVED' } } }),
            prisma.susuGroup.count({ where: { status: 'ACTIVE' } }),
        ]);

        const volumeUsd = (totalVolume._sum?.amountCrypto || 0).toString();
        const feesUsd = String(revenue.totalUsdc);

        // Generate insights
        const insights = {
            summary: `Platform has ${totalUsers} registered users with $${volumeUsd} in total trade volume and $${feesUsd} in collected fees. There are ${paidInvoices} paid invoices, ${pendingDisputes} open disputes, and ${activePools} active susu pools.`,
            recommendations: [
                pendingDisputes > 5 ? `${pendingDisputes} open disputes — consider prioritizing dispute resolution.` : 'Dispute queue is healthy.',
                paidInvoices > 50 ? 'Strong invoice adoption — consider promoting recurring billing features.' : 'Invoice adoption is growing — encourage businesses to use invoicing.',
                activePools > 10 ? `${activePools} active susu pools — healthy community savings activity.` : 'Susu pool adoption is early — consider promotional incentives.',
                'Review fee structures quarterly to ensure competitive positioning.',
            ],
        };

        res.json(insights);
    } catch (err) {
        logger.error('[AI Routes] cfo-insights error:', err);
        res.status(500).json({ message: err.message });
    }
});

// GET /api/ai/discount-candidates — identifies users eligible for loyalty discounts
router.get('/discount-candidates', protect, adminOnly, requireEffectivePermission('users.view'), async (req, res) => {
    try {
        const prisma = req.app.get('prisma');

        // Find users with high trade activity. This read User.isBanned,
        // full_name and tradesAsSeller, none of which exist, and swallowed
        // the failure into an empty list. A user in good standing has
        // banStatus ACTIVE; their trades are tradesAsBuyer + tradesAsVendor.
        //
        // The ranking is done by the database over every user, by the same
        // measure (trades as buyer + trades as vendor): taking 200 users in
        // no order and ranking only those missed the most active users
        // whenever there were more than 200.
        const MIN_TRADES = 5;
        const LIMIT = 10;
        const ranked = await prisma.$queryRaw`
            SELECT p.uid AS "userId", COUNT(*)::int AS "tradeCount"
            FROM (
                SELECT t."userId" AS uid FROM "Trade" t
                UNION ALL
                SELECT t."vendorId" AS uid FROM "Trade" t
            ) p
            JOIN "User" u ON u.id = p.uid
            WHERE u."banStatus" = 'ACTIVE' AND u."isDeleted" = false
            GROUP BY p.uid
            HAVING COUNT(*) >= ${MIN_TRADES}
            ORDER BY "tradeCount" DESC, p.uid ASC
            LIMIT ${LIMIT}`;

        const ids = ranked.map((r) => Number(r.userId));
        const users = ids.length
            ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, username: true } })
            : [];
        const byId = new Map(users.map((u) => [u.id, u]));

        const candidates = ranked.map((r) => {
            const id = Number(r.userId);
            const u = byId.get(id) || {};
            return {
                userId: id,
                userName: u.username || u.email || `User ${id}`,
                tradeCount: Number(r.tradeCount),
                totalVolume: 0,
                reason: 'High trade activity',
            };
        });

        res.json(candidates);
    } catch (err) {
        logger.error('[AI Routes] discount-candidates error:', err);
        res.status(500).json({ message: err.message });
    }
});

// POST /api/ai/approve-discount is removed. It selected User.full_name
// (always 500) and, past that, answered "Discount approved" without writing
// anything: no credit, fee waiver or record exists behind it. No page calls
// it. A real discount approval needs its own reviewed design (amount limits,
// the approval workflow, the ledger).

