// =============================================================================
// scripts/list-stranded-disputes.js: lists the open disputes a ruling cannot
// settle, and only ever reads. Run against the schema-checked stub, so a
// query the real schema would refuse fails here too.
// =============================================================================

const { main, assess } = require('../scripts/list-stranded-disputes');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const at = (d) => new Date(`2026-${d}T10:00:00Z`);

const TRADES = [
    { id: 101, userId: 1, vendorId: 50, createdAt: at('10-01') },
    { id: 102, userId: 2, vendorId: 50, createdAt: at('10-05') },
    { id: 201, userId: 3, vendorId: 60, createdAt: at('10-02') },
    { id: 301, userId: 4, vendorId: 70, createdAt: at('10-03') },
    { id: 302, userId: 5, vendorId: 70, createdAt: at('10-04') },
];
const FREEZES = [
    { txHash: 'OVERPAYMENT_FREEZE_101', amountUsdc: '6' },
    { txHash: 'OVERPAYMENT_FREEZE_102', amountUsdc: '6' },
    // More precision than the ledger keeps: the ruling rounds it down.
    { txHash: 'OVERPAYMENT_FREEZE_201', amountUsdc: '5.000000009' },
    { txHash: 'OVERPAYMENT_FREEZE_302', amountUsdc: '1' },
];
const VENDORS = [
    { id: 50, username: 'kofi', disputeEscrowBalance: '10' },
    { id: 60, username: 'ama', disputeEscrowBalance: '5' },
    { id: 70, username: 'yaw', disputeEscrowBalance: '3' },
];
const RULINGS = [{ tradeId: 302 }];

function stub({ trades = TRADES, vendors = VENDORS, escrows = [] } = {}) {
    const calls = [];
    const record = (model, method, answer) => async (args) => { calls.push(`${model}.${method}`); return answer(args); };
    const prisma = schemaCheckedPrisma({
        trade: { findMany: record('trade', 'findMany', () => trades) },
        transactionHistory: { findMany: record('transactionHistory', 'findMany', () => FREEZES) },
        user: { findMany: record('user', 'findMany', () => vendors) },
        disputeResolution: { findMany: record('disputeResolution', 'findMany', () => RULINGS) },
        smartEscrow: { findMany: record('smartEscrow', 'findMany', () => escrows) },
    });
    return { prisma, calls };
}

async function run(opts) {
    const { prisma, calls } = stub(opts);
    const lines = [];
    const report = await main({ prisma, log: (l) => lines.push(l) });
    return { report, calls, out: lines.join('\n') };
}

const verdicts = (report) => Object.fromEntries(report.results.map((r) => [`${r.kind} ${r.id}`, r.verdict]));

test('a vendor whose bucket an earlier ruling emptied has its later dispute stranded', async () => {
    const { report, out } = await run();
    expect(verdicts(report)).toEqual({
        'trade 101': 'settles', // the oldest of kofi's two takes 6 of the 10
        'trade 102': 'STRANDED', // 4 left, 6 needed
        'trade 201': 'settles',
        'trade 302': 'ALREADY RULED',
    });
    const kofi = report.vendors.find((v) => v.vendorId === 50);
    expect(kofi.shortfall.toFixed(8)).toBe('2.00000000');
    expect(out).toContain('SHORT BY 2.00000000');
    expect(out).toContain('Need a person before ruling: 2');
});

test('an ordinary dispute with nothing frozen is listed apart, not as stranded', async () => {
    const { report, out } = await run();
    expect(report.overrideOnly.map((r) => r.id)).toEqual([301]);
    expect(report.results.some((r) => r.id === 301)).toBe(false);
    expect(out).toContain('settled by admin override, not by a ruling): 1 (301)');
});

test('a disputed Smart Escrow on the same bucket is counted: no false all-clear', async () => {
    // kofi: two trades of 6 and, as the payer, a disputed escrow of 6, with
    // 12 left in the bucket. Both trade rulings would succeed and the escrow
    // ruling then fail; the list must not say everything settles.
    const { report, calls, out } = await run({
        trades: TRADES.slice(0, 2),
        vendors: [{ id: 50, username: 'kofi', disputeEscrowBalance: '12' }],
        escrows: [{ id: 'esc-1', payerId: 50, payeeId: 9, amountUsdc: '6', createdAt: at('10-06') }],
    });
    expect(calls).toContain('smartEscrow.findMany');
    expect(verdicts(report)).toEqual({ 'trade 101': 'settles', 'trade 102': 'settles', 'escrow esc-1': 'STRANDED' });
    expect(report.vendors[0].needed.toFixed(8)).toBe('18.00000000');
    expect(report.vendors[0].shortfall.toFixed(8)).toBe('6.00000000');
    expect(out).toContain('smart escrow esc-1 | payee 9');
    expect(out).not.toContain('can be ruled on as it stands');
});

test('claims on one bucket are taken oldest first, whichever kind', () => {
    const { results } = assess({
        trades: [{ id: 1, userId: 2, vendorId: 50, createdAt: at('10-09') }],
        freezes: [{ txHash: 'OVERPAYMENT_FREEZE_1', amountUsdc: '5' }],
        vendors: [{ id: 50, username: 'kofi', disputeEscrowBalance: '5' }],
        rulings: [],
        escrows: [{ id: 'old', payerId: 50, payeeId: 3, amountUsdc: '5', createdAt: at('10-01') }],
    });
    expect(results.map((r) => `${r.kind} ${r.id} ${r.verdict}`)).toEqual(['escrow old settles', 'trade 1 STRANDED']);
});

test('the frozen amount is rounded as the ruling rounds it', async () => {
    const { report } = await run();
    const r = report.results.find((x) => x.id === 201);
    expect(r.amount.toFixed(8)).toBe('5.00000000');
    expect(r.verdict).toBe('settles'); // exactly what ama's bucket holds
});

test('it only reads, and says where it is reading', async () => {
    const { calls, out } = await run();
    expect(calls.every((c) => c.endsWith('.findMany'))).toBe(true);
    expect(out).toContain('Read only');
    expect(out).toContain('Database: (client passed in)');
});

test('with no open disputes it says so and asks nothing more', async () => {
    const { report, calls, out } = await run({ trades: [] });
    expect(report).toEqual({ results: [], overrideOnly: [], vendors: [] });
    expect(calls).toEqual(['trade.findMany']);
    expect(out).toContain('Open trade disputes: 0');
});

test('a vendor with no user row has an empty bucket, never an assumed one', () => {
    const { results, vendors } = assess({
        trades: [{ id: 9, userId: 1, vendorId: 99, createdAt: at('10-09') }],
        freezes: [{ txHash: 'OVERPAYMENT_FREEZE_9', amountUsdc: '1' }],
        vendors: [],
        rulings: [],
    });
    expect(results[0].verdict).toBe('STRANDED');
    expect(vendors[0].bucket.toFixed(8)).toBe('0.00000000');
});
