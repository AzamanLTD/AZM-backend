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

    test('by item (the default): own lines, a waiter\x27s line shared, a line two people had, tax in proportion', () => {
        const items = [
            { id: 'a', name: 'Jollof', quantity: 1, lineTotalGhs: '12.35', addedBy: 1 },
            { id: 'b', name: 'Banku', quantity: 1, lineTotalGhs: '10.00', addedBy: 2 },
            { id: 'c', name: 'Kelewele', quantity: 1, lineTotalGhs: '5.01', addedBy: 99 },
            { id: 'd', name: 'Sobolo', quantity: 2, lineTotalGhs: '8.00', addedBy: 3 },
        ];
        const shares = svc.computeShares({
            mode: 'BY_ITEM', tab: tab(items), people, totals: totals('35.36', '5.30'),
            claims: { d: [2, 3] },
        });
        expect(sum(shares)).toBe('40.66');
        const host = shares.find((s) => s.userId === 1);
        expect(host.breakdown.map((b) => b.name)).toEqual(['Jollof', 'Kelewele', 'Tax']);
        const guest3 = shares.find((s) => s.userId === 3);
        expect(guest3.breakdown.find((b) => b.name === 'Sobolo')).toMatchObject({ amountGhs: '4.00', sharedWith: 2 });
    });

    test('by item with no choices: each pays what they ordered; nobody waits for a split', () => {
        const items = [
            { id: 'a', name: 'Jollof', quantity: 1, lineTotalGhs: '85.00', addedBy: 1 },
            { id: 'b', name: 'Banku', quantity: 1, lineTotalGhs: '110.00', addedBy: 2 },
            { id: 'c', name: 'Sobolo', quantity: 1, lineTotalGhs: '25.00', addedBy: 3 },
        ];
        const shares = svc.computeShares({ mode: 'BY_ITEM', tab: tab(items), people, totals: totals('220.00', '0') });
        expect(amounts(shares)).toEqual({ 1: '85.00', 2: '110.00', 3: '25.00' });
    });

    test('a line nobody had, or had only by someone not at the table, is shared by the table', () => {
        const items = [
            { id: 'a', name: 'Platter', quantity: 1, lineTotalGhs: '10.00', addedBy: 1 },
            { id: 'b', name: 'Water', quantity: 1, lineTotalGhs: '3.00', addedBy: 2 },
        ];
        const shares = svc.computeShares({
            mode: 'BY_ITEM', tab: tab(items), people, totals: totals('13.00', '0'),
            claims: { a: [], b: [42] },
        });
        // 10.00 / 3 = 3.34, 3.33, 3.33 and 3.00 / 3 = 1.00 each.
        expect(amounts(shares)).toEqual({ 1: '4.34', 2: '4.33', 3: '4.33' });
    });

    test('after a payment: the paid share never changes; what is left falls on people still to pay', () => {
        const items = [
            { id: 'a', name: 'Jollof', quantity: 1, lineTotalGhs: '12.35', addedBy: 1 },
            { id: 'b', name: 'Banku', quantity: 1, lineTotalGhs: '10.00', addedBy: 2 },
            { id: 'c', name: 'Kelewele', quantity: 1, lineTotalGhs: '6.00', addedBy: 99 },
            { id: 'd', name: 'Sobolo', quantity: 1, lineTotalGhs: '4.00', addedBy: 3 },
        ];
        const t = totals('32.35', '3.24');
        const before = svc.byItemParts({ tab: tab(items), people, totals: t, claims: {} });
        const guest2 = before.find((p) => p.userId === 2);
        // Guest 2 pays: Banku, a third of the waiter's Kelewele, and tax.
        const paidShares = [{ userId: 2, status: 'PAID', amountGhs: (Number(guest2.pesewas) / 100).toFixed(2), breakdown: guest2.breakdown }];
        // Then guest 3 marks the Sobolo as shared. Guest 2 has paid, so it is
        // shared by the two still to pay; the Kelewele, already paid on,
        // stays a third each.
        const after = svc.byItemParts({ tab: tab(items), people, totals: t, claims: { d: [] }, paidShares });
        expect(after.map((p) => p.userId)).toEqual([1, 3]);
        expect(after.reduce((a, p) => a + Number(p.pesewas), 0) + Number(guest2.pesewas)).toBe(3559);
        const host = after.find((p) => p.userId === 1);
        expect(host.breakdown.find((b) => b.name === 'Sobolo')).toMatchObject({ amountGhs: '2.00', sharedWith: 2 });
        expect(after.find((p) => p.userId === 3).breakdown.find((b) => b.name === 'Kelewele')).toMatchObject({ amountGhs: '2.00', sharedWith: 3 });
    });

    test('line owners keep the table order, so the odd pesewa is predictable', () => {
        const claims = new Map([['x', [3, 1]]]);
        const { owners, shared } = svc.lineOwners({ id: 'x', addedBy: 3 }, { claims, everyone: [1, 2, 3], unpaid: [1, 2, 3], locked: new Set() });
        expect(owners).toEqual([1, 3]);
        expect(shared).toBe(false);
    });

    test('a mode that is not BY_ITEM, EVEN or CUSTOM is refused', () => {
        expect(() => svc.computeShares({ mode: 'WHOLE', tab: tab([]), people, totals: totals('9.99', '0') }))
            .toThrow(expect.objectContaining({ code: 'INVALID_SPLIT_MODE' }));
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

    test('the switch is off when the client has no settings model or the row says so', async () => {
        expect(await svc.isEnabled({})).toBe(false);
        expect(await svc.isEnabled({ globalSettings: { findUnique: async () => ({ sharedBillsEnabled: false }) } })).toBe(false);
        expect(await svc.isEnabled({ globalSettings: { findUnique: async () => null } })).toBe(false);
        expect(await svc.isEnabled({ globalSettings: { findUnique: async () => ({ sharedBillsEnabled: true }) } })).toBe(true);
    });
});
