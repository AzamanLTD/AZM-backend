'use strict';

const { execFileSync } = require('node:child_process');

test('cart history requires a customer purchase or settlement covering the entire order', () => {
    const run = require.resolve('../test-support/cart-purchase-count-pglite-run.js');
    const counts = execFileSync(process.execPath, [run], { encoding: 'utf8', timeout: 60000 });
    expect(JSON.parse(counts)).toEqual({ ineligible: 0, direct: 1, settled: 2, legacy: 2 });
}, 70000);
