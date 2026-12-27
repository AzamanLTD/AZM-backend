'use strict';

// Owner-run diagnostic. This endpoint only reads existing dispatches.
// https://docs.moolre.com/ai/live/sms-status.html
async function deliveryReport(refs, env, request) {
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    if (!refs.length || refs.length > 20 || refs.some(ref => !uuid.test(ref))) {
        throw new Error('Provide one to twenty full SMS dispatch references.');
    }
    if (!env.MOOLRE_VAS_KEY || !['production', 'prod'].includes(env.MOOLRE_ENV)) {
        throw new Error('The live SMS configuration is unavailable.');
    }
    const response = await request('https://api.moolre.com/open/sms/status', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', 'X-API-VASKEY': env.MOOLRE_VAS_KEY },
        body: JSON.stringify({ type: 5, ref: refs }),
    });
    if (!response.ok) throw new Error('Status request failed.');
    const body = await response.json();
    if (body?.status !== 1 || body.code !== 'ASMQ10' || !Array.isArray(body.data)) {
        throw new Error('No reliable status response.');
    }
    // Preserve raw counters. A successful query alone does not prove delivery.
    const number = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
    return refs.map(ref => {
        const matches = body.data.filter(row => row?.ref === ref);
        const row = matches.length === 1 ? matches[0] : null;
        return { supportRef: ref.slice(-12), status: number(row?.status),
            sent: number(row?.sent), delivered: number(row?.delivered) };
    });
}

if (require.main === module) {
    deliveryReport(process.argv.slice(2), process.env, fetch).then(rows => console.table(rows)).catch(() => {
        console.error('Delivery unknown. Check the references, SMS configuration and provider availability.');
        process.exitCode = 1;
    });
}
module.exports = { deliveryReport };
