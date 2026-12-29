'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');

describe('floor and duty handovers on in-memory PostgreSQL', () => {
    let result;
    const pending = { status: 'PENDING', stamped: true, decidedAt: null };

    beforeAll(() => {
        const probe = path.join(__dirname, '../test-support/handover-migrations-pglite-run.js');
        const output = execFileSync(process.execPath, [probe], { encoding: 'utf8', timeout: 60000 });
        result = JSON.parse(output.split('\n').find(line => line.startsWith('RESULT ')).slice(7));
    }, 90000);

    for (const type of ['floor', 'duty']) {
        test(type + ' requires a complete offer with two people and a valid window', () => {
            expect(result[type].invalid).toEqual({
                missingBusiness: '23502', missingShift: '23502', self: '23514',
                zeroWindow: '23514', reversed: '23514', unknown: '23514',
                missingDecision: '23514', pendingWithDecision: '23514',
                ...(type === 'floor' ? { tab: '23502' } : {
                    job: '23502', version: '23502', kind: '23514',
                }),
            });
        });

        test(type + ' allows one open offer per scope and one winner when deciding', () => {
            const { offers, decisions, next } = result[type];
            expect(offers).toHaveLength(2);
            expect(offers).toEqual(expect.arrayContaining([pending, '23505']));
            expect([...decisions].sort()).toEqual([0, 1]);
            expect(next).toEqual(pending);
        });

        test(type + ' retains terminal history alongside pending offers', () => {
            const { past, counts } = result[type];
            expect(Object.keys(past).sort()).toEqual([
                'ACCEPTED', 'CANCELLED', 'DECLINED', 'EXPIRED', 'SUPERSEDED',
            ]);
            for (const [status, row] of Object.entries(past)) {
                expect(row).toEqual({ status, stamped: true, decidedAt: expect.any(String) });
            }
            expect(counts).toEqual({ pending: 2, closed: 6 });
        });
    }

    test('another tab, job, business or kind can receive a simultaneous offer', () => {
        expect(result.floor.independent).toEqual(pending);
        // The same job ID in ROOM and STOCK must not collide.
        expect(result.duty.independent).toEqual(pending);
        expect(result.duty.otherJob).toEqual(pending);
        expect(result.duty.otherBusiness).toEqual(pending);
    });
});
