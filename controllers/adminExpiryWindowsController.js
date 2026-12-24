// controllers/adminExpiryWindowsController.js
// =============================================================================
// GET /api/admin/expiry-windows?businessProfileId=
// PUT /api/admin/expiry-windows/:key  { minutes, businessProfileId? }
//
// How long unpaid orders, stay requests and seats are kept, and how many
// unpaid seats one passenger may keep. `minutes` is the setting's number: the
// row's `unit` says whether that is minutes or a count. The bounds are
// services/orderExpirySettingsService.js's. Every change is audited in the
// transaction that makes it.
// =============================================================================
const logger = require('../src/config/logger');
const settings = require('../services/orderExpirySettingsService');
const { audit } = require('../utils/audit');

const fail = (res, err) => {
    if (err instanceof settings.OrderExpirySettingError) {
        return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err }, '[adminExpiryWindows] error');
    return res.status(500).json({ success: false, message: 'Could not load or save this setting.' });
};

const businessIdOf = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The named business exists, or the refusal has been sent. */
const businessKnown = async (prisma, res, id) => {
    if (!id || await prisma.businessProfile.findUnique({ where: { id }, select: { id: true } })) return true;
    res.status(404).json({ success: false, code: 'BUSINESS_NOT_FOUND', message: 'Business not found.' });
    return false;
};

exports.list = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const businessProfileId = businessIdOf(req.query.businessProfileId);
        if (!(await businessKnown(prisma, res, businessProfileId))) return undefined;
        return res.json({ success: true, businessProfileId, windows: await settings.describeWindows(prisma, businessProfileId) });
    } catch (err) {
        return fail(res, err);
    }
};

exports.update = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { key } = req.params;
        const { minutes } = req.body || {};
        const businessProfileId = businessIdOf(req.body && req.body.businessProfileId);
        if (!(await businessKnown(prisma, res, businessProfileId))) return undefined;
        const row = await prisma.$transaction(async (tx) => {
            const scopeKey = businessProfileId || settings.PLATFORM_SCOPE;
            const before = await tx.orderExpirySetting.findUnique({
                where: { windowKey_scopeKey: { windowKey: String(key).slice(0, 60), scopeKey } }, select: { minutes: true },
            });
            const saved = await settings.setWindow(tx, { key, minutes, businessProfileId, updatedById: req.user.id });
            await audit(tx, {
                actorId: req.user.id,
                actorName: req.user.username || null,
                action: 'UPDATE_EXPIRY_WINDOW',
                targetType: 'EXPIRY_WINDOW',
                targetId: `${key}:${scopeKey}`,
                metadata: { key, scopeKey, from: before ? before.minutes : null, to: minutes },
                ipAddress: req.ip || null,
            }, { throwOnError: true });
            return saved;
        });
        return res.json({ success: true, key: row.windowKey, businessProfileId, minutes: row.minutes });
    } catch (err) {
        return fail(res, err);
    }
};
