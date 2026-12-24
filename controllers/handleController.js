'use strict';
const logger = require('../src/config/logger');
const handles = require('../services/onboarding/handleService');

// =============================================================================
// GET /api/handles/check?handle=kofi   (public, rate limited by address)
//   200 { success, handle, available, status: AVAILABLE|TAKEN|INVALID,
//         reason?, code?, message?, suggestions }   code and message come with
//         reason RESERVED and say why
// Answers free or taken and nothing else about anyone: a name an account owns
// and a name someone is holding both read TAKEN. `handle` echoes the text that
// was checked so the app can discard an answer for older text.
// =============================================================================
exports.checkHandle = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const raw = typeof req.query.handle === 'string' ? req.query.handle : '';
        const result = await handles.checkHandle(prisma, raw);
        const suggestions = result.status === 'TAKEN' ? await handles.suggestFree(prisma, result.handle) : [];
        return res.status(200).json({
            success: true,
            handle: result.handle,
            available: result.status === 'AVAILABLE',
            status: result.status,
            ...(result.reason ? { reason: result.reason } : {}),
            ...(result.refusal || {}),
            suggestions,
        });
    } catch (error) {
        logger.error({ err: error }, '[handles.check] error');
        return res.status(500).json({ success: false, message: 'Could not check the name right now.' });
    }
};

// =============================================================================
// POST /api/handles/hold   (public, rate limited by address)
//   body { handle, deviceId }   deviceId: a random 16-64 character nonce the
//   app makes once per install, [A-Za-z0-9_-].
//   201 { success, held: true, holdId, handle, expiresAt, holdSeconds }
//   409 { success:false, held:false, code:'HANDLE_TAKEN', suggestions }
//   400 { success:false, held:false, code:'HANDLE_INVALID', reason } or
//       code:'DEVICE_INVALID'
// The hold lasts 10 minutes. It is not ownership: the name is the person's when
// POST /api/auth/register is called with this holdId and succeeds.
// =============================================================================
exports.holdHandle = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { handle, deviceId } = req.body || {};
        const result = await handles.holdHandle(prisma, handle, deviceId);
        if (result.held) {
            return res.status(201).json({
                success: true,
                held: true,
                holdId: result.holdId,
                handle: result.handle,
                expiresAt: result.expiresAt.toISOString(),
                holdSeconds: handles.HOLD_MINUTES * 60,
            });
        }
        if (result.code === 'HANDLE_TAKEN') {
            const suggestions = await handles.suggestFree(prisma, String(handle).trim());
            return res.status(409).json({ success: false, held: false, code: result.code, message: 'That name was just taken.', suggestions });
        }
        return res.status(400).json({
            success: false,
            held: false,
            code: result.code,
            ...(result.reason ? { reason: result.reason } : {}),
            message: result.code === 'DEVICE_INVALID' ? 'deviceId must be 16 to 64 letters, digits, underscores or hyphens.' : (result.refusal?.message || 'That name is not allowed.'),
        });
    } catch (error) {
        logger.error({ err: error }, '[handles.hold] error');
        return res.status(500).json({ success: false, held: false, message: 'Could not hold the name right now.' });
    }
};
