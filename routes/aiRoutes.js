const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
const aiController = require('../controllers/aiController');
const queueController = require('../controllers/queueController');
const { protect, adminOnly } = require('../middleware/authMiddleware');

router.get('/capabilities', protect, adminOnly, aiController.getAiCapabilities);

router.post('/cfo/analyze', protect, adminOnly, aiController.triggerCfoAnalysis);

router.post('/queue/initiate', protect, queueController.initiateTradeWithQueue);
router.get('/queue/status', protect, queueController.getQueueStatus);
router.put('/queue/:queueId/leave', protect, queueController.leaveQueue);

router.post('/queue/process/:adId', protect, adminOnly, async (req, res) => {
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
router.get('/cfo-insights', protect, adminOnly, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');

        // Gather financial data. These read Trade.amountUsd, prisma.fee,
        // escrow dispute status OPEN and prisma.susuPool, none of which
        // exist, and each .catch turned the failure into 0, so the summary
        // always said $0 volume, $0 fees, no disputes and no pools. Now:
        // completed trade volume (amountCrypto, USD-pegged), platform fees
        // booked (AdminProfitLog), escrow disputes not yet RESOLVED, and
        // ACTIVE susu groups; a failing read is a 500, not a zero.
        const [totalUsers, totalVolume, totalFees, paidInvoices, pendingDisputes, activePools] = await Promise.all([
            prisma.user.count(),
            prisma.trade.aggregate({ where: { status: 'COMPLETED' }, _sum: { amountCrypto: true } }),
            prisma.adminProfitLog.aggregate({ _sum: { amountUsdc: true } }),
            prisma.businessInvoice.count({ where: { status: 'PAID' } }),
            prisma.escrowDispute.count({ where: { status: { not: 'RESOLVED' } } }),
            prisma.susuGroup.count({ where: { status: 'ACTIVE' } }),
        ]);

        const volumeUsd = (totalVolume._sum?.amountCrypto || 0).toString();
        const feesUsd = (totalFees._sum?.amountUsdc || 0).toString();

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
router.get('/discount-candidates', protect, adminOnly, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');

        // Find users with high trade activity. This read User.isBanned,
        // full_name and tradesAsSeller, none of which exist, and swallowed
        // the failure into an empty list. A user in good standing has
        // banStatus ACTIVE; their trades are tradesAsBuyer + tradesAsVendor.
        const users = await prisma.user.findMany({
            where: { banStatus: 'ACTIVE', isDeleted: false },
            select: {
                id: true,
                email: true,
                username: true,
                _count: {
                    select: {
                        tradesAsBuyer: true,
                        tradesAsVendor: true,
                    },
                },
            },
            take: 200,
        });

        const candidates = users
            .map(u => ({
                userId: u.id,
                userName: u.username || u.email || `User ${u.id}`,
                tradeCount: (u._count?.tradesAsBuyer || 0) + (u._count?.tradesAsVendor || 0),
                totalVolume: 0,
                reason: 'High trade activity',
            }))
            .filter(c => c.tradeCount >= 5)
            .sort((a, b) => b.tradeCount - a.tradeCount)
            .slice(0, 10);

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

