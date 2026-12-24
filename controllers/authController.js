// controllers/authController.js
// =============================================================================
// AZAMAN V3 — AUTH CONTROLLER (Production-Hardened)
//
// SECURITY FIXES APPLIED:
//   - Removed hardcoded admin backdoor (CRITICAL-1)
//   - Removed JWT secret fallback (CRITICAL-2)
//   - Admin provisioning via secure env vars only (ADMIN_SEED_EMAIL/PASSWORD)
//   - Admin seed only runs once on first login attempt with those credentials
// =============================================================================

const logger = require('../src/config/logger');
const bcrypt = require('bcryptjs');
const { checkLockout, recordFailedAttempt, resetFailedAttempts } = require('../middleware/accountLockout');
const { issueTokenPair, SessionsEndedError } = require('../services/authTokenService');
const { sendTotpUnavailable, TotpClaimStoreUnavailableError } = require('../src/services/totpStepClaimService');
const { checkSignInCode } = require('../services/signIn/signInCode');
const { automaticHandle, accountName } = require('../services/accountNames');
const { refuseNewHandle } = require('../services/onboarding/handlePolicy');
const handleService = require('../services/onboarding/handleService');
const { referralForNewAccount } = require('../services/onboarding/referralService');

// Who signed in, as the login answer tells the client (the app stores role,
// id and balances from it; the admin portal's session login refuses anyone
// whose answer does not say ADMIN; the business portal reads role and id).
// Read with this select only: the signing fields (id, username, role,
// tokenVersion) and the account's own display fields. Never the password
// hash, the 2FA secret or the PIN hash.
const LOGIN_ANSWER_SELECT = Object.freeze({
    id: true,
    username: true,
    email: true,
    role: true,
    tokenVersion: true,
    displayName: true,
    profilePictureUrl: true,
    kycStatus: true,
    availableBalance: true,
    azmBalance: true,
    vendorLevel: true,
    loyaltyTier: true,
    onboardingCompleted: true,
    selectedTheme: true,
    tradesCompleted: true,
    preferredCurrency: true,
});

// Calendar-day difference (UTC midnight-to-midnight), NOT a rolling 24h
// window. See the BUGFIX note at the login-streak call site for why this
// matters — comparing raw elapsed ms silently breaks streaks for anyone
// whose login time drifts earlier day over day.
function _daysBetweenCalendarDates(a, b) {
    const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
    const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((utcB - utcA) / (1000 * 60 * 60 * 24));
}

// ── Startup validation ───────────────────────────────────────────────────────
// CRITICAL-2: Crash immediately if JWT_SECRET is not configured.
// This prevents accidental deployment with a guessable default secret.
// (The token-signing logic itself moved to services/authTokenService.js in
// Phase K. The startup-crash guard stays here because authController is
// imported early in routes/authRoutes.js and we want the process to refuse
// to even boot without a secret.)
if (!process.env.JWT_SECRET && process.env.NODE_ENV !== 'test') {
    logger.error('═══════════════════════════════════════════════════════════════');
    logger.error('  FATAL: JWT_SECRET environment variable is NOT SET.');
    logger.error('  The server CANNOT start without a cryptographic signing key.');
    logger.error('  Set JWT_SECRET in your .env file or deployment config.');
    logger.error('═══════════════════════════════════════════════════════════════');
    process.exit(1);
}

// ── Input Validation Helpers ─────────────────────────────────────────────────

const validateLoginInput = (email, password) => {
    const errors = [];
    if (!email || typeof email !== 'string' || email.trim() === '') {
        errors.push('Email is required');
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push('Invalid email format');
    }
    if (!password || typeof password !== 'string' || password.trim() === '') {
        errors.push('Password is required');
    }
    return errors;
};

const validateRegisterInput = (username, email, password) => {
    const errors = [];
    if (!username || typeof username !== 'string' || username.trim() === '') {
        errors.push('Username is required');
    } else if (username.length < 3) {
        errors.push('Username must be at least 3 characters long');
    } else if (username.length > 30) {
        errors.push('Username must be 30 characters or fewer');
    } else if (!/^[a-zA-Z0-9_]+$/.test(username)) {
        errors.push('Username can only contain letters, numbers, and underscores');
    }
    if (!email || typeof email !== 'string' || email.trim() === '') {
        errors.push('Email is required');
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push('Invalid email format');
    }
    if (!password || typeof password !== 'string' || password.trim() === '') {
        errors.push('Password is required');
    } else if (password.length < 8) {
        errors.push('Password must be at least 8 characters long');
    } else {
        // Complexity: enforce the same rules the Flutter UI shows, so a direct
        // API call (e.g. Postman) cannot bypass them with a weak password.
        const hasUpper = /[A-Z]/.test(password);
        const hasNumber = /[0-9]/.test(password);
        const hasSpecial = /[!@#$%^&*(),.?":{}|<>]/.test(password);
        if (!hasUpper || !hasNumber || !hasSpecial) {
            errors.push('Password must contain at least one uppercase letter, one number, and one special character (!@#$%^&*)');
        }
    }
    return errors;
};

// =============================================================================
// REGISTER
// =============================================================================
exports.register = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        // handleHoldId: the hold POST /api/handles/hold gave for this name.
        // referredByCode: an influencer's code, applied the same way as on /sso.
        const { email, password, phoneNumber, handleHoldId, referredByCode } = req.body;
        const automatic = req.body.automaticHandle === true && req.body.username === undefined;
        const username = automatic ? automaticHandle() : req.body.username;

        const validationErrors = validateRegisterInput(username, email, password);
        if (validationErrors.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Validation failed",
                errors: validationErrors
            });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const trimmedUsername = username.trim();

        // Names the platform keeps for itself (admin, support, the verticals...)
        // and names that read as Azaman staff. The app shows the message.
        const nameRefusal = automatic ? null : refuseNewHandle(trimmedUsername);
        if (nameRefusal) {
            return res.status(400).json({
                success: false,
                ...nameRefusal,
                ...(nameRefusal.code === 'NAME_RESERVED' ? { errors: ['That username is not available'] } : {}),
            });
        }

        // Check if user exists. A username is unique without regard to letter
        // case ("Kofi" and "kofi" are the same name).
        const userExists = await prisma.user.findFirst({
            where: {
                OR: [
                    { email: normalizedEmail },
                    { username: { equals: trimmedUsername, mode: 'insensitive' } }
                ]
            }
        });

        if (userExists) {
            return res.status(400).json({
                success: false,
                message: userExists.email === normalizedEmail
                    ? "Email already registered"
                    : "Username already taken"
            });
        }

        // Another person's unexpired hold on this name is a reason to refuse; the
        // person's own hold (handleHoldId) is not.
        const heldByOther = await handleService.holdBlocksHandle(
            prisma,
            trimmedUsername,
            typeof handleHoldId === 'string' ? handleHoldId : null
        );
        if (heldByOther) {
            return res.status(400).json({
                success: false,
                message: "Username already taken"
            });
        }

        const salt = await bcrypt.genSalt(12);
        const hashedPassword = await bcrypt.hash(password, salt);

        // PHASE 6: mint a unique Azaman_ID up front so the new row is born
        // fully identifiable. phoneHash stays null until OTP verification.
        const { IdentityService } = require('../services/identity/identity.service');
        const identitySvc = new IdentityService(prisma);
        const azamanId = await identitySvc.generateUniqueAzamanId();
        const trimmedPhone = phoneNumber ? String(phoneNumber).trim() : null;

        // phoneHash stays null until the number is OTP-verified (it is the
        // peppered hash contact discovery compares, set on verification). This
        // block used to call crypto.createHash without importing crypto, so a
        // sign-up that sent a phone number failed with a 500; and an unverified
        // number must not become a discovery hash anyway.
        const phoneHash = null;

        // A referral code counts only when an influencer holds it; the account is
        // created either way and the answer says what happened.
        const { data: referralData, referral } = await referralForNewAccount(prisma, referredByCode, { phoneNumber: trimmedPhone });

        const newUser = await prisma.user.create({
            data: {
                ...referralData,
                username: trimmedUsername,
                ...(automatic ? { displayName: accountName(null, normalizedEmail) } : {}),
                email: normalizedEmail,
                password: hashedPassword,
                availableBalance: 0.0,
                azamanId,
                phoneHash,
                // Optional phone — used by the pre-registration vouch hook
                // below to auto-link any pending VouchRecord rows that
                // someone vouched for using this phone number while the
                // user wasn't yet on the platform. phoneHash stays null until
                // the number is OTP-verified (Contact_Discovery gate).
                phoneNumber: trimmedPhone,
            }
        });

        // The name is the person's now: drop the hold on it (best effort).
        handleService.releaseHold(prisma, trimmedUsername)
            .catch((err) => logger.warn({ err: err }, '[auth.register] hold release error'));

        // ── Master Sprint (2026-05-27): Pre-registration Vouch Hook ─────
        // Scan VouchRecord for any rows that targeted this user via phone
        // number while they were off-platform, then re-key them to the
        // freshly minted userId. Fire-and-forget so a hook failure can't
        // block registration.
        if (newUser.phoneNumber) {
            setImmediate(() => {
                const { adminAlertService } = require('../services/adminAlertService');
                const { SusuService } = require('../services/susuService');
                SusuService.linkPreRegistrationVouches(prisma, newUser.id, newUser.phoneNumber)
                    .then((linked) => {
                        if (linked > 0) {
                            logger.info(`[auth.register] Linked ${linked} pre-registration vouches for user ${newUser.id}`);
                        }
                    })
                    .catch((err) => logger.error({ err: err }, '[auth.register] Vouch link error'));
            });
        }

        // Auto-generate tokens on registration so user doesn't need to login separately.
        // Phase K — issues access (15min) + refresh (30day) pair.
        const { accessToken, refreshToken, refreshExpiresAt } = await issueTokenPair(
            prisma,
            newUser,
            { userAgent: req.headers['user-agent'], ipAddress: req.ip }
        );

        // Set initial login tracking
        await prisma.user.update({
            where: { id: newUser.id },
            data: { lastLoginAt: new Date(), loginStreak: 1 }
        });

        // ── Phase E1: Award AZM for the first login-streak day ────────────
        //
        // Registration sets loginStreak = 1 directly, so the streak-credit
        // branch in the `login` handler never fires for a brand-new user
        // (previousStreak === loginStreak === 1, so the `>` check is false).
        // Fire it explicitly here so day-1 of the streak counts, which is
        // what Phase E1 §LOGIN_STREAK promises ("1.0 AZM per consecutive
        // login day").
        const azmRewardService = req.app.get('azmRewardService');
        if (azmRewardService) {
            setImmediate(() => {
                azmRewardService.rewardLoginStreak(newUser.id, 1)
                    .catch(err => logger.error({ err: err }, '[auth.register] AZM first-day login streak reward error'));
            });
        }

        res.status(201).json({
            success: true,
            message: "Registration successful",
            token: accessToken,             // legacy field — clients expect `token`
            accessToken,                    // Phase K — explicit name
            refreshToken,
            refreshExpiresAt: refreshExpiresAt.toISOString(),
            ...(referral ? { referral } : {}),
            user: {
                id: newUser.id,
                username: newUser.username,
                email: newUser.email,
                role: newUser.role,
                displayName: newUser.displayName || null,
                profilePictureUrl: null,
                kycStatus: 'UNVERIFIED',
                availableBalance: 0.0,
                azmBalance: 0.0,
                vendorLevel: 'BRONZE',
                loyaltyTier: 'STANDARD',
                onboardingCompleted: false,
                selectedTheme: 'dark',
                loginStreak: 1,
                tradesCompleted: 0,
                preferredCurrency: 'usdc',
            }
        });

    } catch (error) {
        logger.error({ err: error }, 'REGISTER ERROR');
        if (error.code === 'P2002') {
            return res.status(400).json({
                success: false,
                message: "Email or username already exists"
            });
        }
        res.status(500).json({
            success: false,
            message: "Internal server error during registration"
        });
    }
};
exports.register.openapi = { summary: "Register a new user account", description: "Creates a new user with email/password, optionally auto-links pre-registration vouches.", tags: ["auth", "registration"] };

// Refuses a locked account. Returns true when it has answered.
async function refusedByLockout(prisma, email, res) {
    try {
        await checkLockout(prisma, email);
        return false;
    } catch (lockErr) {
        res.status(lockErr.status || 423).json({ success: false, message: lockErr.message });
        return true;
    }
}

// The second question for an account whose owner switched the authenticator on,
// asked once the password is right. The codes and words are those of Google
// and Apple sign-in (ssoController), so a client answers both the same way:
// send the same request again with `totpToken`, which may also be a backup
// code. Returns null when it has answered, else what to add to the sign-in's
// answer (the backup codes left, when one was used). A wrong code counts
// towards the account lockout like a wrong password; an authenticator code that
// was right but already used does not.
async function secondStep(req, user, totpToken, res) {
    if (!user.isTwoFactorEnabled) return {};
    if (!totpToken) {
        res.status(403).json({ success: false, code: 'SSO_TOTP_REQUIRED', message: 'Enter your authenticator code.' });
        return null;
    }
    let verdict;
    try {
        verdict = await checkSignInCode(req.app, user, totpToken);
    } catch (error) {
        if (!(error instanceof TotpClaimStoreUnavailableError)) throw error;
        sendTotpUnavailable(res);
        return null;
    }
    if (verdict.ok) return verdict.backupCodesLeft === undefined ? {} : { backupCodesLeft: verdict.backupCodesLeft };
    if (verdict.guess) await recordFailedAttempt(req.app.get('prisma'), user.id);
    res.status(403).json({ success: false, code: 'SSO_TOTP_DENIED', message: 'Use a fresh authenticator code and try again.' });
    return null;
}

// =============================================================================
// LOGIN — Secure Admin Provisioning
//
// Admin access is granted ONLY when ALL of these conditions are true:
//   1. ADMIN_SEED_EMAIL env var is set
//   2. ADMIN_SEED_PASSWORD env var is set
//   3. The login credentials match those env vars exactly
//   4. The account doesn't already exist as ADMIN (one-time elevation only)
//
// After first successful admin login, the admin account exists in DB and
// subsequent logins work through normal bcrypt verification like any user.
//
// An account with the authenticator switched on also needs `totpToken` here
// (a code from the authenticator, or a backup code),
// on every path that ends in a session, the seeded admin included.
// =============================================================================
exports.login = async (req, res) => {
    const prisma = req.app.get('prisma');
    let second = {};

    try {
        const { email, password, totpToken } = req.body;

        const validationErrors = validateLoginInput(email, password);
        if (validationErrors.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Validation failed",
                errors: validationErrors
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        let user = await prisma.user.findUnique({
            where: { email: normalizedEmail }
        });

        // ── Secure Admin Seed (env-var gated, one-time provisioning) ─────────
        const adminSeedEmail = (process.env.ADMIN_SEED_EMAIL || '').trim().toLowerCase();
        const adminSeedPassword = process.env.ADMIN_SEED_PASSWORD || '';

        if (
            adminSeedEmail &&
            adminSeedPassword &&
            normalizedEmail === adminSeedEmail &&
            password === adminSeedPassword
        ) {
            // Codes can be guessed, so an account that asks for one is also
            // held to the lockout here.
            if (user?.isTwoFactorEnabled && await refusedByLockout(prisma, normalizedEmail, res)) return;

            const salt = await bcrypt.genSalt(12);
            const hashedPassword = await bcrypt.hash(password, salt);

            if (!user) {
                // First-time admin provisioning
                // Every account is born with an Azaman ID, the seeded admin too.
                const { IdentityService } = require('../services/identity/identity.service');
                user = await prisma.user.create({
                    data: {
                        azamanId: await new IdentityService(prisma).generateUniqueAzamanId(),
                        username: process.env.ADMIN_SEED_USERNAME || 'AzamanAdmin',
                        email: adminSeedEmail,
                        password: hashedPassword,
                        role: 'ADMIN',
                        availableBalance: 0.0,
                    }
                });
                logger.info('[AUTH] Admin account provisioned:', user.id);
            } else if (user.role !== 'ADMIN') {
                second = await secondStep(req, user, totpToken, res);
                if (!second) return;
                // Elevate existing account to admin (one-time)
                user = await prisma.user.update({
                    where: { id: user.id },
                    data: { role: 'ADMIN', password: hashedPassword }
                });
                logger.info('[AUTH] Account elevated to admin:', user.id);
            } else {
                // Admin already exists — verify password normally
                const isMatch = await bcrypt.compare(password, user.password);
                if (!isMatch) {
                    return res.status(401).json({
                        success: false,
                        message: "Invalid email or password"
                    });
                }
                second = await secondStep(req, user, totpToken, res);
                if (!second) return;
                if (user.isTwoFactorEnabled) await resetFailedAttempts(prisma, user.id);
            }

            const { accessToken, refreshToken, refreshExpiresAt } = await issueTokenPair(
                prisma,
                user,
                { userAgent: req.headers['user-agent'], ipAddress: req.ip }
            );

            // Fire-and-forget security notification for new login
            setImmediate(async () => {
                try {
                    const NotificationService = require('../services/notificationService');
                    const notifSvc = new NotificationService(prisma, req.app.get('io'));
                    const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
                    const ua = (req.headers['user-agent'] || '').substring(0, 60);
                    await notifSvc.sendNotification({
                        userId: user.id,
                        title: '🔐 New Login Detected',
                        body: `Logged in from ${ip}. Device: ${ua || 'Unknown device'}`,
                        category: 'SECURITY_ACCOUNT',
                        actionPayload: { action: 'SECURITY_ALERT', ip, userAgent: ua }
                    });
                } catch (_) {} // non-fatal
            });

            return res.status(200).json({
                success: true,
                message: "Login successful",
                token: accessToken,
                accessToken,
                refreshToken,
                refreshExpiresAt: refreshExpiresAt.toISOString(),
                ...second,
                user: {
                    id: user.id,
                    username: user.username,
                    email: user.email,
                    role: user.role,
                    availableBalance: user.availableBalance || 0.0,
                    azmBalance: user.azmBalance || 0.0,
                    preferredCurrency: user.preferredCurrency || 'usdc',
                }
            });
        }

        // ── Normal login flow (with account lockout) ───────────────────────
        // The lockout check refuses a locked account and resets an expired
        // lock. It reads only the columns it needs, so its row must never
        // stand in for the user: it used to replace `user`, and the login
        // answer then had no role, username or email, the default KYC status
        // and zero balances, and the daily streak always restarted.
        if (await refusedByLockout(prisma, normalizedEmail, res)) return;

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        if (!user.password) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            // Record failed attempt — may trigger lockout
            await recordFailedAttempt(prisma, user.id);
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        second = await secondStep(req, user, totpToken, res);
        if (!second) return;

        // Signed in: reset the failed attempt counter. Not before the code is
        // accepted, or the password alone would clear the count of wrong codes.
        await resetFailedAttempts(prisma, user.id);

        // ── Track login streak ────────────────────────────────────────────
        // Calendar-day streak logic (BUGFIX 2026-07-06: compares CALENDAR
        // dates, not a rolling 24h window — see login-streak-daycalc.test.js)
        // now lives in services/loginStreakService.js, SHARED with
        // refreshController.refresh(). That second wiring is the fix for the
        // "daily logins aren't recording" report: refresh-token rotation
        // silently keeps most users logged in without ever hitting this
        // /login endpoint again, so the streak was frozen at day 1 for any
        // normal "just reopen the app" flow until that call site also
        // recorded the day. See loginStreakService.js header for full detail.
        const { recordDailyLogin } = require('../services/loginStreakService');
        const azmRewardService = req.app.get('azmRewardService');
        const loginStreak = await recordDailyLogin(prisma, user, azmRewardService);

        // Re-fetch with the freshly bumped tokenVersion (it can stay stable here
        // — login does not bump it — but the read-back also picks up any pending
        // bump that an admin action made between our findUnique and now).
        // The answer is read with an explicit select (LOGIN_ANSWER_SELECT):
        // the signed-in account's own fields, never its password hash, 2FA
        // secret or PIN hash.
        const refreshedUser = await prisma.user.findUnique({
            where: { id: user.id },
            select: { ...LOGIN_ANSWER_SELECT },
        });
        const signedIn = refreshedUser || user;
        // The password was right for the account as it was read. If every session
        // was ended since then, it may be the old password.
        if (Number.isInteger(user.tokenVersion) && Number.isInteger(signedIn.tokenVersion) &&
            signedIn.tokenVersion !== user.tokenVersion) throw new SessionsEndedError();

        const { accessToken, refreshToken, refreshExpiresAt } = await issueTokenPair(
            prisma,
            signedIn,
            { userAgent: req.headers['user-agent'], ipAddress: req.ip }
        );

        res.status(200).json({
            success: true,
            message: "Login successful",
            token: accessToken,
            accessToken,
            refreshToken,
            refreshExpiresAt: refreshExpiresAt.toISOString(),
            ...second,
            user: {
                id: signedIn.id,
                username: signedIn.username,
                email: signedIn.email,
                role: signedIn.role,
                displayName: signedIn.displayName || null,
                profilePictureUrl: signedIn.profilePictureUrl || null,
                kycStatus: signedIn.kycStatus || 'UNVERIFIED',
                availableBalance: signedIn.availableBalance || 0.0,
                azmBalance: signedIn.azmBalance || 0.0,
                vendorLevel: signedIn.vendorLevel || 'BRONZE',
                loyaltyTier: signedIn.loyaltyTier || 'STANDARD',
                onboardingCompleted: signedIn.onboardingCompleted || false,
                selectedTheme: signedIn.selectedTheme || 'dark',
                loginStreak: loginStreak,
                tradesCompleted: signedIn.tradesCompleted || 0,
                preferredCurrency: signedIn.preferredCurrency || 'usdc',
            }
        });

    } catch (error) {
        if (error.code === 'SIGN_IN_AGAIN') {
            return res.status(error.status).json({ success: false, code: error.code, message: error.message });
        }
        logger.error({ err: error }, 'LOGIN ERROR');
        if (error.code === 'P1001') {
            return res.status(500).json({
                success: false,
                message: "Database connection failed"
            });
        }
        res.status(500).json({
            success: false,
            message: "Internal server error during login"
        });
    }
};
exports.login.openapi = { summary: "User login", description: "Authenticates user with email/password and returns JWT access + refresh tokens.", tags: ["auth", "authentication"] };

// =============================================================================
// GET USER DETAILS
// =============================================================================
exports.getUserDetails = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user ? req.user.id : parseInt(req.params.id);

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                username: true,
                email: true,
                displayName: true,
                profilePictureUrl: true,
                role: true,
                kycStatus: true,
                azamanId: true, // 2026-07-08 fix: was missing — settings drawer showed 'AZM-—' forever
                availableBalance: true,
                vendorUnallocatedBalance: true,
                escrowLockedBalance: true,
                azmBalance: true,
                vendorLevel: true,
                vendorXp: true,
                loyaltyTier: true,
                onboardingCompleted: true,
                selectedTheme: true,
                loginStreak: true,
                tradesCompleted: true,
                currentStreak: true,
                isTwoFactorEnabled: true
            }
        });

        if (!user) return res.status(404).json({ message: "User not found" });

        res.status(200).json({ success: true, data: user });
    } catch (error) {
        logger.error({ err: error }, 'Get User Details Error');
        res.status(500).json({ success: false, message: "Failed to fetch user details." });
    }
};
exports.getUserDetails.openapi = { summary: "Get user details by ID", description: "Returns full user profile including balance, KYC status, and settings.", tags: ["auth", "profile"] };

// =============================================================================
// SAVE FCM TOKEN
// =============================================================================
exports.saveFcmToken = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { fcmToken } = req.body;
        if (!fcmToken || typeof fcmToken !== 'string') {
            return res.status(400).json({ success: false, message: "fcmToken is required." });
        }

        await prisma.user.update({
            where: { id: req.user.id },
            data: { fcmToken: fcmToken }
        });

        return res.status(200).json({ success: true, message: "FCM token saved." });
    } catch (error) {
        logger.error({ err: error }, 'Save FCM Token Error');
        return res.status(500).json({ success: false, message: "Server error saving token." });
    }
};

// =============================================================================
// PUBLIC ORACLE RATES
// =============================================================================
exports.getPublicRates = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        res.status(200).json({
            success: true,
            liveUsdToGhs: settings ? settings.liveUsdToGhs : 11.02,
            bankMargin: settings ? settings.bankMargin : 3.0,
            thirdPartyMargin: settings ? settings.thirdPartyMargin : 2.0
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Failed to fetch rates." });
    }
};

// Exported for unit testing only (pure calendar-day-diff helper — see the
// login-streak BUGFIX note above for why this needed to change).
exports._daysBetweenCalendarDates = _daysBetweenCalendarDates;
