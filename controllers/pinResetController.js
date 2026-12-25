// controllers/pinResetController.js
// =============================================================================
// A forgotten PIN (services/signIn/pinReset.js).
//
//   GET  /api/auth/pin-reset/options    what this server can do now
//   POST /api/auth/pin-reset            email a link
//   POST /api/auth/pin-reset/confirm    the link and a new PIN
//   POST /api/security/pin/reset        signed in: a fresh Google or Apple sign-in
//
// Asking is answered before the account is looked up, with the same words for
// everyone.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { TOTP_CODES, sendTotpUnavailable } = require('../src/services/totpStepClaimService');
const { STATE_UNAVAILABLE_CODE } = require('../services/appUnlockService');
const { newSecret, SUPPORT } = require('../services/signIn/passwordReset');
const { whyEasy } = require('../services/signIn/easyPin');
const pins = require('../services/signIn/pinReset');

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });

const REFUSALS = {
    RESET_INVALID: [400, 'That link is wrong, was used or is too old. Ask for a new one.'],
    RESET_TOTP_REQUIRED: [403, 'Enter your authenticator code or a backup code.'],
    RESET_TOTP_DENIED: [403, 'That code is not right. Use a fresh authenticator code or a backup code.'],
};

/** Judged first, so a PIN that is refused does not cost a try. */
function refusedPin(res, pin) {
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) return refuse(res, 400, 'PIN_FORMAT_INVALID', 'PIN must be exactly 4 digits.');
    const easy = whyEasy(pin);
    return easy ? refuse(res, 400, 'PIN_TOO_EASY', easy) : null;
}

async function finish(res, work) {
    res.set('Cache-Control', 'no-store');
    try {
        const done = await work();
        if (done.ok) return res.json({ success: true, message: 'Your new PIN is set.' });
        const [status, message] = REFUSALS[done.code] || [done.status, done.message];
        return refuse(res, status, done.code, message);
    } catch (err) {
        if (err?.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        logger.error({ code: err?.code || err?.name }, '[pin-reset] failed');
        return err?.code === STATE_UNAVAILABLE_CODE
            ? refuse(res, 503, err.code, 'We cannot check that right now. Nothing was changed. Try again.')
            : refuse(res, 500, 'RESET_ERROR', 'Your PIN could not be changed. Try again.');
    }
}

exports.options = (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json({ success: true, ...pins.availableWays(req.app), support: SUPPORT });
};

exports.ask = (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return refuse(res, 400, 'EMAIL_REQUIRED', 'Enter the email address of your account.');
    }
    if (!pins.availableWays(req.app).email) {
        return refuse(res, 503, 'RESET_CHANNEL_UNAVAILABLE',
            `We cannot send emails right now. Use Google or Apple instead, or write to ${SUPPORT}.`);
    }
    const secret = newSecret();
    res.set('Cache-Control', 'no-store');
    res.status(202).json({
        success: true,
        message: `If an account uses that email address, we have sent it a message. The link in it works for ${pins.LINK_MINUTES} minutes.`,
    });
    setImmediate(() => {
        pins.sendLink(req.app, { email, secret })
            .catch((err) => logger.error({ code: err.code || err.name }, '[pin-reset] could not be sent'));
    });
    return undefined;
};

exports.confirm = (req, res) => {
    const { token, newPin, totpToken } = req.body || {};
    return refusedPin(res, newPin)
        || finish(res, () => pins.finishByLink(req.app, { token, newPin, totpToken, ipAddress: req.ip }));
};

exports.byProvider = (req, res) => {
    const { provider, idToken, newPin, totpToken } = req.body || {};
    return refusedPin(res, newPin)
        || finish(res, () => pins.finishByProvider(req.app, { userId: req.user.id, provider, idToken, newPin, totpToken, ipAddress: req.ip }));
};
