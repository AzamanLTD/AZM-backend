// __tests__/dine-in-ghs-cash-close-refusals.test.js
// =============================================================================
// A GHS cash close is only as true as its cedi prices.
//
// The close summed whichever line columns the CLIENT-chosen currency named. In
// GHS mode a line with no cedi price counted as zero, so the tab was marked
// PAID with a total equal to the tip. Now:
//   • a line with no exact GHS price refuses the close (GHS_PRICE_UNAVAILABLE),
//     nothing recorded;
//   • a requested currency that contradicts the tab's own currency refuses
//     (CURRENCY_MISMATCH);
//   • the currency is part of the replay fingerprint.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { DineInCashCloseService } = require('../services/businessOS/dineInCashCloseService');

function prismaFor(tab) {
    const writes = [];
    const tx = new Proxy({
        dineInTab: {
            findUnique: jest.fn(async () => tab),
            findFirst: jest.fn(async () => null),
            updateMany: jest.fn(async () => { writes.push('dineInTab.updateMany'); return { count: 1 }; }),
            update: jest.fn(async () => { writes.push('dineInTab.update'); return tab; }),
        },
    }, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (prop === 'then') return undefined;
            return new Proxy({}, { get: () => async () => { writes.push(String(prop)); return null; } });
        },
    });
    return { prisma: { $transaction: jest.fn(async (fn) => fn(tx)), dineInTab: tx.dineInTab }, writes };
}

const openTab = (over = {}) => ({
    id: 'tab-1', businessProfileId: 'biz-1', status: 'OPEN', currency: null,
    items: [{ id: 'i1', quantity: 2, unitPriceUsdc: new Prisma.Decimal('3.5'), lineTotalUsdc: new Prisma.Decimal('7'), unitPriceGhs: null, lineTotalGhs: null }],
    ...over,
});

test('a GHS close of a line with no cedi price is refused, nothing recorded', async () => {
    const { prisma, writes } = prismaFor(openTab());
    await expect(new DineInCashCloseService(prisma).closeTab({
        businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1', currency: 'GHS', tipAmount: '5',
    })).rejects.toMatchObject({ code: 'GHS_PRICE_UNAVAILABLE' });
    expect(writes).toEqual([]);
});

test('a requested currency that contradicts the tab is refused', async () => {
    const { prisma, writes } = prismaFor(openTab({ currency: 'USDC' }));
    await expect(new DineInCashCloseService(prisma).closeTab({
        businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1', currency: 'GHS',
    })).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH' });
    expect(writes).toEqual([]);
});

test('the requested currency changes the replay fingerprint', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../services/businessOS/dineInCashCloseService.js'), 'utf8');
    expect(src).toMatch(/fingerprintOf\(\{ businessProfileId, actorId, tabId, tip, cash, currency: requestedCurrency, expected, roomReview \}\)/);
});

// =============================================================================
// Tax on a cash close: EVERY default preset, oldest first (it took only the
// oldest). A flat preset stated in another currency than the tab's is not
// applied: the response's taxLines and the ledger row say so, instead of
// leaving it out silently. A flat preset with no currency (every one written
// before the column) is charged as it always was, in the tab's currency, and
// its line says currencyAssumed. The same rule as the till
// (services/businessOS/saleTax.js).
// =============================================================================
describe('the tax on a cash close', () => {
    function closing(tab, presets) {
        const ledgerRows = [];
        const tx = new Proxy({
            dineInTab: {
                findUnique: jest.fn(async () => tab),
                findFirst: jest.fn(async () => null),
                updateMany: jest.fn(async () => ({ count: 1 })),
            },
            businessTaxPreset: { findMany: jest.fn(async () => presets) },
            businessLedgerEntry: {
                findFirst: jest.fn(async () => null),
                create: jest.fn(async ({ data }) => { ledgerRows.push(data); return data; }),
            },
        }, {
            get(target, prop) {
                if (prop in target) return target[prop];
                if (prop === 'then') return undefined;
                return new Proxy({}, { get: () => async () => null });
            },
        });
        return { prisma: { $transaction: jest.fn(async (fn) => fn(tx)), dineInTab: tx.dineInTab }, tx, ledgerRows };
    }

    const PRESETS = [
        { id: 't1', name: 'VAT', type: 'PERCENTAGE', value: new Prisma.Decimal('15'), currency: null },
        { id: 't2', name: 'NHIL', type: 'PERCENTAGE', value: new Prisma.Decimal('2.5'), currency: null },
        { id: 't3', name: 'Levy', type: 'FLAT', value: new Prisma.Decimal('2'), currency: null },
        { id: 't4', name: 'Bag', type: 'FLAT', value: new Prisma.Decimal('0.5'), currency: 'GHS' },
        { id: 't5', name: 'Dollar fee', type: 'FLAT', value: new Prisma.Decimal('1'), currency: 'USDC' },
    ];
    const cediTab = () => openTab({
        currency: 'GHS',
        items: [{ id: 'i1', quantity: 2, unitPriceUsdc: null, lineTotalUsdc: null, unitPriceGhs: new Prisma.Decimal('10.00'), lineTotalGhs: new Prisma.Decimal('20.00') }],
    });

    test.each([
        ['25.99', '30.00', 'BILL_TOTAL_CHANGED'],
        ['26.01', '30.00', 'BILL_TOTAL_CHANGED'],
        ['26.001', '30.00', 'INVALID_INPUT'],
        ['26.00', '30.001', 'INVALID_INPUT'],
        ['26.00', null, 'INVALID_INPUT'],
        [null, '30.00', 'INVALID_INPUT'],
    ])('a reviewed total of %s with cash %s cannot silently settle a changed bill', async (expectedTotalGhs, cashReceived, code) => {
        const { prisma, tx, ledgerRows } = closing(cediTab(), PRESETS);
        await expect(new DineInCashCloseService(prisma).closeTab({
            businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1', currency: 'GHS',
            idempotencyKey: 'reviewed-cash', expectedTotalGhs, cashReceived,
        })).rejects.toMatchObject({ code });
        expect(tx.dineInTab.updateMany).not.toHaveBeenCalled();
        expect(ledgerRows).toHaveLength(0);
    });

    test('a legacy flat preset (no currency) still charges its 5.00 on a cedi tab, marked as assumed', async () => {
        const levy = [{ id: 't1', name: 'Service levy', type: 'FLAT', value: new Prisma.Decimal('5'), currency: null }];
        const { prisma, ledgerRows } = closing(cediTab(), levy);
        const result = await new DineInCashCloseService(prisma).closeTab({ businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1', currency: 'GHS' });

        expect(result.taxTotal).toBe(5);
        expect(result.grandTotal).toBe(25);
        expect(result.taxLines).toEqual([
            { name: 'Service levy', type: 'FLAT', value: '5', currency: null, currencyAssumed: true, applied: true, amount: '5.00' },
        ]);
        expect(ledgerRows[0].metadata.taxLines).toEqual([
            { name: 'Service levy', type: 'FLAT', value: '5', currency: null, currencyAssumed: true, computedAmount: '5.00000000' },
        ]);
        expect(ledgerRows[0].metadata.taxLinesNotApplied).toBeUndefined();
    });

    test('a cedi tab is taxed by every default preset; a flat amount stated in USDC is not charged and says so', async () => {
        const { prisma, tx, ledgerRows } = closing(cediTab(), PRESETS);
        const result = await new DineInCashCloseService(prisma).closeTab({ businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1', currency: 'GHS' });

        // 20.00: VAT 3.00 + NHIL 0.50 + Levy 2.00 (no currency: as before) +
        // Bag 0.50 = 6.00. The fee is in USDC: not charged on cedis.
        expect(result.taxTotal).toBe(6);
        expect(result.grandTotal).toBe(26);
        expect(result.taxLines.map((l) => [l.name, l.applied, l.amount, l.reason ?? null, l.currencyAssumed ?? false])).toEqual([
            ['VAT', true, '3.00', null, false],
            ['NHIL', true, '0.50', null, false],
            ['Levy', true, '2.00', null, true],
            ['Bag', true, '0.50', null, false],
            ['Dollar fee', false, null, 'FLAT_TAX_OTHER_CURRENCY', false],
        ]);
        expect(tx.businessTaxPreset.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { businessProfileId: 'biz-1', isDefault: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }));
        expect(ledgerRows[0].metadata.taxLines.map((l) => l.name)).toEqual(['VAT', 'NHIL', 'Levy', 'Bag']);
        expect(ledgerRows[0].metadata.taxLinesNotApplied.map((l) => [l.name, l.reason])).toEqual([
            ['Dollar fee', 'FLAT_TAX_OTHER_CURRENCY'],
        ]);
    });

    test('a USDC tab charges a flat preset with no currency as before, and one stated in cedis not at all', async () => {
        const { prisma } = closing(openTab(), PRESETS); // legacy untagged tab: USDC, subtotal 7
        const result = await new DineInCashCloseService(prisma).closeTab({ businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1' });

        // 7: VAT 1.05 + NHIL 0.175 + Levy 2 (as before) + the 1 USDC fee = 4.225.
        expect(result.taxTotal).toBe(4.225);
        expect(result.taxLines.map((l) => [l.name, l.applied, l.amount, l.currencyAssumed ?? false])).toEqual([
            ['VAT', true, '1.05000000', false],
            ['NHIL', true, '0.17500000', false],
            ['Levy', true, '2.00000000', true],
            ['Bag', false, null, false],
            ['Dollar fee', true, '1.00000000', false],
        ]);
    });
});
