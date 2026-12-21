// services/businessOrderReportService.js
// =============================================================================
// The order report for one day, beside the same day of the month before, and
// the month up to that day beside the same stretch of the month before.
//
//   • orders     placed in the period (createdAt), whatever became of them;
//   • completed  completed in the period, whenever they were placed. A
//                completed row with no completedAt (written before it was
//                recorded) counts on the day it was placed, as in the revenue
//                chart (businessOrderService _getRevenueByDay);
//   • revenueGhs the cedi amounts of those completed orders, an exact string.
//
// Cedis only: merchants never see USDC. A completed order with no usable cedi
// amount is counted in completedWithoutCedi, never converted. When none of the
// completed orders has one, revenueGhs is null, not "0.00".
//
// A period that ended before the business joined, with nothing in it, is null
// throughout: there was nothing to measure.
//
// Days are Ghana days. Ghana is UTC+0 all year, so they are UTC days.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_YEAR = 2000;

const fail = (code, message) => Object.assign(new Error(message), { code, statusCode: 422 });
const dayText = (date) => date.toISOString().slice(0, 10);
const nextDay = (date) => new Date(date.getTime() + DAY_MS);

/** The day asked for as its first instant; today in Ghana when none is given. */
function parseDay(raw, now) {
    const today = new Date(`${dayText(now)}T00:00:00.000Z`);
    if (raw === undefined || raw === '') return { day: today, inProgress: true };
    const invalid = () => fail('INVALID_DATE', 'The date must be a real day written YYYY-MM-DD, e.g. 2026-12-01.');
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw invalid();
    const day = new Date(`${raw}T00:00:00.000Z`);
    // 2026-02-30 either fails to parse or rolls over to another day.
    if (Number.isNaN(day.getTime()) || dayText(day) !== raw || day.getUTCFullYear() < MIN_YEAR) throw invalid();
    if (day > today) throw fail('FUTURE_DATE', 'That day has not started yet. Choose today or an earlier day.');
    return { day, inProgress: day.getTime() === today.getTime() };
}

/** The same day of the month before, or that month's last day when it is shorter. */
function sameDayLastMonth(day) {
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth();
    const lastOfPrevious = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return new Date(Date.UTC(year, month - 1, Math.min(day.getUTCDate(), lastOfPrevious)));
}

const firstOfMonth = (day) => new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));

// The three reads behind one period's figures: [start, end).
function periodReads(prisma, businessProfileId, { start, end }) {
    const during = { gte: start, lt: end };
    const completed = {
        businessProfileId,
        status: 'COMPLETED',
        OR: [{ completedAt: during }, { completedAt: null, createdAt: during }],
    };
    return [
        prisma.businessOrder.count({ where: { businessProfileId, createdAt: during } }),
        prisma.businessOrder.count({ where: completed }),
        // Only a row whose cedi amount is unambiguous (businessOrderCurrency
        // readOrderAmount): tagged GHS, with a GHS amount and no other.
        prisma.businessOrder.aggregate({
            where: { ...completed, currency: 'GHS', amountGhs: { not: null }, amountUsdc: null },
            _count: { _all: true },
            _sum: { amountGhs: true },
        }),
    ];
}

function periodFigures([orders, completed, cedi], { end }, joinedAt) {
    if (orders === 0 && completed === 0 && joinedAt && new Date(joinedAt) >= end) {
        return { orders: null, completed: null, revenueGhs: null, completedWithoutCedi: null };
    }
    const counted = cedi._count._all;
    return {
        orders,
        completed,
        revenueGhs: completed > 0 && counted === 0
            ? null
            : new Prisma.Decimal(String(cedi._sum.amountGhs ?? 0)).toFixed(2),
        completedWithoutCedi: completed - counted,
    };
}

const beside = (current, previous) => ({
    ...current,
    previousOrders: previous.orders,
    previousCompleted: previous.completed,
    previousRevenueGhs: previous.revenueGhs,
    previousCompletedWithoutCedi: previous.completedWithoutCedi,
});

async function getOrderReport(prisma, { businessProfileId, joinedAt = null, date, now = new Date() }) {
    const { day, inProgress } = parseDay(date, now);
    const previousDay = sameDayLastMonth(day);
    const periods = [
        { start: day, end: nextDay(day) },
        { start: previousDay, end: nextDay(previousDay) },
        { start: firstOfMonth(day), end: nextDay(day) },
        { start: firstOfMonth(previousDay), end: nextDay(previousDay) },
    ];
    // One snapshot, so an order completing meanwhile cannot make the counts
    // and the total disagree.
    const rows = await prisma.$transaction(
        periods.flatMap((period) => periodReads(prisma, businessProfileId, period)),
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const [current, previous, month, previousMonth] = periods
        .map((period, i) => periodFigures(rows.slice(i * 3, i * 3 + 3), period, joinedAt));

    return {
        date: dayText(day),
        previousDate: dayText(previousDay),
        inProgress,
        asOf: now.toISOString(),
        currency: 'GHS',
        ...beside(current, previous),
        monthToDate: {
            from: dayText(periods[2].start),
            to: dayText(day),
            previousFrom: dayText(periods[3].start),
            previousTo: dayText(previousDay),
            ...beside(month, previousMonth),
        },
    };
}

module.exports = { getOrderReport };
