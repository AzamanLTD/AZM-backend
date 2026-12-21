'use strict';
const { execFileSync } = require('node:child_process');

test('external records, receipt permissions, retries and disputes on in-memory PostgreSQL', () => {
    execFileSync(process.execPath, [require.resolve('../test-support/externalPaymentProbe')], {
        timeout: 90000, stdio: 'pipe',
    });
}, 100000);
