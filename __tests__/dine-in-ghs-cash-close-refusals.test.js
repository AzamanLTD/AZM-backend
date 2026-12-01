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
    expect(src).toMatch(/fingerprintOf\(\{ businessProfileId, actorId, tabId, tip, cash, currency: requestedCurrency \}\)/);
});

// =============================================================================
// Tax on a cash close: EVERY default preset, oldest first (it took only the
// oldest), and a flat preset only in the tab's own currency. A flat preset
// with no currency, or another currency, is not applied: the response's
// taxLines and the ledger row say so, instead of leaving it out silently.
// The same rule as the till (services/businessOS/saleTax.js).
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

    test('a cedi tab is taxed by every default preset, and only cedi flat amounts', async () => {
        const tab = openTab({
            currency: 'GHS',
            items: [{ id: 'i1', quantity: 2, unitPriceUsdc: null, lineTotalUsdc: null, unitPriceGhs: new Prisma.Decimal('10.00'), lineTotalGhs: new Prisma.Decimal('20.00') }],
        });
        const { prisma, tx, ledgerRows } = closing(tab, PRESETS);
        const result = await new DineInCashCloseService(prisma).closeTab({ businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1', currency: 'GHS' });

        // 20.00: VAT 3.00 + NHIL 0.50 + Bag 0.50 = 4.00. The levy has no
        // currency and the fee is in USDC: neither is charged on cedis.
        expect(result.taxTotal).toBe(4);
        expect(result.grandTotal).toBe(24);
        expect(result.taxLines.map((l) => [l.name, l.applied, l.amount, l.reason ?? null])).toEqual([
            ['VAT', true, '3.00', null],
            ['NHIL', true, '0.50', null],
            ['Levy', false, null, 'FLAT_TAX_CURRENCY_NOT_SET'],
            ['Bag', true, '0.50', null],
            ['Dollar fee', false, null, 'FLAT_TAX_OTHER_CURRENCY'],
        ]);
        expect(tx.businessTaxPreset.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { businessProfileId: 'biz-1', isDefault: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }));
        expect(ledgerRows[0].metadata.taxLines.map((l) => l.name)).toEqual(['VAT', 'NHIL', 'Bag']);
        expect(ledgerRows[0].metadata.taxLinesNotApplied.map((l) => [l.name, l.reason])).toEqual([
            ['Levy', 'FLAT_TAX_CURRENCY_NOT_SET'], ['Dollar fee', 'FLAT_TAX_OTHER_CURRENCY'],
        ]);
    });

    test('a USDC tab takes only USDC flat amounts: a flat preset with no currency is not assumed to be dollars', async () => {
        const { prisma } = closing(openTab(), PRESETS); // legacy untagged tab: USDC, subtotal 7
        const result = await new DineInCashCloseService(prisma).closeTab({ businessProfileId: 'biz-1', actorId: 9, tabId: 'tab-1' });

        // 7: VAT 1.05 + NHIL 0.175 + the 1 USDC fee = 2.225.
        expect(result.taxTotal).toBe(2.225);
        expect(result.taxLines.map((l) => [l.name, l.applied, l.amount])).toEqual([
            ['VAT', true, '1.05000000'],
            ['NHIL', true, '0.17500000'],
            ['Levy', false, null],
            ['Bag', false, null],
            ['Dollar fee', true, '1.00000000'],
        ]);
    });
});
