'use strict';

// Read only a local aggregate. Never expose Jaeger's query API or raw spans.
const areas = new Set(['eat', 'shop', 'stay', 'ride', 'fuel', 'chat', 'groups', 'stories',
    'marketplace', 'storefront', 'orders', 'work', 'till', 'locations', 'catalogue']);

function cleanSummary(input) {
    if (input?.sampled !== true || input.lookbackMinutes !== 15 || input.traceLimit !== 100 ||
        !input.areas || typeof input.areas !== 'object' || Array.isArray(input.areas)) return null;
    const summary = { sampled: true, lookbackMinutes: 15, traceLimit: 100, areas: {} };
    for (const [area, row] of Object.entries(input.areas)) {
        if (!areas.has(area) || !row) return null;
        const { Samples, ClientErrors, ServerErrors, P95Millis } = row;
        if (![Samples, ClientErrors, ServerErrors].every(n => Number.isSafeInteger(n) && n >= 0) ||
            !Samples || ClientErrors + ServerErrors > Samples || !Number.isFinite(P95Millis) || P95Millis < 0) return null;
        summary.areas[area] = { Samples, ClientErrors, ServerErrors, P95Millis };
    }
    return summary;
}

async function getSummary(req, res) {
    res.set('Cache-Control', 'private, no-store');
    if (process.env.LOCAL_TRACE_SUMMARY !== '1') return res.sendStatus(404);
    try {
        const response = await fetch('http://127.0.0.1:53121/summary', {
            signal: AbortSignal.timeout(4000), redirect: 'error',
        });
        if (response.ok) {
            const data = cleanSummary(await response.json());
            if (data) return res.json({ success: true, data });
        } else {
            await response.body?.cancel();
        }
    } catch {
        // An unavailable collector must not affect other health checks.
    }
    return res.status(503).json({ success: false, message: 'Trace summary is unavailable.' });
}

module.exports = { cleanSummary, getSummary };
