/**
 * Shared bills: the split arithmetic (services/sharedBillService), without a
 * database. Every split adds up to the bill exactly, to the pesewa.
 */
const { Prisma } = require('@prisma/client');
const svc = require('../services/sharedBillService');

const D = (v) => new Prisma.Decimal(v);
const people = [{ userId: 1, role: 'HOST' }, { userId: 2, role: 'GUEST' }, { userId: 3, role: 'GUEST' }];
const tab = (items) => ({ id: 'tab', customerId: 1, items });
const totals = (subtotal, tax) => ({ subtotal: D(subtotal), taxTotal: D(tax), total: D(subtotal).plus(tax) });
const sum = (shares) => shares.reduce((a, s) => a.plus(s.amount), D(0)).toFixed(2);
const amounts = (shares) => Object.fromEntries(shares.map((s) => [s.userId, s.amount.toFixed(2)]));

describe('shared bill splits', () => {
    test('even: parts differ by at most a pesewa, the first get the extra', () => {
        expect(svc.splitEven(1000n, 3)).toEqual([334n, 333n, 333n]);
        expect(svc.splitEven(2n, 3)).toEqual([1n, 1n, 0n]);
        const shares = svc.computeShares({ mode: 'EVEN', tab: tab([]), people, totals: totals('100.00', '0.01') });
        expect(amounts(shares)).toEqual({ 1: '33.34', 2: '33.34', 3: '33.33' });
        expect(sum(shares)).toBe('100.01');
    });

    test('a person whose part is zero gets no share', () => {
        const shares = svc.computeShares({ mode: 'EVEN', tab: tab([]), people, totals: totals('0.02', '0') });
        expect(amounts(shares)).toEqual({ 1: '0.01', 2: '0.01' });
    });

    test('proportional allocation always adds up', () => {
        for (const [total, weights] of [[7n, [500n, 300n, 200n]], [1n, [1n, 1n]], [999n, [3n, 3n, 3n]], [410n, [1486n, 1250n]]]) {
            const parts = svc.allocateProportional(total, weights);
            expect(parts.reduce((a, b) => a + b, 0n)).toBe(total);
        }
        expect(svc.allocateProportional(7n, [500n, 300n, 200n])).toEqual([4n, 2n, 1n]);
    });

    test('by item: own lines, a waiter\'s line shared, explicit assignment, tax in proportion', () => {
        const items = [
            { id: 'a', name: 'Jollof', quantity: 1, lineTotalGhs: '12.35', addedBy: 1 },
            { id: 'b', name: 'Banku', quantity: 1, lineTotalGhs: '10.00', addedBy: 2 },
            { id: 'c', name: 'Kelewele', quantity: 1, lineTotalGhs: '5.01', addedBy: 99 },
            { id: 'd', name: 'Sobolo', quantity: 2, lineTotalGhs: '8.00', addedBy: 3 },
        ];
        const shares = svc.computeShares({
            mode: 'BY_ITEM', tab: tab(items), people, totals: totals('35.36', '5.30'),
            assignments: { d: [2, 3] },
        });
        expect(sum(shares)).toBe('40.66');
        const host = shares.find((s) => s.userId === 1);
        expect(host.breakdown.map((b) => b.name)).toEqual(['Jollof', 'Kelewele', 'Tax']);
        const guest3 = shares.find((s) => s.userId === 3);
        expect(guest3.breakdown.find((b) => b.name === 'Sobolo')).toMatchObject({ amountGhs: '4.00', sharedWith: 2 });
    });

    test('by item refuses lines given to someone not at the table, or unknown lines', () => {
        const items = [{ id: 'a', name: 'Jollof', quantity: 1, lineTotalGhs: '12.35', addedBy: 1 }];
        expect(() => svc.computeShares({ mode: 'BY_ITEM', tab: tab(items), people, totals: totals('12.35', '0'), assignments: { a: [42] } }))
            .toThrow(expect.objectContaining({ code: 'NOT_AT_TABLE' }));
        expect(() => svc.computeShares({ mode: 'BY_ITEM', tab: tab(items), people, totals: totals('12.35', '0'), assignments: { zz: [1] } }))
            .toThrow(expect.objectContaining({ code: 'UNKNOWN_ITEM' }));
    });

    test('custom: must add up exactly, two decimals at most, people at the table, once each', () => {
        const t = totals('31.46', '0');
        const ok = svc.computeShares({ mode: 'CUSTOM', tab: tab([]), people, totals: t, amounts: [{ userId: 1, amountGhs: '20.00' }, { userId: 3, amountGhs: '11.46' }] });
        expect(amounts(ok)).toEqual({ 1: '20.00', 3: '11.46' });
        const short = () => svc.computeShares({ mode: 'CUSTOM', tab: tab([]), people, totals: t, amounts: [{ userId: 1, amountGhs: '20.00' }, { userId: 2, amountGhs: '11.45' }] });
        expect(short).toThrow(expect.objectContaining({ code: 'AMOUNTS_DO_NOT_ADD_UP', httpStatus: 422, differenceGhs: '0.01' }));
        expect(() => svc.computeShares({ mode: 'CUSTOM', tab: tab([]), people, totals: t, amounts: [{ userId: 1, amountGhs: '31.455' }] }))
            .toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
        expect(() => svc.computeShares({ mode: 'CUSTOM', tab: tab([]), people, totals: t, amounts: [{ userId: 9, amountGhs: '31.46' }] }))
            .toThrow(expect.objectContaining({ code: 'NOT_AT_TABLE' }));
        expect(() => svc.computeShares({ mode: 'CUSTOM', tab: tab([]), people, totals: t, amounts: [{ userId: 1, amountGhs: '15.73' }, { userId: 1, amountGhs: '15.73' }] }))
            .toThrow(expect.objectContaining({ code: 'DUPLICATE_PERSON' }));
        expect(() => svc.computeShares({ mode: 'CUSTOM', tab: tab([]), people, totals: t, amounts: [{ userId: 1, amountGhs: 31.46 }] }))
            .not.toThrow();
    });

    test('whole: the host pays it all', () => {
        expect(amounts(svc.computeShares({ mode: 'WHOLE', tab: tab([]), people, totals: totals('9.99', '0') }))).toEqual({ 1: '9.99' });
    });

    test('the switch is off when the client has no settings model or the row says so', async () => {
        expect(await svc.isEnabled({})).toBe(false);
        expect(await svc.isEnabled({ globalSettings: { findUnique: async () => ({ sharedBillsEnabled: false }) } })).toBe(false);
        expect(await svc.isEnabled({ globalSettings: { findUnique: async () => null } })).toBe(false);
        expect(await svc.isEnabled({ globalSettings: { findUnique: async () => ({ sharedBillsEnabled: true }) } })).toBe(true);
    });
});
