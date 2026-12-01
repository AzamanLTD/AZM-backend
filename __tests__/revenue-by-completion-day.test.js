// =============================================================================
// The 30-day revenue chart counts a sale on the day it completed.
//
// revenueByDay grouped completed orders by createdAt (when the order was
// placed), so an order placed on the 1st and completed on the 5th showed as
// the 1st's revenue, and one placed before the 30-day window but completed
// inside it was left off the chart. BusinessOrder.completedAt is written with
// the COMPLETED status; the series now groups and windows on it, falling back
// to createdAt for completed rows written before it was recorded.
// business-revenue-by-day-currency.pg.test.js runs it on PostgreSQL.
// =============================================================================

jest.mock('../services/webhookEmitter', () => ({ emitWebhookEvent: jest.fn() }));

const { getBusinessStats } = require('../services/businessOrderService');

test('the series groups and windows completed orders by completion time', async () => {
    const prisma = {
        businessOrder: {
            count: jest.fn().mockResolvedValue(0),
            aggregate: jest.fn().mockResolvedValue({ _sum: { amountUsdc: null } }),
            findMany: jest.fn().mockResolvedValue([]),
        },
        businessInvoice: { count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({ _sum: { billTotalUsdc: null } }) },
        $queryRaw: jest.fn().mockResolvedValue([]),
    };
    await getBusinessStats(prisma, { businessProfileId: 'biz-1' });

    const sqls = prisma.$queryRaw.mock.calls.map(([strings]) => strings.join('?').replace(/\s+/g, ' '));
    const series = sqls.find((s) => s.includes('DATE_TRUNC'));
    expect(series).toContain(`DATE_TRUNC('day', COALESCE("completedAt", "createdAt")) AS date`);
    expect(series).toContain(`AND COALESCE("completedAt", "createdAt") >= ?`);
    expect(series).not.toMatch(/AND "createdAt" >= \?/);
});
