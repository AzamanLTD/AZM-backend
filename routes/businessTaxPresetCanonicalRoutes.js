'use strict';

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const {
    listTaxPresets,
    createTaxPreset,
    updateTaxPreset,
    deleteTaxPreset,
} = require('../services/businessTaxPresetService');
const { findOwnedBusiness } = require('../services/ownedBusiness');

async function getBusinessProfileId(req) {
    if (!req.user?.id) return null;
    if (req.businessProfileId) return req.businessProfileId;
    if (req.user.businessProfileId) return req.user.businessProfileId;

    const profile = await findOwnedBusiness(req.app.get('prisma'), req.user.id, { select: { id: true } });
    return profile?.id || null;
}

function wrap(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (err) {
            const status = err.code === 'TAX_PRESET_NOT_FOUND' || err.code === 'BUSINESS_NOT_FOUND' ? 404
                : err.code === 'INVALID_TAX_PRESET' ? 400
                    : 500;
            return res.status(status).json({
                success: false,
                message: err.message,
                ...(err.code ? { code: err.code } : {}),
            });
        }
    };
}

router.use(protect, protectActive);

// Reading the presets is part of invoicing: staff who make or read invoices
// need them. This route had no permission check, so the business was looked
// up by the caller's ownership only and staff got 404. requirePermission
// resolves the business for the owner, staff holding one of these rights and
// a scoped admin, and sets req.businessProfileId.
router.get('/tax-presets', requirePermission(['invoices.view', 'invoices.manage', 'settings.manage']), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const presets = await listTaxPresets(req.app.get('prisma'), bpId);
    res.json({ success: true, presets });
}));

router.post('/tax-presets', requirePermission('settings.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const preset = await createTaxPreset(req.app.get('prisma'), bpId, req.body || {});
    res.status(201).json({ success: true, preset });
}));

router.patch('/tax-presets/:id', requirePermission('settings.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const preset = await updateTaxPreset(req.app.get('prisma'), bpId, req.params.id, req.body || {});
    res.json({ success: true, preset });
}));

router.delete('/tax-presets/:id', requirePermission('settings.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    await deleteTaxPreset(req.app.get('prisma'), bpId, req.params.id);
    res.json({ success: true, message: 'Tax preset deleted.' });
}));

module.exports = router;
