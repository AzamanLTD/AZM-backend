// services/restaurantReportService.js
// =============================================================================
// The restaurant's reports (2026-12-08): what the owner asks at the end of a
// day or a week.
//
//   • covers      — people served: the party size the waiter or counter
//                   entered, else the Azaman guests on the bill (at least 1);
//   • table turns — bills per table, and how long a table stays taken
//                   (opened to paid);
//   • sellers     — best and worst dishes by quantity, with their cedi sales;
//                   a dish on the menu that nobody ordered is the worst;
//   • waiters     — bills, covers and cedi sales per waiter (the waiter on the
//                   bill when it was paid; "No waiter" when nobody took it).
//
// Paid bills only (DineInTab status PAID, in cash or directly, or CLOSED, in
// Azaman), by the time they were paid, in
// cedis only: merchants never see USDC. An older bill kept in USDC is counted
// as "not in these figures", never converted. Money is summed in integer
// pesewas and published as "123.45" strings.
// =============================================================================
'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 92;
const MAX_BILLS = 20000;
const TOP = 5;

const fail = (code, message, statusCode = 422) => Object.assign(new Error(message), { code, statusCode });

function toPesewas(value) {
    if (value == null) return null;
    const n = Number(String(value));
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100);
}
const ghs = (p) => (p == null ? null : (p / 100).toFixed(2));

function parseRange(from, to, now = new Date()) {
    const parse = (v) => {
        if (v == null || v === '') return null;
        const d = new Date(String(v));
        if (Number.isNaN(d.getTime())) throw fail('INVALID_RANGE', 'Dates must be ISO dates, e.g. 2026-12-01.');
        return d;
    };
    const end = parse(to) || now;
    const start = parse(from) || new Date(end.getTime() - DEFAULT_DAYS * DAY_MS);
    if (start >= end) throw fail('INVALID_RANGE', 'The start must be before the end.');
    if (end.getTime() - start.getTime() > MAX_DAYS * DAY_MS) {
        throw fail('INVALID_RANGE', `A report covers at most ${MAX_DAYS} days.`);
    }
    return { start, end };
}

function coversOf(tab) {
    if (Number.isInteger(tab.partySize) && tab.partySize > 0) return tab.partySize;
    return Math.max(1, (tab.customerId != null ? 1 : 0) + (tab._count?.guests || 0));
}

// The bill's cedi amount: its grand total, else the sum of its lines; null
// when a line has no cedi amount (never guessed).
function billPesewas(tab) {
    const grand = toPesewas(tab.grandTotalGhs);
    if (grand != null) return grand;
    let total = 0;
    for (const i of tab.items || []) {
        const p = toPesewas(i.lineTotalGhs);
        if (p == null) return null;
        total += p;
    }
    return total;
}

/**
 * Pure: the report from paid bills, the menu and the tables. Exported for
 * the unit tests.
 */
function buildReport({ tabs, dishes, tables, names, start, end, truncated = false }) {
    const cedi = tabs.filter((t) => t.currency === 'GHS');
    const uncounted = tabs.length - cedi.length;
    const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY_MS));

    let sales = 0;
    let unknownBills = 0;
    let covers = 0;
    let seatedMinutes = 0;
    let seatedCount = 0;
    const byTable = new Map();
    const byDish = new Map();
    const byWaiter = new Map();

    for (const t of cedi) {
        const bill = billPesewas(t);
        const c = coversOf(t);
        covers += c;
        if (bill == null) unknownBills += 1; else sales += bill;

        const minutes = t.openedAt && t.closedAt
            ? Math.max(0, Math.round((new Date(t.closedAt) - new Date(t.openedAt)) / 60000))
            : null;
        if (minutes != null) { seatedMinutes += minutes; seatedCount += 1; }

        if (t.tableId) {
            const row = byTable.get(t.tableId) || { tableId: t.tableId, label: t.table?.label || null, bills: 0, covers: 0, minutes: 0, timed: 0, sales: 0 };
            row.bills += 1;
            row.covers += c;
            if (minutes != null) { row.minutes += minutes; row.timed += 1; }
            if (bill != null) row.sales += bill;
            byTable.set(t.tableId, row);
        }

        for (const i of t.items || []) {
            const key = i.productId || `name:${i.name}`;
            const row = byDish.get(key) || { productId: i.productId || null, name: i.name, quantity: 0, sales: 0, unpriced: 0 };
            row.quantity += Number(i.quantity) || 0;
            const p = toPesewas(i.lineTotalGhs);
            if (p == null) row.unpriced += Number(i.quantity) || 0; else row.sales += p;
            byDish.set(key, row);
        }

        const wKey = t.waiterUserId == null ? 'none' : String(t.waiterUserId);
        const w = byWaiter.get(wKey) || { userId: t.waiterUserId ?? null, bills: 0, covers: 0, sales: 0, unknownBills: 0 };
        w.bills += 1;
        w.covers += c;
        if (bill == null) w.unknownBills += 1; else w.sales += bill;
        byWaiter.set(wKey, w);
    }

    // Menu dishes nobody ordered are the worst sellers there are.
    for (const d of dishes || []) {
        if (!byDish.has(d.id)) byDish.set(d.id, { productId: d.id, name: d.name, quantity: 0, sales: 0, unpriced: 0 });
    }
    const dishRow = (r) => ({ productId: r.productId, name: r.name, quantity: r.quantity, salesGhs: ghs(r.sales), unpricedQuantity: r.unpriced });
    const sold = [...byDish.values()];
    const best = sold.filter((r) => r.quantity > 0)
        .sort((a, b) => b.quantity - a.quantity || b.sales - a.sales || a.name.localeCompare(b.name))
        .slice(0, TOP);
    const bestKeys = new Set(best.map((r) => r.productId || `name:${r.name}`));
    const worst = sold.filter((r) => !bestKeys.has(r.productId || `name:${r.name}`))
        .sort((a, b) => a.quantity - b.quantity || a.sales - b.sales || a.name.localeCompare(b.name))
        .slice(0, TOP);

    const tableCount = (tables || []).length;
    const atTables = [...byTable.values()].reduce((s, r) => s + r.bills, 0);
    const tableRows = (tables || []).map((tb) => {
        const r = byTable.get(tb.id) || { bills: 0, covers: 0, minutes: 0, timed: 0, sales: 0 };
        return {
            tableId: tb.id,
            label: tb.label,
            bills: r.bills,
            covers: r.covers,
            averageMinutes: r.timed ? Math.round(r.minutes / r.timed) : null,
            salesGhs: ghs(r.sales),
        };
    }).sort((a, b) => b.bills - a.bills || String(a.label).localeCompare(String(b.label)));

    const waiters = [...byWaiter.values()].map((w) => ({
        userId: w.userId,
        name: w.userId == null ? null : (names.get(w.userId) || null),
        bills: w.bills,
        covers: w.covers,
        salesGhs: ghs(w.sales),
        averageBillGhs: w.bills - w.unknownBills > 0 ? ghs(Math.round(w.sales / (w.bills - w.unknownBills))) : null,
        billsWithoutCediAmount: w.unknownBills,
    })).sort((a, b) => Number(b.salesGhs) - Number(a.salesGhs) || b.bills - a.bills);

    const counted = cedi.length - unknownBills;
    return {
        range: { from: start.toISOString(), to: end.toISOString(), days },
        currency: 'GHS',
        bills: cedi.length,
        salesGhs: ghs(sales),
        billsWithoutCediAmount: unknownBills,
        billsNotInCedi: uncounted,
        truncated,
        covers,
        averageBillGhs: counted > 0 ? ghs(Math.round(sales / counted)) : null,
        averagePerCoverGhs: covers > 0 && unknownBills === 0 ? ghs(Math.round(sales / covers)) : null,
        turns: {
            tables: tableCount,
            billsAtTables: atTables,
            perTable: tableCount ? Number((atTables / tableCount).toFixed(2)) : null,
            perTablePerDay: tableCount ? Number((atTables / tableCount / days).toFixed(2)) : null,
            averageMinutes: seatedCount ? Math.round(seatedMinutes / seatedCount) : null,
            byTable: tableRows,
        },
        sellers: { best: best.map(dishRow), worst: worst.map(dishRow) },
        waiters,
    };
}

async function readReport(prisma, { businessProfileId, from, to, locationId = null, now }) {
    const { start, end } = parseRange(from, to, now);
    const where = {
        businessProfileId,
        status: { in: ['CLOSED', 'PAID'] },
        closedAt: { gte: start, lt: end },
        ...(locationId ? { locationId } : {}),
    };
    const tabs = await prisma.dineInTab.findMany({
        where,
        select: {
            id: true,
            tableId: true,
            customerId: true,
            currency: true,
            openedAt: true,
            closedAt: true,
            grandTotalGhs: true,
            partySize: true,
            waiterUserId: true,
            table: { select: { label: true } },
            items: { select: { productId: true, name: true, quantity: true, lineTotalGhs: true } },
            _count: { select: { guests: { where: { status: { not: 'REMOVED' } } } } },
        },
        orderBy: { closedAt: 'asc' },
        take: MAX_BILLS + 1,
    });
    const truncated = tabs.length > MAX_BILLS;
    if (truncated) tabs.length = MAX_BILLS;

    const [dishes, tables] = await Promise.all([
        prisma.businessProduct.findMany({
            where: { businessProfileId, isActive: true },
            select: { id: true, name: true },
        }),
        prisma.businessTable.findMany({
            where: {
                isActive: true,
                location: { businessProfileId },
                ...(locationId ? { locationId } : {}),
            },
            select: { id: true, label: true },
        }),
    ]);
    const ids = [...new Set(tabs.map((t) => t.waiterUserId).filter((v) => v != null))];
    const users = ids.length
        ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true } })
        : [];
    const names = new Map(users.map((u) => [u.id, u.username]));
    return buildReport({ tabs, dishes, tables, names, start, end, truncated });
}

module.exports = { readReport, buildReport, parseRange, MAX_DAYS, _internal: { coversOf, billPesewas, toPesewas } };
