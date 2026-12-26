const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
const securityController = require('../controllers/securityController');
const appUnlockController = require('../controllers/appUnlockController');
const pinResetController = require('../controllers/pinResetController');
const setPasswordController = require('../controllers/setPasswordController');
const backupCodesController = require('../controllers/backupCodesController');
const authMiddleware = require('../middleware/authMiddleware.js');
const { validate } = require('../middleware/validate');
const { currentPasswordLimiter, strictLimiter } = require('../middleware/rateLimitMiddleware');
const {
    changePasswordSchema,
    setPasswordSchema,
    verify2FASchema,
    disable2FASchema,
    setPinSchema,
    setPinRotationSchema,
    verifyPinSchema,
    sendPhoneOtpSchema,
    verifyPhoneOtpSchema,
} = require('../services/validation/securitySchemas');

const protect = authMiddleware.protect;

// Zod edge-guards (additive). `protect` runs first (auth before validation,
// matching withdrawalRoutes); the `singleMessage` formatter reproduces each
// controller's exact { success:false, message:'…' } envelope. setup2FA takes no
// body, so it is left unguarded. Controllers retain their inline checks.
router.post('/2fa/setup', protect, securityController.setup2FA);
router.post('/2fa/verify', protect, validate(verify2FASchema, 'singleMessage'), securityController.verify2FA);
router.post('/2fa/disable', protect, validate(disable2FASchema, 'singleMessage'), securityController.disable2FA);
router.get('/2fa/backup-codes', protect, backupCodesController.status);
router.post('/2fa/backup-codes', protect, backupCodesController.create);
// Rotation requires the current PIN once one exists (validated in service).
router.post('/pin/set', protect, validate(setPinRotationSchema, 'singleMessage'), appUnlockController.setPinSecure);
// A forgotten PIN: a fresh Google or Apple sign-in of this account instead.
router.post('/pin/reset', protect, pinResetController.byProvider);
router.post('/pin/verify', protect, validate(verifyPinSchema, 'singleMessage'), securityController.verifyPin);
// The page asks for the current password first and says whether it is right,
// before a new one is chosen. The change itself proves it again.
router.post('/password/verify', protect, currentPasswordLimiter, securityController.verifyPassword);
router.post('/change-password', protect, currentPasswordLimiter, validate(changePasswordSchema, 'singleMessage'), securityController.changePassword);
// How this account signs in, and a first password for one that joined with
// Google or Apple and has none (controllers/setPasswordController.js).
router.get('/sign-in-methods', protect, setPasswordController.signInMethods);
router.post('/set-password', protect, validate(setPasswordSchema, 'singleMessage'), setPasswordController.setPassword);

// Phase L2 — Phone OTP verification (gates SMS sends)
router.post('/phone/send-otp', protect, validate(sendPhoneOtpSchema, 'singleMessage'), securityController.sendPhoneOtp);
router.post('/phone/verify-otp', protect, validate(verifyPhoneOtpSchema, 'singleMessage'), securityController.verifyPhoneOtp);

module.exports = router;

// ── Session Management (Enterprise Readiness) ──────────────────────────────
const sessionController = require('../controllers/sessionController');
router.get('/sessions', protect, sessionController.listSessions);
router.post('/sessions/revoke-all', protect, sessionController.revokeAllSessions);
router.post('/sessions/revoke-others', protect, sessionController.revokeOtherSessions);
router.post('/sessions/:id/revoke', protect, sessionController.revokeSession);
router.post('/devices/:id/forget', protect, sessionController.forgetDevice);

// ── GDPR Data Export (Enterprise Readiness) ───────────────────────────────
const dataExportController = require('../controllers/dataExportController');
router.get('/data-export', protect, dataExportController.exportUserData);
router.get('/data-export/file', protect, strictLimiter, dataExportController.downloadUserData);

// ── WebAuthn / Passkey Routes (Phase 2: Scalability & Security) ──────────────
const webauthnController = require('../controllers/webauthnController');

// Not open: no app or portal offers a passkey yet, and a way to sign in that
// nobody uses is only a way in. Before opening it, bring the controller to the
// library's present answers and refuse a locked account as the sign-in does.
const passkeys = (req, res, next) => (process.env.PASSKEYS_OPEN === 'true'
    ? next()
    : res.status(404).json({ success: false, code: 'PASSKEYS_NOT_OPEN', message: 'Signing in with a passkey is not available yet.' }));

// Registration (requires existing auth — user must be logged in to add a passkey)
router.post('/webauthn/register/begin', protect, passkeys, webauthnController.beginRegistration);
router.post('/webauthn/register/finish', protect, passkeys, webauthnController.finishRegistration);

// Login (no auth required — passwordless login via passkey)
router.post('/webauthn/login/begin', passkeys, webauthnController.beginLogin);
router.post('/webauthn/login/finish', passkeys, webauthnController.finishLogin);

// Credential management (requires auth)
router.get('/webauthn/credentials', protect, passkeys, webauthnController.listCredentials);
router.delete('/webauthn/credentials/:id', protect, passkeys, webauthnController.deleteCredential);

// =============================================================================
// MEMBER APP UNLOCK (server-managed factors)
//
// Separate purpose from enrolment and from phone verification. `/2fa/verify`
// ENROLLS the authenticator; `/phone/verify-otp` MUTATES phone identity. Neither
// may be used to unlock, and nothing here touches either. Device biometrics are
// handled locally by local_auth and never reach these routes.
// =============================================================================
router.get('/app-unlock/capabilities',   protect, appUnlockController.getAppUnlockCapabilities);
router.post('/app-unlock/pin/verify',    protect, appUnlockController.verifyAppUnlockPin);
router.post('/app-unlock/totp/verify',   protect, appUnlockController.verifyAppUnlockTotp);
router.post('/app-unlock/sms/send',      protect, appUnlockController.refuseSmsUnlock);
router.post('/app-unlock/sms/verify',    protect, appUnlockController.refuseSmsUnlock);

// PIN removal with fresh proof. The client must not say "removed" until this
// returns 200 — the handler writes the null hash before responding.
router.delete('/pin',                    protect, appUnlockController.removePin);

