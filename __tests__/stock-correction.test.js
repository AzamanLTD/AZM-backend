'use strict';

const { checkCorrection } = require('../services/businessOS/stockCountService');

test.each([[10,9],[4,10],[null,0],[0,null],['2',2]])('rejects correction after a change from %p to %p', (expectedStockQty, current) => {
    expect(() => checkCorrection({expectedStockQty}, current)).toThrow(expect.objectContaining({
        code: 'STOCK_COUNT_CHANGED', statusCode:409,
    }));
});

test.each([0, null, 12])('allows the same figure and preserves older callers for %p', current => {
    expect(() => checkCorrection({expectedStockQty:current}, current)).not.toThrow();
    expect(() => checkCorrection({}, current)).not.toThrow();
});
