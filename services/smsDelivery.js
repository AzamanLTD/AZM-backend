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


const action = 'SMS_CODE_ACCEPTED';
const targetType = 'SMS_DISPATCH';
const valid = ref => typeof ref === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ref);

async function recordAccepted(db, result) {
    if (result.provider !== 'moolre' || result.mocked || !valid(result.messageId)) return;
    await db.auditLog.create({ data: { action, targetType, targetId: result.messageId } });
}

async function recent(req, res) {
    res.set('Cache-Control', 'no-store');
    try {
        const rows = await req.app.get('prisma').auditLog.findMany({
            where: { action: { in: [action, 'SMS_STATUS_CHECKED'] }, targetType },
            orderBy: { createdAt: 'desc' }, take: 50,
            select: { id: true, action: true, targetId: true, createdAt: true, metadata: true },
        });
        const latest = new Map();
        for (const row of rows) {
            if (!valid(row.targetId) || latest.has(row.targetId)) continue;
            const item = { id: row.id, supportRef: row.targetId.slice(-12), recordedAt: row.createdAt };
            if (row.action === 'SMS_STATUS_CHECKED') {
                const count = row.metadata?.delivered;
                item.delivered = Number.isSafeInteger(count) && count >= 0 ? count : null;
            }
            latest.set(row.targetId, item);
        }
        return res.json({ success: true, items: [...latest.values()].slice(0, 25) });
    } catch {
        return res.status(503).json({ success: false, message: 'SMS history unavailable.' });
    }
}

async function check(req, res) {
    res.set('Cache-Control', 'no-store');
    const { id, reference } = req.body || {};
    if (id ? !valid(id) || reference !== undefined : !valid(reference)) {
        return res.status(400).json({ success: false, message: 'Choose a dispatch or enter its full reference.' });
    }
    try {
        const db = req.app.get('prisma');
        const ref = id ? (await db.auditLog.findFirst({ where: { id, action: { in: [action, 'SMS_STATUS_CHECKED'] }, targetType }, select: { targetId: true } }))?.targetId : reference;
        if (!valid(ref)) return res.status(404).json({ success: false, message: 'Dispatch unavailable.' });
        const [report] = await deliveryReport([ref], process.env, fetch);
        await db.auditLog.create({ data: { action: 'SMS_STATUS_CHECKED', actorId: Number(req.user.id),
            targetType, targetId: ref, metadata: report } });
        return res.json({ success: true, report });
    } catch {
        return res.status(503).json({ success: false, message: 'Delivery unknown. Try again later.' });
    }
}
module.exports = { deliveryReport, recordAccepted, recent, check };
