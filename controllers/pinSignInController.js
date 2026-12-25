// controllers/pinSignInController.js
// =============================================================================
// Signing in with the PIN (services/signIn/pinSignIn.js).
//
//   POST /api/auth/pin-signin          a known phone: its credential and the PIN
//   POST /api/auth/pin-signin/forget   a known phone gives up its credential
//   POST /api/auth/new-phone           email and PIN: sends the code by email
//   POST /api/auth/new-phone/confirm   that code, on the phone that asked
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { TOTP_CODES, sendTotpUnavailable } = require('../src/services/totpStepClaimService');
const { availableChannels, newSecret, CODE_LENGTH, CODE_MINUTES } = require('../services/signIn/passwordReset');
const { forgetThisPhone } = require('../services/signIn/trustedDevices');
const pinSignIn = require('../services/signIn/pinSignIn');

const refuse = (res, status, code, message, more = {}) => res.status(status).json({ success: false, code, message, ...more });
const isPin = (pin) => typeof pin === 'string' && /^\d{4}$/.test(pin);

const REFUSALS = {
    RESET_INVALID: [400, 'APPROVAL_INVALID', 'That code is wrong, was used or is too old. Ask for a new one on this phone.'],
    // The same codes as every other sign-in, so an app asks for it the same way.
    RESET_TOTP_REQUIRED: [403, 'SSO_TOTP_REQUIRED', 'Enter your authenticator code.'],
    RESET_TOTP_DENIED: [403, 'SSO_TOTP_DENIED', 'Use a fresh authenticator code and try again.'],
};

async function signIn(res, work) {
    res.set('Cache-Control', 'no-store');
    try {
        const done = await work();
        if (done.ok) return res.json(done.answer);
        const [status, code, message] = REFUSALS[done.code] || [done.status, done.code, done.message];
        return refuse(res, status, code, message, done.attemptsLeft === undefined ? {} : { attemptsLeft: done.attemptsLeft });
    } catch (err) {
        if (err?.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        if (err?.code === 'SIGN_IN_AGAIN') return refuse(res, err.status, err.code, err.message);
        logger.error({ code: err?.code || err?.name }, '[pin-signin] failed');
        return refuse(res, 500, 'SIGN_IN_ERROR', 'Signing in did not work. Try again.');
    }
}

exports.knownPhone = (req, res) => {
    const { device, pin } = req.body || {};
    if (!isPin(pin)) return refuse(res, 400, 'PIN_FORMAT_INVALID', 'PIN must be exactly 4 digits.');
    return signIn(res, () => pinSignIn.onKnownPhone(req, { device, pin }));
};

exports.forget = async (req, res) => {
    try {
        await forgetThisPhone(req.app.get('prisma'), req.body?.device);
        return res.json({ success: true });
    } catch (err) {
        logger.error({ code: err.code || err.name }, '[pin-signin] could not forget a phone');
        return refuse(res, 500, 'FORGET_ERROR', 'That did not work. Try again.');
    }
};

exports.askNewPhone = (req, res) => {
    const { email, pin } = req.body || {};
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
        return refuse(res, 400, 'EMAIL_REQUIRED', 'Enter the email address of your account.');
    }
    if (!isPin(pin)) return refuse(res, 400, 'PIN_FORMAT_INVALID', 'PIN must be exactly 4 digits.');
    if (!availableChannels(req.app, 'app').email) {
        return refuse(res, 503, 'EMAIL_UNAVAILABLE', 'We cannot send emails right now. Sign in with Google or Apple instead.');
    }
    const secret = newSecret();
    res.set('Cache-Control', 'no-store');
    res.status(202).json({
        success: true, requestId: secret, codeLength: CODE_LENGTH, minutes: CODE_MINUTES,
        message: `If that email and PIN are right, we have sent you an email. Open its link on this phone within ${CODE_MINUTES} minutes.`,
    });
    setImmediate(() => {
        pinSignIn.sendApproval(req.app, { email: address, pin, secret })
            .catch((err) => logger.error({ code: err.code || err.name }, '[new-phone] could not be sent'));
    });
    return undefined;
};

exports.confirmNewPhone = (req, res) => {
    const { requestId, code, totpToken } = req.body || {};
    return signIn(res, () => pinSignIn.finishOnNewPhone(req, { requestId, code, totpToken }));
};
