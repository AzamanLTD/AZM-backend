// services/merchantCediText.js
// =============================================================================
// Money in text a merchant reads (notifications), in cedis only.
//
// A store owner never sees USDC. A figure is written by one rule, the same
// one the business portal uses (src/lib/cedi.js there):
//   - real cedis (a cedi order, invoice or tab) as they are: "GH₵ 1,234.00";
//   - a figure kept only in USDC as its cedi value at the current server
//     rate, marked approximate: "≈ GH₵ 1,234.00";
//   - no usable rate (none, not positive, or the last sync older than a day
//     or never recorded): no amount at all (null). Never 0, never USDC.
//
// This only writes words. It reads the rate; it never moves money and is
// never used to price anything.
// =============================================================================
'use strict';

const RATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const toAmount = (value) => {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(typeof value === 'object' && typeof value.toString === 'function' ? value.toString() : value);
    return Number.isFinite(n) ? n : null;
};

const grouped = (n) => Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "GH₵ 1,234.00"; null when there is no figure. */
function fmtGhs(value) {
    const n = toAmount(value);
    if (n === null) return null;
    return `${n < 0 ? '-' : ''}GH₵ ${grouped(n)}`;
}

/** The cedis-per-USDC rate to convert with from a GlobalSettings row, or null. */
function usableRate(settings, now = Date.now()) {
    if (!settings) return null;
    const rate = toAmount(settings.liveRetailRate);
    if (rate === null || rate <= 0) return null;
    const synced = settings.lastRateSync ? new Date(settings.lastRateSync).getTime() : NaN;
    if (!Number.isFinite(synced) || now - synced > RATE_MAX_AGE_MS) return null;
    return rate;
}

/** Reads the current rate; a failed read is "no rate", never an error. */
async function readRate(prisma, now = Date.now()) {
    try {
        const settings = await prisma.globalSettings.findUnique({
            where: { id: 1 },
            select: { liveRetailRate: true, lastRateSync: true },
        });
        return usableRate(settings, now);
    } catch (_) {
        return null;
    }
}

/**
 * Text for an amount: `ghs` (real cedis) wins; else `usdc` converted at
 * `rate` and marked "≈"; else null (say no amount).
 */
function cediText({ ghs = null, usdc = null } = {}, rate = null) {
    const real = toAmount(ghs);
    if (real !== null) return fmtGhs(real);
    const held = toAmount(usdc);
    if (held === null) return null;
    const r = toAmount(rate);
    if (r === null || r <= 0) return null;
    return `≈ ${fmtGhs(held * r)}`;
}

/**
 * A bill's total as its customer reads it. A cedi bill is exact cedis; its
 * USDC columns are zero and never said. An older USDC bill keeps its own words.
 */
function billText(invoice) {
    if (invoice?.currency === 'GHS') return fmtGhs(invoice.billTotalGhs);
    const n = toAmount(invoice?.billTotalUsdc);
    return n === null ? null : `${n.toFixed(2)} USDC`;
}

/** The parts of a record with a currency (an order, invoice or tab) and a field stem. */
function partsOf(record, { ghs, usdc }) {
    if (!record) return {};
    if (record.currency === 'GHS') return { ghs: record[ghs] };
    return { usdc: record[usdc] };
}

/** Reads the rate only when it is needed (the figure is not real cedis), then writes the text. */
async function cediTextFor(prisma, parts, now = Date.now()) {
    if (toAmount(parts?.ghs) !== null) return cediText(parts);
    if (toAmount(parts?.usdc) === null) return null;
    return cediText(parts, await readRate(prisma, now));
}

module.exports = { RATE_MAX_AGE_MS, fmtGhs, usableRate, readRate, cediText, billText, partsOf, cediTextFor };
