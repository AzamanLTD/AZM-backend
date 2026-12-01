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

function stub({ trades = TRADES } = {}) {
    const calls = [];
    const record = (model, method, answer) => async (args) => { calls.push(`${model}.${method}`); return answer(args); };
    const prisma = schemaCheckedPrisma({
        trade: { findMany: record('trade', 'findMany', () => trades) },
        transactionHistory: { findMany: record('transactionHistory', 'findMany', () => FREEZES) },
        user: { findMany: record('user', 'findMany', () => VENDORS) },
        disputeResolution: { findMany: record('disputeResolution', 'findMany', () => RULINGS) },
    });
    return { prisma, calls };
}

async function run(opts) {
    const { prisma, calls } = stub(opts);
    const lines = [];
    const report = await main({ prisma, log: (l) => lines.push(l) });
    return { report, calls, out: lines.join('\n') };
}

const verdicts = (report) => Object.fromEntries(report.results.map((r) => [r.tradeId, r.verdict]));

test('a vendor whose bucket an earlier ruling emptied has its later dispute stranded', async () => {
    const { report, out } = await run();
    expect(verdicts(report)).toEqual({
        101: 'settles', // the oldest of kofi's two takes 6 of the 10
        102: 'STRANDED', // 4 left, 6 needed
        201: 'settles',
        301: 'NO FREEZE RECORD',
        302: 'ALREADY RULED',
    });
    const kofi = report.vendors.find((v) => v.vendorId === 50);
    expect(kofi.shortfall.toFixed(8)).toBe('2.00000000');
    expect(out).toContain('SHORT BY 2.00000000');
    expect(out).toContain('Need a person before ruling: 3');
});

test('the frozen amount is rounded as the ruling rounds it', async () => {
    const { report } = await run();
    const r = report.results.find((x) => x.tradeId === 201);
    expect(r.frozen.toFixed(8)).toBe('5.00000000');
    expect(r.verdict).toBe('settles'); // exactly what ama's bucket holds
});

test('it only reads, and says where it is reading', async () => {
    const { calls, out } = await run();
    expect(calls.every((c) => c.endsWith('.findMany'))).toBe(true);
    expect(out).toContain('Read only');
    expect(out).toContain('Database:');
});

test('with no open disputes it says so and asks nothing more', async () => {
    const { report, calls, out } = await run({ trades: [] });
    expect(report).toEqual({ results: [], vendors: [] });
    expect(calls).toEqual(['trade.findMany']);
    expect(out).toContain('Open disputes: 0');
});

test('every open dispute settling is reported as such', () => {
    const { results } = assess({
        trades: [TRADES[2]],
        freezes: FREEZES,
        vendors: VENDORS,
        rulings: [],
    });
    expect(results.map((r) => r.verdict)).toEqual(['settles']);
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
