// controllers/appUnlockController.js
// =============================================================================
// MEMBER APP UNLOCK — HTTP surface.
//
// Every handler resolves the account from `req.user.id` (set by `protect`).
// No handler accepts a client-supplied user id, phone number or account
// reference: an unlock challenge belongs to the authenticated member only.
//
// These endpoints grant a VERDICT, never a session. Nothing here issues a token,
// sets a cookie or refreshes a login. A right PIN with `rememberDevice` does make
// the phone a known one, which can sign in with that PIN later
// (services/signIn/trustedDevices.js).
// =============================================================================

const logger = require('../src/config/logger');
const { AppUnlockService, SMS_UNLOCK_GONE } = require('../services/appUnlockService');
const pinReset = require('../services/signIn/pinReset');
const { rememberPhone } = require('../services/signIn/trustedDevices');
const { wrap } = require('../utils/catchAsync');

function _service(req) {
    const prisma = req.app.get('prisma');
    const smsService = req.app.get('smsService');
    return { prisma, service: new AppUnlockService({ prisma, smsService }) };
}

function _fail(res, verdict) {
    return res.status(verdict.status || 400).json({
        success: false,
        code: verdict.code,
        ...(verdict.message ? { message: verdict.message } : {}),
        ...(verdict.attemptsLeft !== undefined ? { attemptsLeft: verdict.attemptsLeft } : {}),
    });
}

// GET /api/security/app-unlock/capabilities — read-only, no enrolment, no proof.
exports.getAppUnlockCapabilities = async (req, res) => {
    try {
        const { prisma, service } = _service(req);
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) {
            return res.status(404).json({ success: false, code: 'USER_NOT_FOUND' });
        }
        const data = await service.capabilities(user);
        return res.status(200).json({ success: true, data: { ...data, forgotPin: pinReset.waysFor(req.app, user) } });
    } catch (error) {
        logger.error({ err: error }, '[appUnlock] capabilities failed');
        return res.status(503).json({ success: false, code: 'CAPABILITIES_UNAVAILABLE' });
    }
};

// POST /api/security/app-unlock/pin/verify
exports.verifyAppUnlockPin = async (req, res) => {
    try {
        const { prisma, service } = _service(req);
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) {
            return res.status(404).json({ success: false, code: 'USER_NOT_FOUND' });
        }
        const verdict = await service.verifyPin(user, req.body && req.body.pin);
        if (!verdict.ok) return _fail(res, verdict);
        // A phone that was signed in before PIN sign-in existed becomes a known one here.
        const known = await rememberPhone(req, user);
        return res.status(200).json({ success: true, data: { unlocked: true, method: 'pin', ...known } });
    } catch (error) {
        logger.error({ err: error }, '[appUnlock] pin verify failed');
        return res.status(503).json({ success: false, code: 'UNLOCK_UNAVAILABLE' });
    }
};

// POST /api/security/app-unlock/totp/verify
exports.verifyAppUnlockTotp = async (req, res) => {
    try {
        const { prisma, service } = _service(req);
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) {
            return res.status(404).json({ success: false, code: 'USER_NOT_FOUND' });
        }
        const verdict = await service.verifyTotp(user, req.body && req.body.token);
        if (!verdict.ok) return _fail(res, verdict);
        return res.status(200).json({ success: true, data: { unlocked: true, method: 'totp' } });
    } catch (error) {
        logger.error({ err: error }, '[appUnlock] totp verify failed');
        return res.status(503).json({ success: false, code: 'UNLOCK_UNAVAILABLE' });
    }
};

// POST /api/security/app-unlock/sms/send and /sms/verify — kept for installed
// apps that still offer a texted code. Nothing is sent, read or written.
exports.refuseSmsUnlock = (_req, res) => _fail(res, SMS_UNLOCK_GONE);

// DELETE /api/security/pin — real removal, with fresh proof.
exports.removePin = async (req, res) => {
    try {
        const { prisma, service } = _service(req);
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) {
            return res.status(404).json({ success: false, code: 'USER_NOT_FOUND' });
        }
        const verdict = await service.removePin(user, req.body || {});
        if (!verdict.ok) return _fail(res, verdict);
        return res.status(200).json({ success: true, data: { pinConfigured: false } });
    } catch (error) {
        logger.error({ err: error }, '[appUnlock] pin removal failed');
        return res.status(503).json({ success: false, code: 'PIN_REMOVAL_UNAVAILABLE' });
    }
};

/**
 * POST /api/security/pin/set
 *
 * Replaces the old handler, which accepted { pin } and overwrote an existing
 * hash with no proof of ownership. Enrolling a first PIN is allowed; rotating
 * one requires the current PIN.
 */
exports.setPinSecure = wrap(async function setPinSecure(req, res) {
    const prisma = req.app.get('prisma');
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'User not found.' });

        const body = req.body || {};
        const { service } = _service(req);
        const result = await service.setPin(user, { newPin: body.pin, currentPin: body.currentPin });

        if (!result.ok) {
            return res.status(result.status || 400).json({
                success: false,
                code: result.code,
                message: result.message || (result.code === 'PIN_FORMAT_INVALID'
                    ? 'PIN must be exactly 4 digits.'
                    : 'PIN change was refused.'),
                ...(result.attemptsLeft !== undefined ? { attemptsLeft: result.attemptsLeft } : {}),
            });
        }
        pinReset.tellAboutNewPin(req.app, user.id);
        return res.status(200).json({ success: true, message: 'PIN updated.' });
    } catch (err) {
        return res.status(500).json({ success: false, code: 'PIN_SET_FAILED', message: 'Request failed.' });
    }
});
