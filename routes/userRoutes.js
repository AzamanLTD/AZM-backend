// routes/userRoutes.js
// =============================================================================
// AZAMAN V4 — USER ROUTES
// Mounted at /api/users. Includes profile, preferences, onboarding, balance.
// =============================================================================

const logger = require('../src/config/logger');
const express = require('express');
const router = express.Router();
const userController = require('../controllers/userController');
const userPreferencesController = require('../controllers/userPreferencesController');
const profileController = require('../controllers/profileController');
const identityController = require('../controllers/identityController');
const milestoneController = require('../controllers/milestoneController');
const securityLogController = require('../controllers/securityLogController');
const businessInvoiceController = require('../controllers/businessInvoiceController');
const privacyController = require('../controllers/privacyController');
const authMiddleware = require('../middleware/authMiddleware.js');
const avatarUpload = require('../middleware/avatarUploadMiddleware.js');
const { strictLimiter } = require('../middleware/rateLimitMiddleware');

const protect = authMiddleware.protect;

// Async wrapper — catches rejected promises and forwards to Express error handler
function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// ─── PHASE 6: IDENTITY + CONTACT DISCOVERY ───────────────────────────────────
// Find a user by Azaman ID; discover contacts (hash-matched, rate-limited);
// toggle discoverability. All require auth; discovery is strictly limited
// because it accepts a batch of phone-number hashes.
router.get('/lookup/:azamanId', protect, identityController.lookup);
router.post('/discover', protect, strictLimiter, identityController.discover);
router.put('/discoverable', protect, identityController.setDiscoverable);

// ─── PROFILE ─────────────────────────────────────────────────────────────────
router.get('/profile', protect, profileController.getProfile);
router.put('/profile', protect, profileController.updateProfile);
// Phase K — dedicated avatar upload endpoint. Stores under /uploads/avatars/
// (was de-facto /uploads/proofs/ via the trade-proof multer config — KYC
// docs and avatars must not share storage).
router.post(
    '/profile/avatar',
    protect,
    (req, res, next) => {
        // Catch multer errors (file too large, wrong type) and return JSON
        avatarUpload.single('avatar')(req, res, (err) => {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message || 'File upload error.',
                });
            }
            next();
        });
    },
    profileController.uploadAvatar
);

// ─── BALANCE (REST fallback for socket) ──────────────────────────────────────
router.get('/balance', protect, profileController.getBalance);

// ─── DASHBOARD (Home screen data — single call) ─────────────────────────────
router.get('/dashboard', protect, profileController.getDashboard);

// ─── ONBOARDING ──────────────────────────────────────────────────────────────
router.get('/onboarding', protect, profileController.getOnboarding);
router.put('/onboarding', protect, profileController.updateOnboarding);
router.post('/onboarding/complete', protect, profileController.completeOnboarding);

// ─── USER PREFERENCES (cross-device sync) ────────────────────────────────────
router.get('/preferences', protect, userPreferencesController.getPreferences);
router.put('/preferences/theme', protect, userPreferencesController.updateTheme);
router.put('/preferences/shortcuts', protect, userPreferencesController.updateShortcuts);
router.put('/preferences', protect, userPreferencesController.updateAll);
// B-10: preferred display currency (USD, GHS, NGN, KES, etc.)
router.put('/preferences/currency', protect, userPreferencesController.updatePreferredCurrency);

// Notification preferences & quiet hours
router.get('/me/notification-preferences', protect, wrap(async (req, res) => {
    const prisma = require('../lib/prisma');
    const user = await prisma.prisma.user.findUnique({
        where: { id: req.user.id },
        select: { notificationPrefs: true },
    });
    // Return defaults if not set
    const prefs = user?.notificationPrefs || {
        pushEnabled: true,
        inAppEnabled: true,
        emailEnabled: false,
        quietHoursEnabled: false,
        quietStart: '22:00',
        quietEnd: '07:00',
        categories: {
            money: true, social: true, chat: true,
            security: true, system: true, vendor: true, admin: true,
        },
        bypassQuiet: {
            money: false, social: false, chat: false,
            security: true, system: false, vendor: false, admin: false,
        },
    };
    res.json({ data: prefs });
}));

router.put('/me/notification-preferences', protect, wrap(async (req, res) => {
    const prisma = require('../lib/prisma');
    const {
        pushEnabled, inAppEnabled, emailEnabled,
        quietHoursEnabled, quietStart, quietEnd,
        categories, bypassQuiet,
    } = req.body;

    const prefs = {
        pushEnabled: typeof pushEnabled === 'boolean' ? pushEnabled : true,
        inAppEnabled: typeof inAppEnabled === 'boolean' ? inAppEnabled : true,
        emailEnabled: typeof emailEnabled === 'boolean' ? emailEnabled : false,
        quietHoursEnabled: typeof quietHoursEnabled === 'boolean' ? quietHoursEnabled : false,
        quietStart: quietStart || '22:00',
        quietEnd: quietEnd || '07:00',
        categories: categories || {
            money: true, social: true, chat: true,
            security: true, system: true, vendor: true, admin: true,
        },
        bypassQuiet: bypassQuiet || {
            money: false, social: false, chat: false,
            security: true, system: false, vendor: false, admin: false,
        },
    };

    await prisma.prisma.user.update({
        where: { id: req.user.id },
        data: { notificationPrefs: prefs },
    });

    res.json({ data: prefs });
}));

// ─── MILESTONES & SECURITY LOGS ──────────────────────────────────────────────
router.get('/me/milestones', protect, milestoneController.getMilestones);
router.get('/me/security-logs', protect, securityLogController.getSecurityLogs);

// ─── INCOMING INVOICES (Discovery Sprint 2026-06-20) ─────────────────────────
// Customer-facing list of bills sent to this user by businesses.
// Reachable at GET /api/users/invoices.
router.get('/invoices', protect, businessInvoiceController.listMyInvoices);

// ─── WHO MAY SEE AND REACH ME ────────────────────────────────────────────────
// `protect`, not `protectActive`: a restricted account may still protect itself.
router.get('/me/privacy-choices', protect, privacyController.get);
router.put('/me/privacy-choices', protect, privacyController.put);

// ─── C-9: User online status for chat top nav ────────────────────────────────
router.get('/:id/status', protect, userController.getUserStatus);

// ─── ACCOUNT MANAGEMENT ──────────────────────────────────────────────────────
router.post('/delete', protect, userController.deleteAccount);

module.exports = router;
