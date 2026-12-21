'use strict';

// =============================================================================
// Retail cost prices in cedis: the parser and the purchase order builder
// (services/retailCostService.js). No database.
//   U1. A cedi cost is an exact 2dp string of 0 or more; null and '' clear it;
//       a JS number, sub-pesewa precision, a negative or junk is refused.
//   U2. A request is a cedi order when any line carries unitCostGhs.
//   U3. A cedi order's lines and total are exact pesewas, USDC columns at 0.
//   U4. A cedi line needs a name, a whole quantity of 1 or more and a cost.
//   U6. A line ordered in packs: whole packs of 2 or more units, costed per pack.
//   U5. The DDL module: catalogue-guarded, nullable 2dp columns with CHECKs.
// =============================================================================

const {
    RetailCostError,
    parseCostGhs,
    isCediOrder,
    buildCediPurchaseOrder,
    unitsOf,
} = require('../services/retailCostService');

describe('U1 parseCostGhs', () => {
    test.each([
        ['12.50', '12.50'],
        ['12.5', '12.50'],
        ['12', '12.00'],
        ['0', '0.00'],
        ['0.01', '0.01'],
    ])('%p is %p', (input, out) => {
        expect(parseCostGhs(input)).toBe(out);
    });

    test('null and empty clear the cost', () => {
        expect(parseCostGhs(null)).toBeNull();
        expect(parseCostGhs('')).toBeNull();
    });

    test.each([
        [12.5], ['12.505'], ['-1'], ['abc'], [' 12'], ['1e3'], [{}], [true], ['-0'],
    ])('%p is refused with INVALID_COST_GHS', (input) => {
        let caught;
        try { parseCostGhs(input); } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(RetailCostError);
        expect(caught.code).toBe('INVALID_COST_GHS');
        expect(caught.field).toBe('costPriceGhs');
        expect(caught.message).toMatch(/cedis/);
        expect(caught.message).not.toMatch(/USDC/i);
    });
});

describe('U2 isCediOrder', () => {
    test('any line with unitCostGhs makes it a cedi order', () => {
        expect(isCediOrder([{ unitCost: 2 }, { unitCostGhs: '3.00' }])).toBe(true);
        expect(isCediOrder([{ unitCostGhs: null }])).toBe(true);
    });
    test('USDC-only lines, junk and no lines are not', () => {
        expect(isCediOrder([{ unitCost: 2 }])).toBe(false);
        expect(isCediOrder([null, 'x'])).toBe(false);
        expect(isCediOrder(undefined)).toBe(false);
    });
});

describe('U3 buildCediPurchaseOrder', () => {
    test('exact pesewas per line and in total; USDC columns stay 0', () => {
        const out = buildCediPurchaseOrder([
            { productId: 'p1', productName: ' Rice 5kg ', sku: 'R5', quantity: 3, unitCostGhs: '0.10' },
            { productName: 'Oil', quantity: '7', unitCostGhs: '12.35' },
        ]);
        expect(out.totalCost).toBe(0);
        expect(out.totalCostGhs).toBe('86.75'); // 0.30 + 86.45, no float drift
        expect(out.items).toEqual([
            { productId: 'p1', productName: 'Rice 5kg', sku: 'R5', quantity: 3, unitCost: 0, lineTotal: 0, unitCostGhs: '0.10', lineTotalGhs: '0.30' },
            { productId: null, productName: 'Oil', sku: null, quantity: 7, unitCost: 0, lineTotal: 0, unitCostGhs: '12.35', lineTotalGhs: '86.45' },
        ]);
    });

    test('a zero cost line is allowed', () => {
        const out = buildCediPurchaseOrder([{ productName: 'Sample', quantity: 2, unitCostGhs: '0' }]);
        expect(out.totalCostGhs).toBe('0.00');
    });
});

describe('U4 a cedi line needs a name, a whole quantity and a cost', () => {
    const refused = (items, code, field) => {
        let caught;
        try { buildCediPurchaseOrder(items); } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(RetailCostError);
        expect([caught.code, caught.field]).toEqual([code, field]);
    };
    test('no name', () => refused([{ productName: '  ', quantity: 1, unitCostGhs: '1' }], 'INVALID_PO_LINE', 'items[0].productName'));
    test('quantity 0', () => refused([{ productName: 'A', quantity: 0, unitCostGhs: '1' }], 'INVALID_PO_LINE', 'items[0].quantity'));
    test('quantity 1.5', () => refused([{ productName: 'A', quantity: 1.5, unitCostGhs: '1' }], 'INVALID_PO_LINE', 'items[0].quantity'));
    test('negative quantity', () => refused([{ productName: 'A', quantity: -2, unitCostGhs: '1' }], 'INVALID_PO_LINE', 'items[0].quantity'));
    test('second line without a cedi cost', () => refused([
        { productName: 'A', quantity: 1, unitCostGhs: '1' },
        { productName: 'B', quantity: 1, unitCost: 2 },
    ], 'INVALID_COST_GHS', 'items[1].unitCostGhs'));
    test('a number cost', () => refused([{ productName: 'A', quantity: 1, unitCostGhs: 2.5 }], 'INVALID_COST_GHS', 'items[0].unitCostGhs'));
    test('a sub-pesewa cost', () => refused([{ productName: 'A', quantity: 1, unitCostGhs: '2.555' }], 'INVALID_COST_GHS', 'items[0].unitCostGhs'));
});

describe('U6 a line ordered in packs', () => {
    const line = (extra) => ({ productName: 'Rice', quantity: 3, unitsPerPack: 24, unitCostGhs: '100', ...extra });
    test('quantity is packs, the cost is per pack, and the total is exact', () => {
        const out = buildCediPurchaseOrder([line(), line({ unitsPerPack: null, quantity: 2 })]);
        expect(out.items[0]).toMatchObject({ quantity: 3, unitsPerPack: 24, unitCostGhs: '100.00', lineTotalGhs: '300.00' });
        expect(out.items[1]).not.toHaveProperty('unitsPerPack');
        expect(out.totalCostGhs).toBe('500.00');
        expect(out.items.map(unitsOf)).toEqual([72, 2]);
        // A row read back from the database carries null.
        expect(unitsOf({ quantity: 7, unitsPerPack: null })).toBe(7);
    });
    test.each([[1], [0], [-24], [2.5], ['24'], [true], [500000]])('a pack size of %p is refused', (unitsPerPack) => {
        expect(() => buildCediPurchaseOrder([line({ unitsPerPack })])).toThrow(expect.objectContaining({ code: 'INVALID_PO_PACK', field: 'items[0].unitsPerPack' }));
    });
    test('a pack size on an older USDC line is refused, never dropped', () => {
        const items = [{ productName: 'Rice', quantity: 3, unitsPerPack: 24, unitCost: 2 }];
        expect(isCediOrder(items)).toBe(true);
        expect(() => buildCediPurchaseOrder(items)).toThrow(expect.objectContaining({ code: 'INVALID_COST_GHS' }));
        expect(isCediOrder([{ unitCost: 2, unitsPerPack: null }])).toBe(false);
    });
});

describe('U5 the DDL module', () => {
    const { RETAIL_COST_GHS_DDL } = require('../infra/lib/retailCostGhsDdl');
    const sql = RETAIL_COST_GHS_DDL.join('\n');

    test('adds the four nullable 2dp cedi columns, each behind a catalogue check', () => {
        for (const [table, column] of [
            ['BusinessProduct', 'costPriceGhs'],
            ['PurchaseOrder', 'totalCostGhs'],
            ['PurchaseOrderItem', 'unitCostGhs'],
            ['PurchaseOrderItem', 'lineTotalGhs'],
        ]) {
            expect(sql).toContain(`ALTER TABLE "${table}" ADD COLUMN "${column}" DECIMAL(20,2);`);
            expect(sql).toContain(`table_name = '${table}' AND column_name = '${column}'`);
        }
        expect(sql).not.toMatch(/NOT NULL;|DROP COLUMN|DROP TABLE/);
    });

    test('every step limits its lock wait and the CHECKs are named', () => {
        for (const step of RETAIL_COST_GHS_DDL) expect(step).toContain("set_config('lock_timeout'");
        for (const name of ['ck_businessproduct_cost_ghs', 'ck_purchaseorder_total_ghs', 'ck_purchaseorderitem_cost_ghs']) {
            expect(sql).toContain(`conname = '${name}'`);
        }
    });

    test('the overlay installer pushes it', () => {
        const fs = require('fs');
        const path = require('path');
        const src = fs.readFileSync(path.join(__dirname, '..', 'infra', 'install-business-os-overlay.js'), 'utf8');
        expect(src).toContain("require('./lib/retailCostGhsDdl').RETAIL_COST_GHS_DDL");
        // After the PurchaseOrderItem table it alters is created.
        expect(src.indexOf('RETAIL_COST_GHS_DDL')).toBeGreaterThan(src.indexOf('CREATE TABLE IF NOT EXISTS "PurchaseOrderItem"'));
    });
});
