'use strict';

// A receipt is evidence for an income row, never a second source of sales.
// No receipt images, references, payer identities or receiving details leave
// this read. Only the owner can request the per-outlet comparison.
const { Prisma } = require('@prisma/client');
const { methodOf } = require('./paymentChannel');
const sources = new Map([
    ['INVOICE', 'INVOICE_OUTSIDE'], ['ORDER', 'ORDER_OUTSIDE'], ['TABLE', 'DINE_IN_OUTSIDE'],
    ['TABLE_SHARE', 'DINE_IN_SHARE_OUTSIDE'], ['STAY', 'STAY_OUTSIDE'],
    ['SEAT', 'SEAT_OUTSIDE'],
]);
const key = (type, id) => JSON.stringify([type, id]);
const empty = () => ({ count: 0, amount: new Prisma.Decimal(0) });

function compare(receipts, postings) {
    const reversed = new Set(postings.map(p => p.reversalOfId).filter(Boolean));
    const active = new Map();
    for (const p of postings) {
        if (p.reversalOfId || reversed.has(p.id)) continue;
        const k = key(p.sourceType, p.sourceId);
        const entries = active.get(k) || [];
        entries.push(p);
        active.set(k, entries);
    }
    const outlets = new Map();
    for (const r of receipts) {
        const outlet = r.outlet ?? null;
        if (!outlets.has(outlet)) outlets.set(outlet, {
            outlet, channels: new Map(), exceptions: empty(), confirmed: empty(), waiting: empty(), problem: empty(),
            matched: 0, missing: 0, duplicate: 0, mismatch: 0, unsupported: 0,
        });
        const group = outlets.get(outlet);
        const bucket = group[r.status.toLowerCase()];
        bucket.count++;
        bucket.amount = bucket.amount.plus(r.amount);
        if (r.status !== 'CONFIRMED') continue;
        const source = sources.get(r.kind);
        const entries = active.get(key(source, r.billId)) || [];
        if (!source) group.unsupported++;
        else if (!entries.length) group.missing++;
        else if (entries.length > 1) group.duplicate++;
        else if (entries[0].amountGhs == null || !new Prisma.Decimal(entries[0].amountGhs).equals(r.amount)) group.mismatch++;
        else {
            group.matched++;
            const method = methodOf(entries[0]);
            const total = group.channels.get(method) || empty();
            total.count++;
            total.amount = total.amount.plus(r.amount);
            group.channels.set(method, total);
            continue;
        }
        // Bill value needing review, not a cash shortfall or extra revenue.
        group.exceptions.count++;
        group.exceptions.amount = group.exceptions.amount.plus(r.amount);
    }
    const show = ({ count, amount }) => ({ count, amountGhs: amount.toFixed(2) });
    return [...outlets.values()].map(({ confirmed, waiting, problem, channels, exceptions, ...rest }) => ({
        matchedMethods: [...channels].sort(([a], [b]) => a.localeCompare(b))
            .map(([method, total]) => ({ method, ...show(total) })),
        unmatchedBills: show(exceptions),
        ...rest, confirmed: show(confirmed), waiting: show(waiting), problem: show(problem),
    }));
}

async function receiptReview(tx, business, test, { start, end }) {
    // Each bill has one current OutsidePayment, even after several attempts.
    // Outstanding totals describe bill values, not cash received or balances.
    const during = { gte: start, lt: end };
    const receipts = await tx.outsidePayment.findMany({
        where: { business, test, OR: [
            { status: 'CONFIRMED', confirmedAt: during },
            { status: { in: ['WAITING', 'PROBLEM'] }, updatedAt: during },
        ] },
        select: { kind: true, billId: true, status: true, outlet: true, amount: true },
        orderBy: [{ outlet: 'asc' }, { id: 'asc' }],
    });
    const ids = [...new Set(receipts.filter(r => r.status === 'CONFIRMED').map(r => r.billId))];
    const rows = [];
    // Include later corrections and earlier postings across midnight. The
    // durable reversal link identifies the cancelled entry even after reissue.
    for (let i = 0; i < ids.length; i += 500) {
        const originals = await tx.businessLedgerEntry.findMany({
            where: { businessProfileId: business, type: 'INCOME', currency: 'GHS', amount: null,
                sourceType: { in: [...sources.values()] }, sourceId: { in: ids.slice(i, i + 500) }, reversalOfId: null },
            select: { id: true, sourceType: true, sourceId: true, amountGhs: true, metadata: true },
        });
        rows.push(...originals.filter(p => test || String(p.metadata?.test) !== 'true'));
        if (originals.length) rows.push(...await tx.businessLedgerEntry.findMany({
            where: { businessProfileId: business, reversalOfId: { in: originals.map(r => r.id) } },
            select: { reversalOfId: true },
        }));
    }
    return compare(receipts, rows);
}

module.exports = { receiptReview };
