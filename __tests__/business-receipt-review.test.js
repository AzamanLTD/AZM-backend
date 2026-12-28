'use strict';

const { ownerTakings } = require('../services/businessOS/takingsService');
const now = new Date('2026-12-28T14:00:00Z');
const input = { businessProfileId: 'shop', userId: 41, now };
const confirmed = (billId, amount, outlet = 'A', kind = 'ORDER') => ({ billId, amount, outlet, kind, status: 'CONFIRMED' });
const posting = (id, sourceId, amountGhs, extra = {}) => ({
    id, sourceId, amountGhs, type: 'INCOME', sourceType: 'ORDER_OUTSIDE', category: 'SHOP_ORDER',
    createdAt: new Date('2026-12-28T00:00:00Z'), ...extra,
});

function fixture(receipts, entries) {
    const tx = {
        businessProfile: { findFirst: jest.fn(async () => ({ createdAt: new Date('2025-01-01'), isTesting: false })) },
        outsidePayment: { findMany: jest.fn(async () => receipts) },
        businessLedgerEntry: {
            count: jest.fn(async () => 0),
            findMany: jest.fn(async ({ where }) => {
                expect(where.businessProfileId).toBe('shop');
                if (where.OR) return entries.filter(r => where.OR.some(q =>
                    r.createdAt >= q.createdAt.gte && r.createdAt < q.createdAt.lt));
                if (where.reversalOfId) return entries.filter(r => where.reversalOfId.in.includes(r.reversalOfId));
                if (where.id) return entries.filter(r => where.id.in.includes(r.id));
                return entries.filter(r => !r.reversalOfId && where.sourceId.in.includes(r.sourceId));
            }),
        },
    };
    return { tx, $transaction: jest.fn(fn => fn(tx)) };
}

test('one sale, a partial refund and a cost stay distinct from the receipt review', async () => {
    const db = fixture([
        confirmed('paid', '100.10'),
        { ...confirmed('review', '8.23'), status: 'WAITING' },
        { ...confirmed('other', '90.10', 'B'), status: 'PROBLEM' },
    ], [
        posting('a', 'paid', '100.10'),
        posting('b', 'refund', '-12.34', { type: 'REFUND', sourceType: 'OUTSIDE_REFUND' }),
        posting('c', 'rent', '-4.50', { type: 'RENT', sourceType: 'MANUAL' }),
        posting('future', 'later', '999.00', { createdAt: new Date('2026-12-28T14:01:00Z') }),
    ]);
    const result = await ownerTakings(db, input);
    expect(result).toMatchObject({ takenGhs: '100.10', payments: 1, givenBackGhs: '12.34', spentGhs: '4.50' });
    expect(result.receiptReview).toMatchObject([
        { outlet: 'A', confirmed: { count: 1, amountGhs: '100.10' }, matched: 1, waiting: { count: 1, amountGhs: '8.23' } },
        { outlet: 'B', problem: { count: 1, amountGhs: '90.10' }, matched: 0 },
    ]);
    const { where, select } = db.tx.outsidePayment.findMany.mock.calls[0][0];
    const range = { gte: new Date('2026-12-28T00:00:00Z'), lt: now };
    expect(where).toMatchObject({ business: 'shop', test: false, OR: [{ confirmedAt: range }, { updatedAt: range }] });
    expect(Object.keys(select).sort()).toEqual(['amount','billId','kind','outlet','status']);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
});

test('reversal and reissue, duplicate entries, wrong amounts and identical IDs across kinds', async () => {
    const db = fixture([
        confirmed('same', '10'), confirmed('same', '20', null, 'SEAT'),
        confirmed('duplicate', '8'), confirmed('wrong', '1.01'), confirmed('absent', '5'),
    ], [
        posting('old', 'same', '10'), posting('undo', 'same', '-10', { reversalOfId: 'old' }),
        posting('new', 'same', '10'), posting('seat', 'same', '20', { sourceType: 'SEAT_OUTSIDE' }),
        posting('x', 'duplicate', '8'), posting('y', 'duplicate', '8'), posting('z', 'wrong', '1'),
    ]);
    const result = await ownerTakings(db, input);
    expect(result.receiptReview).toMatchObject([
        { outlet: 'A', matched: 1, duplicate: 1, mismatch: 1, missing: 1 },
        { outlet: null, matched: 1 },
    ]);
});

test('a worker cannot read receipt totals through the owner comparison', async () => {
    const db = fixture([], []);
    db.tx.businessProfile.findFirst.mockResolvedValue(null);
    await expect(ownerTakings(db, input)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.tx.businessProfile.findFirst.mock.calls[0][0].where).toEqual({ id: 'shop', userId: 41 });
    expect(db.tx.outsidePayment.findMany).not.toHaveBeenCalled();
    expect(db.tx.businessLedgerEntry.findMany).not.toHaveBeenCalled();
});

test('midnight has an empty live interval and excludes future activity', async () => {
    const db = fixture([], [posting('later', 'late', '100')]);
    const report = await ownerTakings(db, { ...input, now: new Date('2026-12-28T00:00:00Z') });
    expect(report.takenGhs).toBe('0.00');
    expect(report.receiptReview).toEqual([]);
    expect(db.tx.businessLedgerEntry.findMany).toHaveBeenCalledTimes(1);
});

test.each(['businessProfileId', 'userId'])('missing %s cannot broaden an ownership lookup', async field => {
    const db = fixture([], []);
    await expect(ownerTakings(db, { ...input, [field]: undefined })).rejects.toMatchObject({ statusCode: 403 });
    expect(db.$transaction).not.toHaveBeenCalled();
});

test('live invoice matching excludes test income and its unmarked corrections', async () => {
    const db = fixture([confirmed('bill', '50', 'office', 'INVOICE')], [
        posting('real', 'bill', '50', { sourceType: 'INVOICE_OUTSIDE' }),
        posting('test', 'bill', '50', { sourceType: 'INVOICE_OUTSIDE', metadata: { test: true } }),
        posting('old', 'prior', '12', { metadata: { test: true }, createdAt: new Date('2025-01-01') }),
        posting('reverse', 'prior', '-12', { reversalOfId: 'old' }),
    ]);
    const result = await ownerTakings(db, input);
    expect(result).toMatchObject({ takenGhs: '50.00', payments: 1, receiptReview: [{ matched: 1, duplicate: 0 }] });
});

test('outlet channels count only uniquely matched sales and preserve unknown payment labels as OTHER', async () => {
    const sale = (id, amount, paymentMethod) => posting(id, id, amount, { metadata: { paymentMethod } });
    const db = fixture([
        confirmed('a', '10.10'), confirmed('b', '20.21'), confirmed('c', '0.01'),
        confirmed('d', '2.50', 'B'), confirmed('e', '3.98'), confirmed('f', '8.00'),
        confirmed('g', '1.01', 'A', 'OTHER'), confirmed('h', '1.00'),
        { ...confirmed('waiting', '9'), status: 'WAITING' },
    ], [
        sale('a', '10.10', 'MTN'), sale('b', '20.21', 'momo'), sale('c', '0.01', 'private note'),
        sale('d', '2.50', 'bank transfer'), sale('e', '3.97', 'CARD'),
        sale('h', '1.00', 'CASH'), posting('again', 'h', '1.00'),
    ]);
    const report = await ownerTakings(db, input);
    expect(report.receiptReview).toMatchObject([
        { outlet: 'A', matched: 3, confirmed: { amountGhs: '44.31' },
            matchedMethods: [{ method: 'MOMO', count: 2, amountGhs: '30.31' },
                { method: 'OTHER', count: 1, amountGhs: '0.01' }],
            unmatchedBills: { count: 4, amountGhs: '13.99' } },
        { outlet: 'B', matchedMethods: [{ method: 'BANK', count: 1, amountGhs: '2.50' }] },
    ]);
    expect(report.methods).toContainEqual({ method: 'OTHER', count: 2, amountGhs: '1.01' });
    expect(JSON.stringify(report)).not.toContain('private note');
});
