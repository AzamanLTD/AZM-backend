/**
 * Restaurant reports without a database: covers, table turns, best and worst
 * sellers, sales per waiter, the date range, and cedis only.
 */
const report = require('../services/restaurantReportService');
const { EMPLOYEE_ROLE_TEMPLATES, ALL_KEYS } = require('../config/permissionTemplates');

const start = new Date('2026-12-01T00:00:00Z');
const end = new Date('2026-12-08T00:00:00Z');

const tab = (over) => ({
    id: Math.random().toString(36).slice(2),
    tableId: 't4',
    table: { label: 'T4' },
    customerId: 9,
    currency: 'GHS',
    openedAt: new Date('2026-12-02T12:00:00Z'),
    closedAt: new Date('2026-12-02T13:00:00Z'),
    grandTotalGhs: '100.00',
    partySize: null,
    waiterUserId: 31,
    items: [],
    _count: { guests: 0 },
    ...over,
});

describe('restaurant report (pure)', () => {
    const dishes = [{ id: 'jollof', name: 'Jollof' }, { id: 'suya', name: 'Suya' }, { id: 'kelewele', name: 'Kelewele' }];
    const tables = [{ id: 't4', label: 'T4' }, { id: 't5', label: 'T5' }];
    const names = new Map([[31, 'kojo'], [44, 'efua']]);

    test('covers: the party size, else the Azaman guests on the bill, at least one', () => {
        const r = report.buildReport({
            tabs: [
                tab({ partySize: 6 }),
                tab({ _count: { guests: 2 } }), // host + 2 guests
                tab({ customerId: null, guestLabel: 'Ama' }), // walk-in, nobody said: 1
            ],
            dishes: [], tables, names, start, end,
        });
        expect(r.covers).toBe(10);
        expect(r.bills).toBe(3);
        expect(r.salesGhs).toBe('300.00');
        expect(r.averageBillGhs).toBe('100.00');
        expect(r.averagePerCoverGhs).toBe('30.00');
    });

    test('table turns: bills per table, per day, and how long a table stays taken', () => {
        const r = report.buildReport({
            tabs: [
                tab({}),
                tab({ openedAt: new Date('2026-12-03T12:00:00Z'), closedAt: new Date('2026-12-03T12:30:00Z') }),
                tab({ tableId: null, table: null }), // a walk-in at the counter
            ],
            dishes: [], tables, names, start, end,
        });
        expect(r.turns).toMatchObject({ tables: 2, billsAtTables: 2, perTable: 1, perTablePerDay: 0.14, averageMinutes: 50 });
        expect(r.turns.byTable[0]).toMatchObject({ label: 'T4', bills: 2, averageMinutes: 45, salesGhs: '200.00' });
        expect(r.turns.byTable[1]).toMatchObject({ label: 'T5', bills: 0, averageMinutes: null, salesGhs: '0.00' });
    });

    test('best and worst sellers by quantity; a dish nobody ordered is the worst', () => {
        const r = report.buildReport({
            tabs: [
                tab({ items: [{ productId: 'jollof', name: 'Jollof', quantity: 3, lineTotalGhs: '105.00' }, { productId: 'suya', name: 'Suya', quantity: 1, lineTotalGhs: '40.50' }] }),
                tab({ items: [{ productId: 'jollof', name: 'Jollof', quantity: 2, lineTotalGhs: '70.00' }] }),
            ],
            dishes, tables, names, start, end,
        });
        expect(r.sellers.best.map((d) => [d.name, d.quantity, d.salesGhs])).toEqual([['Jollof', 5, '175.00'], ['Suya', 1, '40.50']]);
        expect(r.sellers.worst[0]).toMatchObject({ name: 'Kelewele', quantity: 0, salesGhs: '0.00' });
    });

    test('sales per waiter, with "No waiter" for tables nobody took', () => {
        const r = report.buildReport({
            tabs: [tab({}), tab({ grandTotalGhs: '50.25' }), tab({ waiterUserId: 44, grandTotalGhs: '20.00' }), tab({ waiterUserId: null, grandTotalGhs: '10.00' })],
            dishes: [], tables, names, start, end,
        });
        expect(r.waiters).toEqual([
            { userId: 31, name: 'kojo', bills: 2, covers: 2, salesGhs: '150.25', averageBillGhs: '75.13', billsWithoutCediAmount: 0 },
            { userId: 44, name: 'efua', bills: 1, covers: 1, salesGhs: '20.00', averageBillGhs: '20.00', billsWithoutCediAmount: 0 },
            { userId: null, name: null, bills: 1, covers: 1, salesGhs: '10.00', averageBillGhs: '10.00', billsWithoutCediAmount: 0 },
        ]);
    });

    test('cedis only: an older USDC bill is left out and counted as such, never converted', () => {
        const r = report.buildReport({
            tabs: [tab({}), tab({ currency: null, grandTotalGhs: null, waiterUserId: 44 })],
            dishes: [], tables, names, start, end,
        });
        expect(r.currency).toBe('GHS');
        expect(r.bills).toBe(1);
        expect(r.billsNotInCedi).toBe(1);
        expect(r.salesGhs).toBe('100.00');
        expect(r.waiters.map((w) => w.userId)).toEqual([31]);
        expect(JSON.stringify(r)).not.toMatch(/usdc/i);
    });

    test('a cedi bill with an unpriced line counts, but its amount is unknown, not 0', () => {
        const r = report.buildReport({
            tabs: [tab({ grandTotalGhs: null, items: [{ productId: 'jollof', name: 'Jollof', quantity: 1, lineTotalGhs: null }] })],
            dishes: [], tables, names, start, end,
        });
        expect(r.bills).toBe(1);
        expect(r.billsWithoutCediAmount).toBe(1);
        expect(r.averageBillGhs).toBeNull();
        expect(r.averagePerCoverGhs).toBeNull();
        expect(r.sellers.best[0]).toMatchObject({ name: 'Jollof', quantity: 1, unpricedQuantity: 1 });
    });

    test('the range: last 7 days by default, at most 92 days, start before end', () => {
        const now = new Date('2026-12-08T10:00:00Z');
        const d = report.parseRange(undefined, undefined, now);
        expect(d.end).toEqual(now);
        expect(d.start).toEqual(new Date('2026-12-01T10:00:00Z'));
        expect(() => report.parseRange('2026-12-08', '2026-12-01')).toThrow(expect.objectContaining({ code: 'INVALID_RANGE' }));
        expect(() => report.parseRange('2026-01-01', '2026-12-01')).toThrow(expect.objectContaining({ code: 'INVALID_RANGE' }));
        expect(() => report.parseRange('soon', undefined)).toThrow(expect.objectContaining({ code: 'INVALID_RANGE' }));
    });

    test('the right is delegable: managers hold it, waiters do not', () => {
        expect(ALL_KEYS).toContain('restaurant.reports.view');
        expect(EMPLOYEE_ROLE_TEMPLATES.MANAGER.permissions).toContain('restaurant.reports.view');
        expect(EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions).not.toContain('restaurant.reports.view');
    });

    test('the report route is guarded by the reports right or analytics', () => {
        const src = require('fs').readFileSync(require.resolve('../routes/dineInRoutes.js'), 'utf8');
        expect(src).toMatch(/router\.get\('\/reports', protect, kybGate, requirePermission\(\['restaurant\.reports\.view', 'analytics\.view'\]\)/);
    });
});
