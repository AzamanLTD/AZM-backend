// __tests__/manual-review-resolution-options.test.js
// =============================================================================
// The manual-review listing offers exactly the actions resolve would accept.
//
// THE DEFECT: getNeedsManualReview attached `resolutionOptions: ['ESCALATE']`
// to every row, whatever its evidence, while resolveManualReview accepts
// RESUME / REJECT / ESCALATE under the eligibility rules. Separately the
// eligibility verdict listed REJECT whenever RESUME was not listed, including
// rows where resolve refuses REJECT (no proof the provider never paid).
//
// PINNED HERE (no database, stubbed Prisma):
//   1. Each listed row carries the options derived from _reviewEligibility:
//      provably-undispatched -> RESUME/REJECT/ESCALATE; native GHS -> REJECT/
//      ESCALATE; unknowable or evidence-less -> ESCALATE; unreadable -> ESCALATE.
//   2. The listing never writes: a legacy orphan candidate is evaluated, not
//      adopted.
//   3. Parity: every action the listing leaves out is refused by resolve, and
//      nothing is written.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn() }));
jest.mock('../utils/audit', () => ({ audit: jest.fn(async () => {}) }));
jest.mock('../services/payoutProviderOwnership', () => ({
    resolvePayoutOwner: jest.fn(async () => ({ status: 'UNKNOWN' })),
}));
jest.mock('../services/withdrawalBridgeService', () => ({
    claimOrphanCanonical: jest.fn(async () => ({ won: true })),
}));

const withdrawalBridge = require('../services/withdrawalBridgeService');
const { getNeedsManualReview, resolveManualReview } = require('../controllers/adminController');

const CREATED = new Date('2026-12-01T10:00:00Z');
const safe = (ref) => ({ reason: 'AMOUNT_EXCEEDS_THRESHOLD', reference: ref, details: { phase: 'PRE_DISPATCH' }, lastSeenAt: CREATED, firstSeenAt: CREATED });

// One fixture per eligibility outcome.
const FIXTURES = {
    1: { // provably undispatched, USDC, linked canonical
        row: { id: 1, userId: 11, amount: 20, payoutMethod: 'MTN_MOMO', settlementCurrency: null },
        link: 'tx-1', canonical: { id: 'tx-1', txHash: 'ref-1', status: 'PENDING' },
        exceptions: [safe('ref-1')],
        expected: ['RESUME', 'REJECT', 'ESCALATE'],
    },
    2: { // native GHS: no dispatcher re-selects it, so no RESUME
        row: { id: 2, userId: 12, amount: 0, amountGhs: 80, payoutMethod: 'BANK', settlementCurrency: 'GHS_NATIVE' },
        link: 'tx-2', canonical: { id: 'tx-2', txHash: 'ref-2', status: 'PENDING', settlementCurrency: 'GHS_NATIVE' },
        exceptions: [safe('ref-2')],
        expected: ['REJECT', 'ESCALATE'],
    },
    3: { // provider may have paid
        row: { id: 3, userId: 13, amount: 15, payoutMethod: 'MTN_MOMO', settlementCurrency: null },
        link: 'tx-3', canonical: { id: 'tx-3', txHash: 'ref-3', status: 'PENDING' },
        exceptions: [{ reason: 'DISPATCH_IDENTITY_UNKNOWN', reference: 'ref-3', details: { phase: 'POST_ACCEPT' }, lastSeenAt: CREATED }],
        expected: ['ESCALATE'],
    },
    4: { // legacy, no evidence, no canonical
        row: { id: 4, userId: 14, amount: 9, payoutMethod: 'MTN_MOMO', settlementCurrency: null },
        link: null, canonical: null, exceptions: [],
        expected: ['ESCALATE'],
    },
    5: { // legacy orphan candidate: evaluated read-only, never claimed
        row: { id: 5, userId: 15, amount: 30, payoutMethod: 'MTN_MOMO', settlementCurrency: null },
        link: null, orphan: { id: 'tx-5', txHash: 'ref-5', status: 'PENDING' },
        exceptions: [safe('ref-5')],
        expected: ['RESUME', 'REJECT', 'ESCALATE'],
    },
    6: { // canonical lookup fails: fail closed
        row: { id: 6, userId: 16, amount: 5, payoutMethod: 'MTN_MOMO', settlementCurrency: null },
        link: 'tx-6', canonicalThrows: true, exceptions: [safe('ref-6')],
        expected: ['ESCALATE'],
    },
};

function buildPrisma() {
    const rows = Object.values(FIXTURES).map((f) => ({
        status: 'NEEDS_MANUAL_REVIEW', createdAt: CREATED, transactionHistoryId: f.link, destination: 'x', ...f.row,
    }));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const writes = jest.fn(async () => { throw new Error('unexpected write'); });
    const prisma = {
        withdrawal: {
            findMany: jest.fn(async () => rows.map((r) => ({ ...r }))),
            count: jest.fn(async () => rows.length),
            findUnique: jest.fn(async ({ where }) => ({ ...byId.get(where.id) })),
            findFirst: jest.fn(async ({ where }) => ({ status: byId.get(where.id).status })),
            updateMany: writes,
            update: writes,
        },
        transactionHistory: {
            findUnique: jest.fn(async ({ where }) => {
                const f = Object.values(FIXTURES).find((x) => x.link === where.id);
                if (f.canonicalThrows) throw new Error('canonical read failed');
                return f.canonical;
            }),
            findMany: jest.fn(async ({ where }) => {
                if (where.id) {
                    return Object.values(FIXTURES)
                        .filter((x) => x.canonical && where.id.in.includes(x.canonical.id))
                        .map((x) => ({ id: x.canonical.id, txHash: x.canonical.txHash }));
                }
                const f = Object.values(FIXTURES).find((x) => x.row.userId === where.userId);
                return f.orphan ? [f.orphan] : [];
            }),
        },
        fiatProviderEvent: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
        $transaction: writes,
        $executeRawUnsafe: writes,
        $queryRawUnsafe: jest.fn(async (sql, ...args) => {
            if (sql.includes('SELECT "transactionHistoryId" FROM "Withdrawal" WHERE "id" = $1')) {
                return [{ transactionHistoryId: byId.get(args[0]).transactionHistoryId }];
            }
            if (sql.includes('"transactionHistoryId" = ANY')) return []; // no orphan is bridge-linked
            if (sql.includes('"entityId" = ANY($2::text[])')) {
                return args[1].flatMap((id) => FIXTURES[id].exceptions.map((e) => ({ entityId: String(id), ...e })));
            }
            if (args[0] === 'WITHDRAWAL') return FIXTURES[Number(args[1])].exceptions;
            return []; // no TRANSACTION-entity anomalies, no other evidence
        }),
    };
    return { prisma, writes };
}

const mkRes = () => ({ status(c) { this.statusCode = c; return this; }, json(p) { this.payload = p; return this; } });
const mkReq = (prisma, extra = {}) => ({
    user: { id: 1, username: 'ops' },
    query: {}, params: {}, body: {}, ip: '127.0.0.1',
    app: { get: (k) => (k === 'prisma' ? prisma : k === 'notificationService' ? { sendNotification: jest.fn() } : null) },
    ...extra,
});

describe('needs-review listing resolution options', () => {
    let listed;
    let env;

    beforeAll(async () => {
        env = buildPrisma();
        const res = mkRes();
        await getNeedsManualReview(mkReq(env.prisma), res);
        expect(res.statusCode).toBe(200);
        listed = new Map(res.payload.withdrawals.map((w) => [w.id, w.manualReview]));
    });

    test.each(Object.entries(FIXTURES))('row %s lists the options resolve accepts', (id, f) => {
        expect(listed.get(Number(id)).resolutionOptions).toEqual(f.expected);
    });

    test('rows that cannot move explain why', () => {
        expect(listed.get(2).blockers.join(' ')).toMatch(/native-GHS/);
        expect(listed.get(3).blockers.join(' ')).toMatch(/DISPATCH_IDENTITY_UNKNOWN/);
        expect(listed.get(1).blockers).toEqual([]);
    });

    test('the listing keeps the parking evidence it already returned', () => {
        expect(listed.get(1).reasons[0]).toMatchObject({ reason: 'AMOUNT_EXCEEDS_THRESHOLD', phase: 'PRE_DISPATCH' });
    });

    test('the listing never writes and never adopts an orphan canonical', () => {
        expect(env.writes).not.toHaveBeenCalled();
        expect(withdrawalBridge.claimOrphanCanonical).not.toHaveBeenCalled();
    });
});

describe('parity: actions the listing leaves out are refused by resolve', () => {
    const ACTIONS = ['RESUME', 'REJECT', 'ESCALATE'];
    const cases = [];
    for (const [id, f] of Object.entries(FIXTURES)) {
        if (f.canonicalThrows) continue; // resolve reads the primary; a failed read is a 500, not a choice
        for (const action of ACTIONS) {
            if (!f.expected.includes(action)) cases.push([Number(id), action, f.expected]);
        }
    }

    test.each(cases)('row %s: %s is refused', async (id, action, expected) => {
        const { prisma, writes } = buildPrisma();
        const res = mkRes();
        await resolveManualReview(mkReq(prisma, { params: { id: String(id) }, body: { action, reason: 'operator check' } }), res);
        expect(res.statusCode).toBe(409);
        expect(res.payload.data.availableActions).toEqual(expected);
        expect(writes).not.toHaveBeenCalled();
    });

    test('a refused RESUME on a native-GHS row says RESUME is not available', async () => {
        const { prisma } = buildPrisma();
        const res = mkRes();
        await resolveManualReview(mkReq(prisma, { params: { id: '2' }, body: { action: 'RESUME', reason: 'operator check' } }), res);
        expect(res.payload.code).toBe('RESUME_NOT_AVAILABLE');
    });
});
