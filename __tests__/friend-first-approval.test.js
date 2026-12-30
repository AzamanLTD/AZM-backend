'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { direct } = require('../services/chat/transactionRecords');

describe('first approval guard on in-memory PostgreSQL', () => {
    let result;
    beforeAll(() => {
        const script = path.join(__dirname, '../test-support/friend-first-approval-pglite-run.js');
        const out = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 60000 });
        result = JSON.parse(out.split('\n').find(line => line.startsWith('RESULT ')).slice(7));
    }, 90000);

    test('refuses to install without a working trigger from the consent migration', () => {
        expect(result.missing).toBe('Apply the friendship consent guard before the first approval guard');
    });

    test('either role can pause their own plain writes independently for each friendship', () => {
        expect(result.requester).toEqual(['23514', 'E2EE_REQUIRED']);
        expect(result.addressee).toEqual(['23514', 'E2EE_REQUIRED']);
        expect(result.unconfirmed).toBe('stored');
        expect(result.otherChat).toBe('stored');
        expect(result.edit).toEqual(['23514', 'E2EE_REQUIRED']);
        expect(result.preview).toEqual(['23514', 'E2EE_REQUIRED']);
    });

    test('the same trigger still requires both active phones for an envelope', () => {
        expect(result.premature).toEqual(['23514', 'E2EE_CONSENT_REQUIRED']);
        expect(result.mutual).toEqual(['23514', 'E2EE_REQUIRED']);
        expect(result.envelope).toBe('stored');
        expect(result.retiredDevice).toEqual(['23514', 'E2EE_REQUIRED']);
    });

    test('read receipts, erasure and server transaction records remain available', () => {
        expect(result.cleanup).toEqual({ isRead: true, content: '', deleted: true });
        expect(result.records.sort()).toEqual([...direct].sort());
    });
});
