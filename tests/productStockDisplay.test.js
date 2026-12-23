'use strict';

const {
    shelfVisibleWhere,
    isOutOfStock,
    isSoldOut,
    cleanStockSettings,
    OUT_OF_STOCK_DISPLAY,
} = require('../services/productStockDisplay');

// What a product row would do against shelfVisibleWhere(), evaluated the way
// SQL does: a comparison with NULL is never true.
const visible = (p) => shelfVisibleWhere().OR.some((c) => {
    if (c.outOfStockDisplay) return p.outOfStockDisplay !== c.outOfStockDisplay.not;
    if (c.stockQty === null) return p.stockQty === null;
    return p.stockQty !== null && p.stockQty > c.stockQty.gt;
});

describe('product stock display (owner decision 2026-12-07)', () => {
    test('the two choices', () => {
        expect([...OUT_OF_STOCK_DISPLAY]).toEqual(['SHOW_SOLD_OUT', 'HIDE']);
    });

    test('only a tracked product at zero set to HIDE leaves the shelf', () => {
        expect(visible({ stockQty: 0, outOfStockDisplay: 'HIDE' })).toBe(false);
        expect(visible({ stockQty: -1, outOfStockDisplay: 'HIDE' })).toBe(false);
        expect(visible({ stockQty: 0, outOfStockDisplay: 'SHOW_SOLD_OUT' })).toBe(true);
        expect(visible({ stockQty: null, outOfStockDisplay: 'HIDE' })).toBe(true);
        expect(visible({ stockQty: 3, outOfStockDisplay: 'HIDE' })).toBe(true);
    });

    test('sold out: tracked at zero, or marked unavailable; untracked never', () => {
        expect(isOutOfStock({ stockQty: null })).toBe(false);
        expect(isOutOfStock({ stockQty: undefined })).toBe(false);
        expect(isOutOfStock({ stockQty: 0 })).toBe(true);
        expect(isOutOfStock({ stockQty: 2 })).toBe(false);
        expect(isSoldOut({ stockQty: null, isAvailable: true })).toBe(false);
        expect(isSoldOut({ stockQty: 0, isAvailable: true })).toBe(true);
        expect(isSoldOut({ stockQty: 5, isAvailable: false })).toBe(true);
    });

    test('owner input: tracking on/off and the display choice', () => {
        expect(cleanStockSettings({ stockQty: null })).toEqual({ data: { stockQty: null } });
        expect(cleanStockSettings({ stockQty: 0 })).toEqual({ data: { stockQty: 0 } });
        expect(cleanStockSettings({ stockQty: '12' })).toEqual({ data: { stockQty: 12 } });
        expect(cleanStockSettings({ outOfStockDisplay: 'HIDE' })).toEqual({ data: { outOfStockDisplay: 'HIDE' } });
        expect(cleanStockSettings({})).toEqual({ data: {} });
        for (const bad of [-1, 1.5, 'abc', '', true, 1_000_001]) {
            expect(cleanStockSettings({ stockQty: bad }).error).toMatch(/stockQty/);
        }
        expect(cleanStockSettings({ outOfStockDisplay: 'hide' }).error).toMatch(/outOfStockDisplay/);
        expect(cleanStockSettings({ outOfStockDisplay: null }).error).toMatch(/outOfStockDisplay/);
    });
});
