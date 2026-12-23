#!/usr/bin/env node
// =============================================================================
// scripts/list-stranded-disputes.js — before the release: the open trade
// disputes that a ruling will not be able to settle. Read only.
//
// Why: a ruling now settles only its own trade's frozen amount (the
// OVERPAYMENT_FREEZE_<tradeId> record, held in the vendor's dispute bucket,
// User.disputeEscrowBalance). Before, a ruling paid out the vendor's WHOLE
// bucket, so with two open disputes on one vendor the first ruling also paid
// out the second's money. A ruling on such a trade is now refused ("The
// dispute escrow no longer holds this trade's amount") and needs a person to
// look at it. This lists them before anyone meets the refusal.
//
// The bucket is shared. A disputed Smart Escrow moves its principal into the
// PAYER's same bucket and its ruling drains it (services/escrowService), so a
// vendor who is also the payer on a disputed escrow has both kinds of claim
// on one bucket. Both are counted.
//
// For each vendor with open trade disputes it compares the bucket with every
// open claim on it, oldest first, and marks each:
//   settles             the bucket still holds its amount
//   STRANDED            the bucket can no longer cover it
//   ALREADY RULED       a ruling is recorded but the trade is still DISPUTED
// Trade disputes with nothing frozen (an ordinary dispute, raised without an
// overpayment) are listed apart: a ruling refuses them by design ("No escrow
// funds found") and an admin settles them by override, so they are not
// stranded. Rulings may be made in any order, so which claim of a short
// vendor ends up stranded can differ; the vendor's shortfall is the same.
//
// It changes nothing (find queries only) and prints the database host first.
// The reads are separate queries, not one snapshot: run it when no ruling is
// being made.
//
//   node scripts/list-stranded-disputes.js
// =============================================================================

const { Prisma } = require('@prisma/client');

// The ruling's own precision and rounding (services/disputeResolutionService).
const SCALE = 8;
const ZERO = new Prisma.Decimal(0);
const freezeKey = (tradeId) => `OVERPAYMENT_FREEZE_${tradeId}`;
const money = (d) => d.toFixed(SCALE);
const OPEN_ESCROW_DISPUTE = ['DISPUTED', 'ADMIN_REVIEW'];

function databaseHost(url) {
    try { return new URL(url).host || '(unknown host)'; } catch { return '(unparseable DATABASE_URL)'; }
}

/**
 * The verdict for every open claim on each vendor's dispute bucket, from the
 * rows the database holds. Pure, so it is tested without a database.
 */
function assess({ trades, freezes, vendors, rulings, escrows = [] }) {
    const frozenByTrade = new Map(freezes.map((f) => [f.txHash, f.amountUsdc]));
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    const ruled = new Set(rulings.map((r) => r.tradeId));

    const results = [];
    const overrideOnly = [];
    const claimsByVendor = new Map();
    const claimsOf = (id) => {
        if (!claimsByVendor.has(id)) claimsByVendor.set(id, []);
        return claimsByVendor.get(id);
    };

    for (const t of trades) {
        const raw = frozenByTrade.get(freezeKey(t.id));
        const frozen = raw == null
            ? ZERO
            : new Prisma.Decimal(raw).toDecimalPlaces(SCALE, Prisma.Decimal.ROUND_DOWN);
        if (ruled.has(t.id)) {
            claimsOf(t.vendorId);
            results.push({ kind: 'trade', id: t.id, vendorId: t.vendorId, counterpartyId: t.userId, amount: frozen, verdict: 'ALREADY RULED', openedAt: t.createdAt });
        } else if (!frozen.greaterThan(0)) {
            claimsOf(t.vendorId);
            overrideOnly.push({ kind: 'trade', id: t.id, vendorId: t.vendorId, counterpartyId: t.userId, openedAt: t.createdAt });
        } else {
            claimsOf(t.vendorId).push({ kind: 'trade', id: t.id, vendorId: t.vendorId, counterpartyId: t.userId, amount: frozen, openedAt: t.createdAt });
        }
    }
    // Escrow claims only matter on a bucket that also carries trade disputes.
    for (const e of escrows) {
        if (!claimsByVendor.has(e.payerId)) continue;
        claimsOf(e.payerId).push({ kind: 'escrow', id: e.id, vendorId: e.payerId, counterpartyId: e.payeeId, amount: new Prisma.Decimal(e.amountUsdc), openedAt: e.createdAt });
    }

    const vendorSummaries = [];
    for (const [vendorId, claims] of claimsByVendor) {
        const vendor = vendorById.get(vendorId);
        const bucket = vendor ? new Prisma.Decimal(vendor.disputeEscrowBalance) : ZERO;
        claims.sort((a, b) => (a.openedAt - b.openedAt) || String(a.id).localeCompare(String(b.id)));
        let remaining = bucket;
        let needed = ZERO;
        for (const c of claims) {
            needed = needed.plus(c.amount);
            if (remaining.greaterThanOrEqualTo(c.amount)) {
                remaining = remaining.minus(c.amount);
                results.push({ ...c, verdict: 'settles' });
            } else {
                results.push({ ...c, verdict: 'STRANDED' });
            }
        }
        const shortfall = needed.greaterThan(bucket) ? needed.minus(bucket) : ZERO;
        vendorSummaries.push({ vendorId, username: vendor ? vendor.username : null, bucket, needed, shortfall });
    }
    return { results, overrideOnly, vendors: vendorSummaries };
}

async function main({ prisma: injected = null, log = console.log } = {}) {
    if (!injected && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
    log(`Database: ${injected ? '(client passed in)' : databaseHost(process.env.DATABASE_URL)}`);
    log('Read only: this changes nothing.');

    const prisma = injected || new (require('@prisma/client').PrismaClient)();
    try {
        const trades = await prisma.trade.findMany({
            where: { status: 'DISPUTED' },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true, userId: true, vendorId: true, createdAt: true },
        });
        log(`Open trade disputes: ${trades.length}`);
        if (trades.length === 0) return { results: [], overrideOnly: [], vendors: [] };

        const ids = trades.map((t) => t.id);
        const vendorIds = [...new Set(trades.map((t) => t.vendorId))];
        const [freezes, vendors, rulings, escrows] = await Promise.all([
            prisma.transactionHistory.findMany({
                where: { txHash: { in: ids.map(freezeKey) } },
                select: { txHash: true, amountUsdc: true },
            }),
            prisma.user.findMany({
                where: { id: { in: vendorIds } },
                select: { id: true, username: true, disputeEscrowBalance: true },
            }),
            prisma.disputeResolution.findMany({
                where: { tradeId: { in: ids } },
                select: { tradeId: true },
            }),
            prisma.smartEscrow.findMany({
                where: { status: { in: OPEN_ESCROW_DISPUTE }, payerId: { in: vendorIds } },
                select: { id: true, payerId: true, payeeId: true, amountUsdc: true, createdAt: true },
            }),
        ]);

        const report = assess({ trades, freezes, vendors, rulings, escrows });
        for (const v of report.vendors) {
            log(`Vendor ${v.vendorId} (${v.username || 'unknown user'}): bucket ${money(v.bucket)}, open claims need ${money(v.needed)}${v.shortfall.greaterThan(0) ? `, SHORT BY ${money(v.shortfall)}` : ''}`);
            for (const r of report.results.filter((x) => x.vendorId === v.vendorId)) {
                const what = r.kind === 'trade' ? `trade ${r.id} | buyer ${r.counterpartyId}` : `smart escrow ${r.id} | payee ${r.counterpartyId}`;
                log(`  ${what} | opened ${r.openedAt.toISOString()} | ${money(r.amount)} | ${r.verdict}`);
            }
        }
        if (report.overrideOnly.length) {
            log(`Trade disputes with nothing frozen (settled by admin override, not by a ruling): ${report.overrideOnly.length} (${report.overrideOnly.map((r) => r.id).join(', ')})`);
        }
        const needsPerson = report.results.filter((r) => r.verdict !== 'settles');
        log(needsPerson.length === 0
            ? 'Every open claim on these buckets can be ruled on as it stands.'
            : `Need a person before ruling: ${needsPerson.length} (${needsPerson.map((r) => `${r.kind} ${r.id} ${r.verdict}`).join(', ')})`);
        return report;
    } finally {
        if (!injected) await prisma.$disconnect();
    }
}

module.exports = { main, assess };

if (require.main === module) {
    main().catch((err) => { console.error(err.message); process.exit(1); });
}
