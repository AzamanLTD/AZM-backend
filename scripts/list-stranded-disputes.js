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
// For each vendor with open disputes it compares the bucket with what the open
// disputes need, oldest first, and marks each trade:
//   settles             the bucket still holds its frozen amount
//   STRANDED            the bucket can no longer cover it
//   NO FREEZE RECORD    no OVERPAYMENT_FREEZE_<id> record: a ruling refuses
//                       it ("No escrow funds found")
//   ALREADY RULED       a ruling is recorded but the trade is still DISPUTED
// Rulings may be made in any order, so which trade of a short vendor ends up
// stranded can differ; the vendor's shortfall is the same either way.
//
// It changes nothing (find queries only) and prints the database host first.
//
//   node scripts/list-stranded-disputes.js
// =============================================================================

const { Prisma } = require('@prisma/client');

// The ruling's own precision and rounding (services/disputeResolutionService).
const SCALE = 8;
const ZERO = new Prisma.Decimal(0);
const freezeKey = (tradeId) => `OVERPAYMENT_FREEZE_${tradeId}`;
const money = (d) => d.toFixed(SCALE);

function databaseHost(url) {
    try { return new URL(url).host || '(unknown host)'; } catch { return '(unparseable DATABASE_URL)'; }
}

/**
 * The verdict for every open dispute, from the rows the database holds.
 * Pure, so it is tested without a database.
 */
function assess({ trades, freezes, vendors, rulings }) {
    const frozenByTrade = new Map(freezes.map((f) => [f.txHash, f.amountUsdc]));
    const bucketByVendor = new Map(vendors.map((v) => [v.id, v]));
    const ruled = new Set(rulings.map((r) => r.tradeId));

    const byVendor = new Map();
    for (const t of trades) {
        if (!byVendor.has(t.vendorId)) byVendor.set(t.vendorId, []);
        byVendor.get(t.vendorId).push(t);
    }

    const results = [];
    const vendorSummaries = [];
    for (const [vendorId, open] of byVendor) {
        const vendor = bucketByVendor.get(vendorId);
        const bucket = vendor ? new Prisma.Decimal(vendor.disputeEscrowBalance) : ZERO;
        let remaining = bucket;
        let needed = ZERO;
        for (const t of open) {
            const raw = frozenByTrade.get(freezeKey(t.id));
            const frozen = raw == null
                ? ZERO
                : new Prisma.Decimal(raw).toDecimalPlaces(SCALE, Prisma.Decimal.ROUND_DOWN);
            let verdict;
            if (ruled.has(t.id)) verdict = 'ALREADY RULED';
            else if (!frozen.greaterThan(0)) verdict = 'NO FREEZE RECORD';
            else {
                needed = needed.plus(frozen);
                if (remaining.greaterThanOrEqualTo(frozen)) {
                    verdict = 'settles';
                    remaining = remaining.minus(frozen);
                } else {
                    verdict = 'STRANDED';
                }
            }
            results.push({ tradeId: t.id, vendorId, buyerId: t.userId, frozen, verdict, openedAt: t.createdAt });
        }
        const shortfall = needed.greaterThan(bucket) ? needed.minus(bucket) : ZERO;
        vendorSummaries.push({ vendorId, username: vendor ? vendor.username : null, bucket, needed, shortfall });
    }
    return { results, vendors: vendorSummaries };
}

async function main({ prisma: injected = null, log = console.log } = {}) {
    if (!injected && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
    log(`Database: ${databaseHost(process.env.DATABASE_URL || '')}`);
    log('Read only: this changes nothing.');

    const prisma = injected || new (require('@prisma/client').PrismaClient)();
    try {
        const trades = await prisma.trade.findMany({
            where: { status: 'DISPUTED' },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true, userId: true, vendorId: true, createdAt: true },
        });
        log(`Open disputes: ${trades.length}`);
        if (trades.length === 0) return { results: [], vendors: [] };

        const ids = trades.map((t) => t.id);
        const [freezes, vendors, rulings] = await Promise.all([
            prisma.transactionHistory.findMany({
                where: { txHash: { in: ids.map(freezeKey) } },
                select: { txHash: true, amountUsdc: true },
            }),
            prisma.user.findMany({
                where: { id: { in: [...new Set(trades.map((t) => t.vendorId))] } },
                select: { id: true, username: true, disputeEscrowBalance: true },
            }),
            prisma.disputeResolution.findMany({
                where: { tradeId: { in: ids } },
                select: { tradeId: true },
            }),
        ]);

        const report = assess({ trades, freezes, vendors, rulings });
        for (const v of report.vendors) {
            log(`Vendor ${v.vendorId} (${v.username || 'unknown user'}): bucket ${money(v.bucket)}, open disputes need ${money(v.needed)}${v.shortfall.greaterThan(0) ? `, SHORT BY ${money(v.shortfall)}` : ''}`);
            for (const r of report.results.filter((x) => x.vendorId === v.vendorId)) {
                log(`  trade ${r.tradeId} | buyer ${r.buyerId} | opened ${r.openedAt.toISOString()} | frozen ${money(r.frozen)} | ${r.verdict}`);
            }
        }
        const needsPerson = report.results.filter((r) => r.verdict !== 'settles');
        log(needsPerson.length === 0
            ? 'Every open dispute can be ruled on as it stands.'
            : `Need a person before ruling: ${needsPerson.length} (${needsPerson.map((r) => `${r.tradeId} ${r.verdict}`).join(', ')})`);
        return report;
    } finally {
        if (!injected) await prisma.$disconnect();
    }
}

module.exports = { main, assess };

if (require.main === module) {
    main().catch((err) => { console.error(err.message); process.exit(1); });
}
