// services/businessOS/takingsService.js
// =============================================================================
// What a business took in one day, or in seven days ending on that day, in
// cedis: till, tables, orders, rooms, seats and invoices together, because it
// reads the income book (BusinessLedgerEntry) and not the orders alone.
//
//   • taken     income of the period, what was taken back in it subtracted
//   • before    the same weekday a week earlier, or the seven days before. While
//               the period still runs, only up to the same moment, so half a day
//               is never put beside a whole one
//   • corrected taken back now, for income of an earlier period. It is in `taken`
//   • givenBack money given back to customers
//   • spent     everything else written as going out
//
// Cedis only: merchants never see USDC. Rows kept in USDC are counted in
// notInCedis and never converted. Before the business existed there was nothing
// to measure: null, not "0.00". Days are Ghana days, which are UTC days.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SPANS = new Set([1, 7]);

const fail = (code, message) => Object.assign(new Error(message), { code, status: 400 });
const dayText = (date) => date.toISOString().slice(0, 10);
const zero = () => new Prisma.Decimal(0);

function parsePeriod({ date, days }, now) {
    const span = days === undefined || days === '' ? 1 : Number(days);
    if (!SPANS.has(span)) throw fail('INVALID_DAYS', 'Ask for 1 day or 7 days.');
    const today = new Date(`${dayText(now)}T00:00:00.000Z`);
    let last = today;
    if (date !== undefined && date !== '') {
        last = new Date(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00.000Z` : NaN);
        // 2026-02-30 either fails to parse or rolls over to another day.
        if (Number.isNaN(last.getTime()) || dayText(last) !== date || last.getUTCFullYear() < 2000) {
            throw fail('INVALID_DATE', 'The date must be a real day written YYYY-MM-DD, e.g. 2026-12-01.');
        }
        if (last > today) throw fail('FUTURE_DATE', 'That day has not started yet. Choose today or an earlier day.');
    }
    const end = new Date(last.getTime() + DAY_MS);
    return { span, last, start: new Date(end.getTime() - span * DAY_MS), end, inProgress: end > now };
}

// What was paid for, by how the income was written.
const KINDS = { SALES: 'TILL', DINE_IN: 'TABLE', SHOP_ORDER: 'ORDER', ROOM: 'ROOM', TRANSIT: 'TRIP', INVOICE: 'INVOICE' };
const kindOf = (row) => KINDS[row.category] || 'OTHER';

function methodOf(row) {
    const how = String(row.metadata?.paymentMethod || '').toUpperCase();
    if (how === 'CASH' || row.sourceType === 'DINE_IN_CASH') return 'CASH';
    if (how === 'BANK') return 'BANK';
    if (how === 'CARD') return 'CARD';
    if (how.startsWith('AZAMAN')) return 'AZAMAN';
    if (how === '') return 'OTHER';
    return 'MOMO';
}

/** Adds up rows under a key; the biggest first. */
function grouped(rows, keyOf, name) {
    const sums = new Map();
    for (const { row, about } of rows) {
        const key = keyOf(about);
        const at = sums.get(key) || { amount: zero(), count: 0 };
        at.amount = at.amount.plus(row.amountGhs);
        at.count += row.reversalOfId ? -1 : 1;
        sums.set(key, at);
    }
    return [...sums].filter(([, v]) => !v.amount.isZero())
        .sort(([, a], [, b]) => b.amount.comparedTo(a.amount))
        // More taken back than sold can only be of an earlier day.
        .map(([key, v]) => ({ [name]: key, amountGhs: v.amount.toFixed(2), count: Math.max(0, v.count) }));
}

function figures(rows, { start, end }, joinedAt) {
    const mine = rows.filter((r) => r.createdAt >= start && r.createdAt < end);
    if (!mine.length && joinedAt && new Date(joinedAt) >= end) return { taken: null, payments: null };
    const income = mine.filter((r) => r.type === 'INCOME');
    return {
        taken: income.reduce((sum, r) => sum.plus(r.amountGhs), zero()).toFixed(2),
        payments: Math.max(0, income.reduce((n, r) => n + (r.reversalOfId ? -1 : 1), 0)),
    };
}

async function getTakings(prisma, { businessProfileId, joinedAt = null, excludeTest = false, date, days, now = new Date() }) {
    const period = parsePeriod({ date, days }, now);
    const back = 7 * DAY_MS;
    const upTo = period.inProgress ? now : period.end;
    const current = { start: period.start, end: upTo };
    const before = { start: new Date(period.start.getTime() - back), end: new Date(upTo.getTime() - back) };

    const [loaded, notInCedis] = await Promise.all([
        prisma.businessLedgerEntry.findMany({
            where: {
                businessProfileId, currency: 'GHS', amountGhs: { not: null },
                OR: [{ createdAt: { gte: before.start, lt: before.end } }, { createdAt: { gte: period.start, lt: upTo } }],
            },
            select: { id: true, type: true, category: true, amountGhs: true, sourceType: true, metadata: true, reversalOfId: true, createdAt: true },
        }),
        prisma.businessLedgerEntry.count({
            where: { businessProfileId, type: 'INCOME', OR: [{ currency: null }, { currency: { not: 'GHS' } }], createdAt: { gte: period.start, lt: upTo } },
        }),
    ]);

    // A row that takes another back is about what that one was for.
    const known = new Map(loaded.map((r) => [r.id, r]));
    const missing = loaded.filter((r) => r.reversalOfId && !known.has(r.reversalOfId)).map((r) => r.reversalOfId);
    if (missing.length) {
        const originals = await prisma.businessLedgerEntry.findMany({
            where: { businessProfileId, id: { in: missing } },
            select: { id: true, category: true, sourceType: true, metadata: true, createdAt: true },
        });
        for (const one of originals) known.set(one.id, one);
    }

    // Reversals inherit the test flag of the original sale.
    const rows = excludeTest ? loaded.filter(r => String(r.metadata?.test) !== 'true'
        && String(known.get(r.reversalOfId)?.metadata?.test) !== 'true') : loaded;
    const mine = rows.filter((r) => r.createdAt >= period.start && r.createdAt < upTo);
    const income = mine.filter((r) => r.type === 'INCOME')
        .map((row) => ({ row, about: (row.reversalOfId && known.get(row.reversalOfId)) || row }));
    const sum = (list) => list.reduce((total, r) => total.plus(r.amountGhs), zero());
    const corrected = sum(income.filter(({ row, about }) => about !== row && about.createdAt < period.start).map(({ row }) => row));

    const step = period.span === 1 ? HOUR_MS : DAY_MS;
    const steps = [];
    for (let at = period.start.getTime(); at < period.end.getTime(); at += step) {
        const inStep = sum(income.filter(({ row }) => row.createdAt.getTime() >= at && row.createdAt.getTime() < at + step).map(({ row }) => row));
        // Not come yet is not nothing sold.
        steps.push({ at: new Date(at).toISOString(), amountGhs: at > now.getTime() ? null : inStep.toFixed(2) });
    }

    const taken = figures(rows, current, joinedAt);
    const then = figures(rows, before, joinedAt);
    return {
        from: dayText(period.start),
        to: dayText(period.last),
        days: period.span,
        inProgress: period.inProgress,
        asOf: now.toISOString(),
        currency: 'GHS',
        takenGhs: taken.taken,
        payments: taken.payments,
        before: { from: dayText(before.start), to: dayText(new Date(before.end.getTime() - 1)), until: before.end.toISOString(), takenGhs: then.taken, payments: then.payments },
        correctedGhs: corrected.toFixed(2),
        givenBackGhs: sum(mine.filter((r) => r.type === 'REFUND')).negated().toFixed(2),
        spentGhs: sum(mine.filter((r) => r.type !== 'INCOME' && r.type !== 'REFUND')).negated().toFixed(2),
        parts: grouped(income, kindOf, 'kind'),
        methods: grouped(income, methodOf, 'method'),
        steps,
        notInCedis,
    };
}

// The detailed comparison is opt-in. A worker's finance.view right does
// not grant access to a list of other outlets or their proof decisions.
async function ownerTakings(prisma, { businessProfileId, userId, date, days, now = new Date() }) {
    const period = parsePeriod({ date, days }, now);
    const denied = () => Object.assign(new Error('Only the owner can compare receipts.'), { statusCode: 403, code: 'OWNER_REQUIRED' });
    if (!businessProfileId || !userId) throw denied();
    return prisma.$transaction(async tx => {
        const business = await tx.businessProfile.findFirst({
            where: { id: businessProfileId, userId }, select: { createdAt: true, isTesting: true },
        });
        if (!business) throw denied();
        const report = await getTakings(tx, { businessProfileId, joinedAt: business.createdAt, excludeTest: !business.isTesting, date, days, now });
        report.receiptReview = await require('./receiptReview').receiptReview(tx, businessProfileId, business.isTesting, {
            start: period.start, end: period.inProgress ? now : period.end,
        });
        report.testing = business.isTesting;
        return report;
    }, { isolationLevel: 'RepeatableRead' });
}

module.exports = { getTakings, ownerTakings };
