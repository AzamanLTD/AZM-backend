const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const ssoController = require('../controllers/ssoController');
const refreshController = require('../controllers/refreshController');
const businessSessionController = require('../controllers/businessSessionController');
const adminSessionController = require('../controllers/adminSessionController');
const passwordResetController = require('../controllers/passwordResetController');
const pinResetController = require('../controllers/pinResetController');
const pinSignInController = require('../controllers/pinSignInController');
const { passwordResetLimiter, pinSignInLimiter, currentPasswordLimiter } = require('../middleware/rateLimitMiddleware');
const authMiddleware = require('../middleware/authMiddleware.js');
const { validate } = require('../middleware/validate');
const { loginSchema } = require('../services/validation/authSchemas');

const { protect, adminOnly } = authMiddleware;

// Existing password accounts retain login and recovery. New members use SSO.
router.post('/register', (_req, res) => res.status(403).json({
    success: false, code: 'SSO_REQUIRED', message: 'Continue with Google or Apple to create an account.',
}));
router.post('/login', validate(loginSchema, 'authList'), authController.login);
router.post('/sso', ssoController.ssoLogin);

// A new password for someone who forgot theirs.
router.get('/password-reset/options', passwordResetController.options);
router.post('/password-reset', passwordResetLimiter, passwordResetController.ask);
router.post('/password-reset/confirm', passwordResetLimiter, passwordResetController.confirm);

// A new PIN for someone who forgot theirs, by a link in their email.
router.get('/pin-reset/options', pinResetController.options);
router.post('/pin-reset', passwordResetLimiter, pinResetController.ask);
router.post('/pin-reset/confirm', passwordResetLimiter, pinResetController.confirm);

// Signing in with the PIN: at once on a known phone, with a link in the email
// on a new one. Not open: the PIN belongs to money and important acts, no app
// signs in with it, and a way in that nobody uses is only a way in.
const pinSignIn = (req, res, next) => (process.env.PIN_SIGN_IN_OPEN === 'true'
    ? next()
    : res.status(404).json({ success: false, code: 'PIN_SIGN_IN_NOT_OPEN', message: 'Sign in with Google, Apple or your email.' }));
router.post('/pin-signin', pinSignIn, pinSignInLimiter, pinSignInController.knownPhone);
router.post('/pin-signin/forget', pinSignInController.forget);
router.post('/new-phone', pinSignIn, passwordResetLimiter, pinSignInController.askNewPhone);
router.post('/new-phone/confirm', pinSignIn, passwordResetLimiter, pinSignInController.confirmNewPhone);

// Phase K: refresh-token rotation + logout.
router.post('/refresh', refreshController.refresh);
router.post('/logout', refreshController.logout);

// Business Portal browser sessions keep the rotated refresh token in an
// HttpOnly cookie. Browser login never exposes the refresh credential to JS.
router.post('/business-session/login', validate(loginSchema, 'authList'), businessSessionController.login);
router.post('/business-session/sso', businessSessionController.sso);
router.post('/business-session', businessSessionController.bootstrap);
router.post('/business-session/logout', businessSessionController.logout);

// Admin Portal browser sessions use a separate cookie namespace and enforce
// ADMIN at the session boundary. This prevents a vendor/customer refresh token
// from being accepted by an administrative browser session.
router.post('/admin-session/login', validate(loginSchema, 'authList'), adminSessionController.login);
router.post('/admin-session/sso', adminSessionController.sso);
router.post('/admin-session', adminSessionController.bootstrap);
router.post('/admin-session/logout', adminSessionController.logout);
// "Is it really you?" before the gravest acts (middleware/requireAdminProof).
router.post('/admin-session/proof', protect, adminOnly, currentPasswordLimiter, adminSessionController.proof);

router.get('/settings/rates', authController.getPublicRates);

const { generalLimiter } = require('../middleware/rateLimitMiddleware');
router.get('/platform/config', generalLimiter, async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        let settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        if (!settings) {
            settings = {
                fiatWithdrawalFeePct: 0.02,
                cryptoPlatformFeePct: 0.00,
                cryptoWithdrawalFeePct: 0.01,
                p2pFeePct: 0.02,
                tierThreshold: 1000,
                vendorShareUnder1k: 0.40,
                vendorShareOver1k: 0.50,
                bankMargin: 0.03,
                thirdPartyMargin: 0.02,
                susuProfitPct: 0.03
            };
        }
        return res.status(200).json({
            success: true,
            config: {
                fiatWithdrawalFeePct: Number(settings.fiatWithdrawalFeePct),
                cryptoPlatformFeePct: Number(settings.cryptoPlatformFeePct),
                cryptoWithdrawalFeePct: Number(settings.cryptoWithdrawalFeePct),
                p2pFeePct: Number(settings.p2pFeePct),
                tierThreshold: Number(settings.tierThreshold),
                vendorShareUnder1k: Number(settings.vendorShareUnder1k),
                vendorShareOver1k: Number(settings.vendorShareOver1k),
                bankMargin: Number(settings.bankMargin),
                thirdPartyMargin: Number(settings.thirdPartyMargin),
                susuProfitPct: Number(settings.susuProfitPct)
            }
        });
    } catch (e) {
        return res.status(200).json({
            success: true,
            config: {
                fiatWithdrawalFeePct: 0.02,
                cryptoPlatformFeePct: 0.00,
                cryptoWithdrawalFeePct: 0.01,
                p2pFeePct: 0.02,
                vendorShareUnder1k: 0.40,
                vendorShareOver1k: 0.50,
                bankMargin: 0.03,
                thirdPartyMargin: 0.02,
                susuProfitPct: 0.03
            }
        });
    }
});

router.get('/me/:id', protect, authController.getUserDetails);
router.put('/fcm-token', protect, authController.saveFcmToken);
router.post('/fcm-token', protect, authController.saveFcmToken);

module.exports = router;
