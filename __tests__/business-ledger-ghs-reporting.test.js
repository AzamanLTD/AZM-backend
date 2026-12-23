// __tests__/business-ledger-ghs-reporting.test.js
// Cedi ledger rows are reported in cedis beside the USDC figures, never added
// to them; and a merchant can record a hand entry in cedis.
'use strict';

const { Prisma } = require('@prisma/client');
const mod = require('../services/businessOS/businessLedgerService');
const Service = mod.BusinessLedgerService || mod;

const D = (v) => new Prisma.Decimal(v);
const recent = new Date(Date.now() - 2 * 86_400_000);
const earlier = new Date(Date.now() - 40 * 86_400_000);

const rows = [
    { id: 'g1', type: 'INCOME', category: 'DINE_IN', currency: 'GHS', amount: null, amountGhs: D('120.00'), createdAt: recent },
    { id: 'g2', type: 'RENT', category: 'Rent', currency: 'GHS', amount: null, amountGhs: D('-50.00'), createdAt: recent },
    { id: 'g3', type: 'SUPPLIES', category: 'Supplies', currency: 'GHS', amount: null, amountGhs: D('-20.50'), createdAt: recent },
    { id: 'u1', type: 'INCOME', category: 'SALES', currency: null, amount: D('10'), amountGhs: null, createdAt: recent },
    { id: 'u2', type: 'EXPENSE', category: 'Rent', currency: null, amount: D('-3'), amountGhs: null, createdAt: recent },
    { id: 'g0', type: 'INCOME', category: 'DINE_IN', currency: 'GHS', amount: null, amountGhs: D('30.00'), createdAt: earlier },
];

function svcWith(list = rows) {
    const created = [];
    const prisma = {
        businessLedgerEntry: {
            findMany: jest.fn(async ({ where } = {}) => list.filter((e) => {
                if (where?.type?.not && e.type === where.type.not) return false;
                const c = where?.createdAt;
                if (c?.gte && e.createdAt < c.gte) return false;
                if (c?.lt && e.createdAt >= c.lt) return false;
                if (c?.lte && e.createdAt > c.lte) return false;
                return true;
            })),
            create: jest.fn(async ({ data }) => { created.push(data); return { id: 'new', ...data }; }),
        },
    };
    return { svc: new Service(prisma), created };
}

test('P&L: cedi expenses are positive, net is income less expenses, by category in cedis', async () => {
    const { svc } = svcWith();
    const pl = await svc.getProfitLoss('b1');
    expect(pl.nativeGhs).toEqual({
        currency: 'GHS',
        totalIncome: '150.00',
        totalExpenses: '70.50',
        netProfit: '79.50',
        incomeByCategory: { DINE_IN: '150.00' },
        expenseByCategory: { Rent: '50.00', Supplies: '20.50' },
    });
    // USDC figures untouched by cedi rows.
    expect(pl.totalIncome).toBe(10);
    expect(pl.totalExpenses).toBe(3);
});

test('dashboard: cedi revenue, expenses and profit for both 30-day windows', async () => {
    const { svc } = svcWith();
    const stats = await svc.getDashboardStats('b1');
    expect(stats.nativeGhs).toEqual({
        currency: 'GHS',
        revenue: { current: '120.00', previous: '30.00' },
        expenses: { current: '70.50', previous: '0.00' },
        profit: { current: '49.50', previous: '30.00' },
    });
    expect(stats.revenue.current).toBe(10);
});

test('cash flow: cedi totals and days apart, each entry tagged with its currency', async () => {
    const { svc } = svcWith();
    const cf = await svc.getCashFlow('b1');
    expect(cf.nativeGhs).toMatchObject({ currency: 'GHS', totalInflow: '150.00', totalOutflow: '70.50', netFlow: '79.50' });
    expect(cf.nativeGhs.dailyFlow).toHaveLength(2);
    const rent = cf.entries.find((e) => e.id === 'g2');
    expect(rent).toMatchObject({ currency: 'GHS', amountGhs: '-50.00', amount: 0 });
    expect(cf.entries.find((e) => e.id === 'u1')).toMatchObject({ currency: null, amountGhs: null, amount: 10 });
    expect(cf.totalInflow).toBe(10);
});

test('expense breakdown: cedi categories, positive, largest first', async () => {
    const { svc } = svcWith();
    const exp = await svc.getExpenseBreakdown('b1');
    expect(exp.nativeGhs).toEqual({
        currency: 'GHS',
        totalExpenses: '70.50',
        categories: [
            { category: 'Rent', amount: '50.00', count: 1 },
            { category: 'Supplies', amount: '20.50', count: 1 },
        ],
    });
    expect(exp.totalExpenses).toBe(3);
});

describe('a hand entry in cedis', () => {
    const base = { businessProfileId: 'b1', category: 'Rent', description: 'December rent' };

    test('an expense is stored as negative cedis with no USDC amount', async () => {
        const { svc, created } = svcWith([]);
        await svc.createEntry({ ...base, type: 'RENT', currency: 'GHS', amountGhs: '450.50' });
        expect(created[0]).toMatchObject({ currency: 'GHS', amount: null, sourceType: 'MANUAL' });
        expect(created[0].amountGhs.toFixed(2)).toBe('-450.50');
    });

    test('income is stored positive', async () => {
        const { svc, created } = svcWith([]);
        await svc.createEntry({ ...base, type: 'INCOME', currency: 'GHS', amountGhs: 80 });
        expect(created[0].amountGhs.toFixed(2)).toBe('80.00');
    });

    test.each([undefined, null, '', '0', '-5', '1.234', 'abc', '1e3'])('refuses a bad cedi amount (%p), nothing written', async (amountGhs) => {
        const { svc, created } = svcWith([]);
        await expect(svc.createEntry({ ...base, type: 'RENT', currency: 'GHS', amountGhs })).rejects.toMatchObject({ status: 400, code: 'INVALID_AMOUNT' });
        expect(created).toHaveLength(0);
    });

    test('an unknown currency is refused; a USDC entry is unchanged', async () => {
        const { svc, created } = svcWith([]);
        await expect(svc.createEntry({ ...base, type: 'RENT', currency: 'EUR', amount: '5' })).rejects.toMatchObject({ code: 'INVALID_CURRENCY' });
        await svc.createEntry({ ...base, type: 'RENT', amount: '5' });
        expect(created[0].amount.toFixed(2)).toBe('-5.00');
        expect(created[0].currency).toBeUndefined();
    });
});
