// __tests__/dispute-notices.test.js
// Who hears about a dispute, and in what words. No database.

const { tellDisputeOpened, tellDisputeDecided } = require('../services/disputeNotices');

const ORDER = { businessOrder: { id: 'o1', orderRef: 'ORD-1', businessProfile: { id: 'b', businessName: 'Makola Trading' } } };

function world({ row = {}, about = ORDER, fails = false } = {}) {
    const sent = [];
    const escrow = { payerId: 1, payeeId: 2, ticketId: 't', currency: 'GHS', amountGhs: '80', ...about };
    return {
        sent,
        escrow: { payerId: 1, payeeId: 2 },
        dispute: { id: 'd1', raisedById: 1 },
        prisma: {
            escrowDispute: {
                findUnique: async () => ({
                    id: 'd1', raisedById: 1, reason: 'private words', status: 'PENDING', createdAt: new Date(), ...row, escrow,
                }),
            },
        },
        notifier: { sendNotification: async (n) => { if (fails) throw new Error('down'); sent.push(n); } },
    };
}

test('the side that did not open it is told what is held, without the other one\'s words', async () => {
    const w = world();
    await tellDisputeOpened(w);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({
        userId: 2,
        body: 'The other side reported a problem with order ORD-1. GH₵80.00 is held while Azaman looks at it.',
        actionPayload: { action: 'OPEN_DISPUTE', disputeId: 'd1' },
    });
    expect(JSON.stringify(w.sent)).not.toContain('private words');
});

test('both sides hear a refund, each in their own words', async () => {
    const w = world({ row: { status: 'RESOLVED', ruling: 'FULL_REFUND', resolvedAt: new Date() } });
    await tellDisputeDecided(w);
    const body = (id) => w.sent.find((n) => n.userId === id).body;
    expect(body(1)).toBe('About order ORD-1: The money goes back to you.');
    expect(body(2)).toBe('About order ORD-1: The money goes back to the customer.');
});

test('a split tells each side their own share', async () => {
    const w = world({ row: { status: 'RESOLVED', ruling: 'SPLIT', payerPct: 40, payeePct: 60 }, about: {} });
    await tellDisputeDecided(w);
    expect(w.sent.map((n) => n.body).sort()).toEqual([
        'About an agreement: 40% of the money goes to you.',
        'About an agreement: 60% of the money goes to you.',
    ]);
});

test('a notice that fails does not fail the decision', async () => {
    const w = world({ fails: true, row: { status: 'RESOLVED', ruling: 'FULL_RELEASE' } });
    await expect(tellDisputeDecided(w)).resolves.toBeUndefined();
    await expect(tellDisputeOpened({ ...w, notifier: undefined })).resolves.toBeUndefined();
});
