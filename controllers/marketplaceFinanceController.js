const { Prisma } = require('@prisma/client');
const logger = require('../src/config/logger');
const { findOwnedBusiness } = require('../services/ownedBusiness');

// What the owner's business page asks for: counts, and totals in cedis. An
// amount kept in USDC is never shown to a business or added to its cedis.
// Held payments are found through the ticket of the business: `payeeId` is the
// owner's user id, which several of their businesses share.
const HELD = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT', 'DISPUTED', 'ADMIN_REVIEW'];
const RELEASED = ['SETTLED', 'RELEASED'];
const HANDED_OVER = ['DELIVERED', 'COMPLETED'];

const cedis = (value) => new Prisma.Decimal(value ?? 0).toFixed(2);
const countOf = (groups, statuses) => groups
    .filter((g) => !statuses || statuses.includes(g.status))
    .reduce((n, g) => n + g._count._all, 0);
const sumOf = (groups, column, statuses) => cedis(groups
    .filter((g) => !statuses || statuses.includes(g.status))
    .reduce((sum, g) => sum.plus(g._sum[column] ?? 0), new Prisma.Decimal(0)));

const failed = (res, err, where) => {
    logger.error({ err }, `[marketplaceFinance] ${where}`);
    return res.status(500).json({ success: false, message: 'These figures could not be loaded. Try again.' });
};

exports.getStats = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const business = await findOwnedBusiness(prisma, req.user.id, { select: { id: true } });
        if (!business) return res.status(404).json({ success: false, message: 'No business profile.' });

        const cedi = { businessProfileId: business.id, currency: 'GHS' };
        const by = (where, column) => ({ by: ['status'], where, _count: { _all: true }, ...(column ? { _sum: { [column]: true } } : {}) });
        const [escrows, orders, cediOrders, invoices, cediInvoices] = await Promise.all([
            prisma.smartEscrow.groupBy(by({ currency: 'GHS', ticket: { businessProfileId: business.id } }, 'amountGhs')),
            prisma.businessOrder.groupBy(by({ businessProfileId: business.id })),
            prisma.businessOrder.groupBy(by(cedi, 'amountGhs')),
            prisma.businessInvoice.groupBy(by({ businessProfileId: business.id })),
            prisma.businessInvoice.groupBy(by(cedi, 'billTotalGhs')),
        ]);

        return res.json({
            success: true,
            stats: {
                currency: 'GHS',
                heldGhs: sumOf(escrows, 'amountGhs', HELD),
                releasedGhs: sumOf(escrows, 'amountGhs', RELEASED),
                refundedGhs: sumOf(escrows, 'amountGhs', ['REFUNDED']),
                totalOrders: countOf(orders),
                completedOrders: countOf(orders, HANDED_OVER),
                completedOrdersGhs: sumOf(cediOrders, 'amountGhs', HANDED_OVER),
                totalInvoices: countOf(invoices),
                paidInvoices: countOf(invoices, ['PAID']),
                paidInvoicesGhs: sumOf(cediInvoices, 'billTotalGhs', ['PAID']),
            },
        });
    } catch (err) { return failed(res, err, 'stats'); }
};

exports.getTransactions = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const business = await findOwnedBusiness(prisma, req.user.id, { select: { id: true } });
        if (!business) return res.status(404).json({ success: false, message: 'No business profile.' });

        const escrows = await prisma.smartEscrow.findMany({
            where: { ticket: { businessProfileId: business.id } },
            select: {
                id: true, status: true, currency: true, amountGhs: true, createdAt: true,
                payer: { select: { id: true, username: true, azamanId: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
        });

        return res.json({
            success: true,
            transactions: escrows.map((e) => ({
                id: e.id,
                type: 'ESCROW',
                // Null, never 0, for a payment that was not kept in cedis.
                amountGhs: e.currency === 'GHS' && e.amountGhs != null ? cedis(e.amountGhs) : null,
                status: e.status,
                customer: e.payer,
                createdAt: e.createdAt,
            })),
        });
    } catch (err) { return failed(res, err, 'transactions'); }
};
