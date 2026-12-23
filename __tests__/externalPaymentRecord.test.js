'use strict';

const { begin, report, review } = require('../services/externalPaymentRecord');
const input = { id: 'r', payer: 'p', recipient: 'q', amount: '20', description: 'Lunch',
    destination: { owner: 'q', active: true, versionId: 'd1' } };
const asset = { id: 'a', owner: 'p', recordId: 'r', ready: true };
const evidence = { amount: '20', sender: 'Ama', reference: 'ref', paidAt: '2026-12-20T12:00:00Z' };
const pending = begin(input, 'p');
const sent = report(pending, 'p', 1, evidence, asset);
const confirm = { type: 'CONFIRM', received: '20.00' };

test('both initiators wait for proof, preserving recipient details by version', () => {
    expect(pending).toMatchObject({ kind: 'SEND', amount: '20.00', status: 'AWAITING_PROOF' });
    expect(begin(input, 'q')).toMatchObject({ kind: 'REQUEST', destinationVersion: 'd1' });
    expect(() => begin(input, 'other')).toThrow();
    expect(() => begin({ ...input, destination: null }, 'p')).toThrow(/recipient/);
    expect(() => begin({ ...input, amount: 20.01 }, 'p')).toThrow();
});
test('proof must be ready and bound to this payer and record', () => {
    for (const bad of [null, { ...asset, owner: 'q' }, { ...asset, recordId: 's' }, { ...asset, ready: false }]) {
        expect(() => report(pending, 'p', 1, evidence, bad)).toThrow();
    }
    expect(() => report(pending, 'q', 1, evidence, asset)).toThrow();
    expect(() => review(pending, 'q', 1, confirm)).toThrow();
});
test('a receipt cannot report a payment that has not happened yet', () => {
    const at = ms => ({ ...evidence, paidAt: new Date(Date.now() + ms).toISOString() });
    expect(() => report(pending, 'p', 1, at(60 * 60 * 1000), asset)).toThrow(/payment time/);
    expect(report(pending, 'p', 1, at(60 * 1000), asset).status).toBe('AWAITING_RECIPIENT');
    expect(() => report(pending, 'p', 1, { ...evidence, paidAt: 'yesterday' }, asset)).toThrow(/payment time/);
});
test('only recipient may confirm matching reported funds at the current version', () => {
    expect(sent.status).toBe('AWAITING_RECIPIENT');
    expect(() => review(sent, 'p', 2, confirm)).toThrow();
    expect(() => review(sent, 'q', 1, confirm)).toThrow();
    const done = review(sent, 'q', 2, confirm);
    expect(done.status).toBe('RECIPIENT_CONFIRMED');
    expect(() => review(done, 'q', 3, confirm)).toThrow();
    const short = report(pending, 'p', 1, { ...evidence, amount: '19.99' }, asset);
    expect(() => review(short, 'q', 2, confirm)).toThrow(/mismatch/);
});
test.each([['LESS', '19.99'], ['MORE', '20.01'], ['NOT_RECEIVED', undefined]])(
    'records %s without changing the original report', (reason, received) => {
        const result = review(sent, 'q', 2, { type: 'DISPUTE', reason, received });
        expect(result.status).toBe('DISPUTED');
        expect(result.proof.amount).toBe('20.00');
        expect(result.dispute.reason).toBe(reason);
        expect(result.dispute.received).toBe(received);
    });
test('rejects missing reasons and contradictory amounts', () => {
    for (const reason of ['', 'OTHER', 'LESS', 'MORE']) {
        expect(() => review(sent, 'q', 2, { type: 'DISPUTE', reason, received: '20' })).toThrow();
    }
});
