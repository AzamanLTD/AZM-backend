// middleware/requireDeletionReauth.js
// =============================================================================
// Fresh proof that the person at the keyboard owns the account, for the one
// action that cannot be taken back. A session token alone is never enough: a
// stolen or left-open phone must not be able to start a deletion.
//
//   Account with a password        the password, always.
//   Account without one (it signed in with Google or Apple)
//                                  a fresh provider sign-in: ssoProvider and an
//                                  ssoIdToken that Firebase Admin verifies, that
//                                  belongs to the provider id linked to this
//                                  account, and that was signed in within the last
//                                  five minutes (auth_time).
//   Two-factor on                  AND the authenticator code (totpToken), claimed
//                                  through the shared single-use authority so a
//                                  code spent here is spent everywhere.
//
// The password is checked before the code, so a wrong password never spends a
// code. Credentials are read from the body, checked, and removed from it.
// Nothing here logs or stores a password, a code or a token.
//
// The money step-up grant (requireActionStepUp) is not used: a grant is bound to
// an amount and a destination, and a deletion has neither.
// =============================================================================
'use strict';

const bcrypt = require('bcryptjs');
const logger = require('../src/config/logger');
const {
    verifyAndClaimTotp,
    sendTotpFailure,
    sendTotpUnavailable,
    TOTP_CODES,
} = require('../src/services/totpStepClaimService');

const { verifyProviderSignIn, FRESH_SIGN_IN_SECONDS } = require('../services/providerReauth');

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });

function requireDeletionReauth({ now = () => Date.now() } = {}) {
    return async (req, res, next) => {
        try {
            const prisma = req.app.get('prisma');
            const userId = req.user && req.user.id;
            if (!userId) return refuse(res, 401, 'AUTH_REQUIRED', 'Authentication required.');
            const body = req.body || {};

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { password: true, isTwoFactorEnabled: true, twoFactorSecret: true, googleId: true, appleId: true },
            });
            if (!user) return refuse(res, 401, 'AUTH_REQUIRED', 'Authentication required.');

            const hasPassword = typeof user.password === 'string' && user.password.length > 0;
            if (hasPassword) {
                if (typeof body.password !== 'string' || !body.password) {
                    return refuse(res, 401, 'PASSWORD_REQUIRED', 'Your password is needed to confirm this.');
                }
                const match = await bcrypt.compare(body.password, user.password);
                if (!match) return refuse(res, 401, 'PASSWORD_INVALID', 'That password is not right.');
            } else {
                const verdict = await verifyProviderSignIn({
                    provider: body.ssoProvider, idToken: body.ssoIdToken, user, nowSeconds: Math.floor(now() / 1000),
                });
                if (!verdict.ok) return refuse(res, verdict.status, verdict.code, verdict.message);
            }

            if (user.isTwoFactorEnabled) {
                if (!body.totpToken) return refuse(res, 401, '2FA_REQUIRED', 'Your authenticator code is needed to confirm this.');
                const verdict = await verifyAndClaimTotp({ prisma, userId, secret: user.twoFactorSecret, token: body.totpToken });
                if (!verdict.ok) {
                    if (verdict.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
                    return sendTotpFailure(res, verdict, { invalidStatus: 401, invalidMessage: 'That authenticator code is not right.' });
                }
            }

            delete body.password; delete body.totpToken; delete body.ssoIdToken; delete body.ssoProvider;
            return next();
        } catch (err) {
            if (err && err.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
            logger.error({ err }, '[deletion-reauth] error');
            return refuse(res, 500, 'REAUTH_ERROR', 'Confirmation failed. Nothing was changed.');
        }
    };
}

module.exports = { requireDeletionReauth, FRESH_SIGN_IN_SECONDS };
