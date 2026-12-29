'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('the Stay migration preserves old posts and restricts locations to valid events', () => {
    execFileSync(process.execPath, [path.join(__dirname, '../test-support/stay-location-pglite-run.js')],
        { timeout: 60000 });
}, 90000);
