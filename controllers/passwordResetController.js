// controllers/passwordResetController.js
// =============================================================================
// Forgotten passwords, for the app and both portals (services/signIn/passwordReset.js).
//
//   GET  /api/auth/password-reset/options?place=   what this server can send
//   POST /api/auth/password-reset                  send a link or a code
//   POST /api/auth/password-reset/confirm          the proof and a new password
//
// Asking is answered before the account is looked up, with the same words for
// everyone. A reset never signs anyone in: they do that next, with the new
// password.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { normalizeE164 } = require('../services/identity/phoneHash');
const { TOTP_CODES, sendTotpUnavailable } = require('../src/services/totpStepClaimService');
const reset = require('../services/signIn/passwordReset');

const { SUPPORT, PLACES } = reset;
const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const placeOf = (value) => (typeof value === 'string' && Object.hasOwn(PLACES, value) ? value : 'app');

const REFUSALS = {
    RESET_INVALID: [400, 'That link or code is wrong, was used or is too old. Ask for a new one.'],
    RESET_TOTP_REQUIRED: [403, 'Enter your authenticator code or a backup code.'],
    RESET_TOTP_DENIED: [403, 'That code is not right. Use a fresh authenticator code or a backup code.'],
};

exports.options = (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json({ success: true, ...reset.availableChannels(req.app, placeOf(req.query.place)), support: SUPPORT });
};

exports.ask = (req, res) => {
    const { channel, email, phoneNumber } = req.body || {};
    const place = placeOf(req.body?.place);
    if (channel !== 'email' && channel !== 'text') return refuse(res, 400, 'CHANNEL_REQUIRED', 'Choose email or text.');
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (channel === 'email' && (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))) {
        return refuse(res, 400, 'EMAIL_REQUIRED', 'Enter the email address of your account.');
    }
    const number = typeof phoneNumber === 'string' && phoneNumber.length <= 40 ? normalizeE164(phoneNumber) : null;
    if (channel === 'text' && !number) return refuse(res, 400, 'PHONE_REQUIRED', 'Enter the phone number of your account.');
    if (!reset.availableChannels(req.app, place)[channel]) {
        return refuse(res, 503, 'RESET_CHANNEL_UNAVAILABLE',
            `We cannot send ${channel === 'email' ? 'emails' : 'texts'} right now. Write to ${SUPPORT} and we will help you.`);
    }

    const secret = reset.newSecret();
    res.set('Cache-Control', 'no-store');
    res.status(202).json(channel === 'email'
        ? {
            success: true,
            message: `If an account uses that email address, we have sent it a message. The link in it works for ${reset.LINK_MINUTES} minutes.`,
        }
        : {
            success: true, requestId: secret, codeLength: reset.CODE_LENGTH,
            message: `If an account has that number and it is verified, we have sent it a text. The code in it works for ${reset.CODE_MINUTES} minutes.`,
        });
    setImmediate(() => {
        reset.sendProof(req.app, { channel: channel === 'email' ? 'LINK' : 'TEXT', place, email: address, phoneNumber: number, secret, ipAddress: req.ip })
            .catch((err) => logger.error({ code: err.code || err.name, channel }, '[password-reset] could not be sent'));
    });
    return undefined;
};

exports.confirm = async (req, res) => {
    const { token, requestId, code, newPassword, totpToken } = req.body || {};
    // Checked first, so a password that is too short does not cost a try.
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 1024) {
        return refuse(res, 400, 'PASSWORD_INVALID', 'New password must be at least 8 characters long.');
    }
    try {
        res.set('Cache-Control', 'no-store');
        const done = await reset.finishReset(req.app, { token, requestId, code, newPassword, totpToken, ipAddress: req.ip });
        if (!done.ok) return refuse(res, REFUSALS[done.code][0], done.code, REFUSALS[done.code][1]);
        return res.json({ success: true, message: 'Your password is changed and every device is signed out. Sign in with the new one.' });
    } catch (err) {
        if (err?.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        logger.error({ code: err?.code || err?.name }, '[password-reset] failed');
        return refuse(res, 500, 'RESET_ERROR', 'Your password could not be changed. Nothing was changed. Try again.');
    }
};
