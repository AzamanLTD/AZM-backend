'use strict';

// Fresh proof that the owner is at the keyboard, for a change a thief with an
// unlocked phone would make. Any one of:
//   pin                          the app unlock PIN, with its own tries
//   password, and totpToken when the authenticator is on
//   ssoProvider + ssoIdToken     for an account that has no password
//                                (middleware/requireDeletionReauth)
// Read from the body, checked and taken out of it. Nothing is logged.

const { requireDeletionReauth } = require('./requireDeletionReauth');
const { AppUnlockService } = require('../services/appUnlockService');
const { wrap } = require('../utils/catchAsync');

const SAID = Object.freeze({
    PIN_INVALID: 'That PIN is not right.',
    PIN_LOCKED: 'Too many wrong PINs. Wait a while, or use your password.',
    PIN_NOT_CONFIGURED: 'You have not set a PIN. Use your password.',
});

const byPassword = requireDeletionReauth();

const byPin = wrap(async (req, res, next) => {
    const prisma = req.app.get('prisma');
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(401).json({ success: false, code: 'AUTH_REQUIRED', message: 'Please sign in.' });
    const verdict = await new AppUnlockService({ prisma, smsService: req.app.get('smsService') }).verifyPin(user, req.body.pin);
    if (!verdict.ok) {
        return res.status(verdict.status || 400).json({
            success: false, code: verdict.code, message: SAID[verdict.code] || 'Your PIN could not be checked. Try again.',
            ...(verdict.attemptsLeft !== undefined ? { attemptsLeft: verdict.attemptsLeft } : {}),
        });
    }
    delete req.body.pin;
    return next();
});

const requireOwnerProof = (req, res, next) => (req.body && req.body.pin !== undefined ? byPin : byPassword)(req, res, next);

module.exports = { requireOwnerProof };
