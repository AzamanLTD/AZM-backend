// controllers/ssoController.js
// =============================================================================
// AZAMAN V4 — SSO CONTROLLER (Google & Apple Sign-In)
//
// Handles federated authentication via Firebase ID tokens.
// Flow:
//   1. Frontend authenticates with Google/Apple via Firebase Auth SDK
//   2. Frontend sends the Firebase ID token to POST /api/auth/sso
//   3. Backend verifies the token, finds/creates the user, returns JWT
//
// Endpoints:
//   POST /api/auth/sso — Authenticate via Firebase ID token
// =============================================================================

const logger = require('../src/config/logger');
const { issueTokenPair } = require('../services/authTokenService');
const { rememberPhone } = require('../services/signIn/trustedDevices');
const { mayMakeAccount } = require('../middleware/rateLimitMiddleware');

// Optional extra audience pin for multi-tenant deployments. Firebase Admin
// already enforces that `aud` equals the initialised project id; this only
// adds a second comparison when explicitly configured.
const SSO_EXPECTED_AUD = process.env.FIREBASE_PROJECT_ID || process.env.SSO_EXPECTED_AUD || '';

// What the request calls a provider, what Firebase calls it in the verified
// token, and the User column that holds the linked Firebase UID.
const PROVIDERS = {
    google: { signInProvider: 'google.com', column: 'googleId', otherColumn: 'appleId' },
    apple: { signInProvider: 'apple.com', column: 'appleId', otherColumn: 'googleId' },
};

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });

const linkConflict = (res) => refuse(res, 409, 'SSO_LINK_CONFLICT',
    'This account is linked to a different sign-in. Use the one you used before or contact support.');

/**
 * POST /api/auth/sso
 * Body: { idToken, provider: 'google' | 'apple', referredByCode? }
 *
 * Verifies the Firebase ID token, creates or finds the user, and returns
 * a JWT session token. If the user doesn't exist, auto-registers them.
 */
exports.ssoLogin = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const { idToken, provider, referredByCode } = req.body;

        if (!idToken || typeof idToken !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'idToken is required.'
            });
        }

        if (!provider || !['google', 'apple'].includes(provider)) {
            return res.status(400).json({
                success: false,
                message: 'provider must be "google" or "apple".'
            });
        }

        // ── Verify Firebase ID Token ─────────────────────────────────────
        let decodedToken;
        try {
            // firebase-admin v14: the legacy namespaced API is removed —
            // use the modular entry points (app + auth subpaths). Requiring
            // them does not initialize anything: initializeFirebase() does,
            // when nothing on this server asked for Firebase before.
            const { initializeFirebase } = require('../utils/firebaseApp');
            const { getAuth } = require('firebase-admin/auth');
            // Firebase Admin is the ONLY authority for SSO identity. There is
            // deliberately no fallback: if it is not initialised this route
            // refuses in every environment, because accepting a decoded but
            // unsigned token is an authentication bypass, not a dev
            // convenience. Local development without credentials gets the
            // same fail-closed answer.
            if (!initializeFirebase()) {
                logger.error('[SSO] refused: Firebase Admin is not initialised.');
                return res.status(503).json({
                    success: false,
                    message: 'Firebase Admin not initialized. SSO unavailable.'
                });
            }

            // verifyIdToken already checks signature, expiry, and aud (it must
            // equal the initialised project id), so we get all three for free.
            decodedToken = await getAuth().verifyIdToken(idToken, true);
            // Defence-in-depth: if SSO_EXPECTED_AUD is configured,
            // double-check it. The SDK's check is project-scoped
            // already, so this is mostly a belt-and-braces on
            // multi-tenant configs.
            if (SSO_EXPECTED_AUD && decodedToken.aud !== SSO_EXPECTED_AUD) {
                logger.error('[SSO] aud mismatch (post-verify):', decodedToken.aud);
                return res.status(401).json({
                    success: false,
                    message: 'Invalid audience on ID token.'
                });
            }
        } catch (verifyError) {
            logger.error({ err: verifyError }, '[SSO] Token verification failed');
            return res.status(401).json({
                success: false,
                message: 'Invalid or expired ID token.'
            });
        }

        // ── Extract user info from token ─────────────────────────────────
        const firebaseUid = decodedToken.uid || decodedToken.sub;
        const { signInProvider, column, otherColumn } = PROVIDERS[provider];

        if (!firebaseUid) {
            return refuse(res, 401, 'SSO_TOKEN_INVALID', 'Invalid or expired ID token.');
        }
        // The request body only says which button was pressed. The signed
        // token says how the person actually signed in, and the two must agree.
        if (decodedToken.firebase?.sign_in_provider !== signInProvider) {
            return refuse(res, 401, 'SSO_PROVIDER_MISMATCH', 'That sign-in does not match the chosen provider.');
        }
        const email = decodedToken.email || '';
        const { PENDING_IDENTITY, identityFields } = require('../services/onboarding/registration');
        const { automaticHandle, accountName } = require('../services/accountNames');
        const { referralForNewAccount } = require('../services/onboarding/referralService');
        const name = decodedToken.name || decodedToken.displayName || '';
        const picture = decodedToken.picture || decodedToken.photoURL || null;

        if (!email) {
            return res.status(400).json({
                success: false,
                message: 'The provider did not share an email address. Please try the other sign-in option.'
            });
        }

        // ── Find or create user ──────────────────────────────────────────
        let user;
        let backupCodesLeft;
        const normalizedEmail = email.toLowerCase().trim();

        // Check by provider-specific ID first, then by the same Firebase UID
        // under the other provider (Firebase keeps one UID across providers it
        // has linked itself).
        user = await prisma.user.findUnique({ where: { [column]: firebaseUid } });
        if (!user) {
            user = await prisma.user.findUnique({ where: { [otherColumn]: firebaseUid } });
        }
        const knownIdentity = Boolean(user);

        // Everything past this point trusts the email address, to reach an
        // existing account or to claim it for a new one.
        if (!knownIdentity) {
            if (decodedToken.email_verified !== true) {
                return refuse(res, 403, 'SSO_EMAIL_UNVERIFIED', 'The provider has not verified this email address.');
            }
            user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        }

        // The admin portal opens admin accounts only. Refused here, before
        // anything is linked, asked or written, and in the same words whether
        // the account is someone else's or does not exist. Set by the route
        // (adminSessionController.sso), never read from the body.
        if (req.ssoAdminOnly === true && user?.role !== 'ADMIN') {
            return refuse(res, 403, 'ADMIN_REQUIRED', 'This sign-in does not belong to an Azaman admin.');
        }

        if (user) {
            if (user.isDeleted || (user.banStatus && user.banStatus !== 'ACTIVE')) {
                return refuse(res, 403, 'ACCOUNT_UNAVAILABLE', 'This account is not available.');
            }
            // A linked identity is never replaced.
            if (user[column] && user[column] !== firebaseUid) return linkConflict(res);
            if (!knownIdentity) {
                if (user[otherColumn]) return linkConflict(res);
                // A verified provider email alone cannot establish ownership of
                // a legacy account whose original email was never verified.
                if (user.password) {
                    const password = req.body.password;
                    if (!password) {
                        return refuse(res, 409, user.isTwoFactorEnabled ? 'SSO_LINK_AND_TOTP_REQUIRED' : 'SSO_LINK_REQUIRED',
                            'Confirm your existing account password to link this sign-in.');
                    }
                    const { checkLockout, recordFailedAttempt } = require('../middleware/accountLockout');
                    try {
                        await checkLockout(prisma, normalizedEmail);
                    } catch (err) {
                        if (!err.isLocked) throw err;
                        return refuse(res, 423, 'SSO_LINK_LOCKED', err.message);
                    }
                    if (typeof password !== 'string' || password.length > 1024 ||
                        !(await require('bcryptjs').compare(password, user.password))) {
                        await recordFailedAttempt(prisma, user.id);
                        return refuse(res, 403, 'SSO_LINK_DENIED', 'Could not confirm the existing account password.');
                    }
                }
            }
            if (user.isTwoFactorEnabled) {
                if (!req.body.totpToken) {
                    return refuse(res, 403, 'SSO_TOTP_REQUIRED', 'Enter your authenticator code.');
                }
                // A wrong code counts towards the same lockout as a password
                // sign-in, or codes could be guessed here without a limit.
                const { checkLockout, recordFailedAttempt } = require('../middleware/accountLockout');
                const { checkSignInCode } = require('../services/signIn/signInCode');
                let verdict;
                try {
                    await checkLockout(prisma, user.email);
                    verdict = await checkSignInCode(req.app, user, req.body.totpToken);
                } catch (err) {
                    if (err.isLocked) return refuse(res, 423, 'SSO_LOCKED', err.message);
                    if (err.code === 'TOTP_CLAIM_STORE_UNAVAILABLE') return refuse(res, 503, err.code, `${err.message} Please try again shortly.`);
                    throw err;
                }
                if (!verdict.ok) {
                    if (verdict.guess) await recordFailedAttempt(prisma, user.id);
                    return refuse(res, 403, 'SSO_TOTP_DENIED', 'Use a fresh authenticator code and try again.');
                }
                backupCodesLeft = verdict.backupCodesLeft;
            }
        }

        // The business portal opens existing accounts only: a stray Google
        // account must not become an empty Azaman account there. Set by the
        // route (businessSessionController.sso), never read from the body.
        if (!user && req.ssoExistingAccountsOnly === true) {
            return refuse(res, 404, 'SSO_NO_ACCOUNT', 'No Azaman account uses this sign-in. Join in the Azaman app first, then sign in here.');
        }

        let isNewUser = false;
        // The referral code counts only when someone holds it (any letter
        // case), and only for a NEW account. The answer says what
        // happened, so the app never claims a code it did not apply.
        const sentCode = typeof referredByCode === 'string' ? referredByCode.trim().slice(0, 64) : '';
        let referral = null;

        if (!user) {
            // Auto-register new user
            if (!await mayMakeAccount(req, res)) return undefined;
            isNewUser = true;
            const { IdentityService } = require('../services/identity/identity.service');
            const azamanId = await new IdentityService(prisma).generateUniqueAzamanId();

            const createData = {
                username: automaticHandle(),
                onboardingStep: PENDING_IDENTITY,
                displayName: accountName(name),
                azamanId,
                email: normalizedEmail,
                password: '', // SSO users don't have a password
                availableBalance: 0.0,
                profilePictureUrl: picture,
                lastLoginAt: new Date(),
                loginStreak: 1,
            };

            // Link provider ID
            if (provider === 'google') {
                createData.googleId = firebaseUid;
            } else {
                createData.appleId = firebaseUid;
            }

            // The same rules as the email sign-up.
            const invited = await referralForNewAccount(prisma, sentCode);
            Object.assign(createData, invited.data);
            referral = invited.referral;

            user = await prisma.user.create({ data: createData });
            await require('../services/ownerActivity').activity(prisma, 'signup', user.id, req.app);
        } else {
            // A referral code is for new accounts only.
            if (sentCode) referral = { code: sentCode, applied: false, reason: 'EXISTING_ACCOUNT' };
            // Existing user — link provider if not already linked
            const updateData = { lastLoginAt: new Date() };
            if (!user.displayName && typeof name === 'string' && name.trim()) {
                updateData.displayName = accountName(name, {
                    ours: await require('../services/names/nameGuard').isAzamanAccount(prisma, user.id),
                });
            }

            const linking = !user[column];
            if (linking) updateData[column] = firebaseUid;
            if (user.isTwoFactorEnabled || (!knownIdentity && user.password)) {
                updateData.failedLoginAttempts = 0;
                updateData.lockedUntil = null;
            }

            // Update profile picture if not set
            if (!user.profilePictureUrl && picture) {
                updateData.profilePictureUrl = picture;
            }

            // Track login streak
            if (user.lastLoginAt) {
                const lastLogin = new Date(user.lastLoginAt);
                const daysSince = Math.floor((Date.now() - lastLogin.getTime()) / (1000 * 60 * 60 * 24));
                if (daysSince === 1) {
                    updateData.loginStreak = (user.loginStreak || 0) + 1;
                } else if (daysSince > 1) {
                    updateData.loginStreak = 1;
                }
            } else {
                updateData.loginStreak = 1;
            }

            // When linking, write only while the column is still empty, so a
            // concurrent sign-in cannot be overwritten.
            user = await prisma.user.update({
                where: linking ? {
                    // Under AND: Prisma refuses an empty value for a unique
                    // column that stands beside the id.
                    id: user.id, AND: [{ [column]: null }, { [otherColumn]: user[otherColumn] ?? null }],
                    password: user.password, email: user.email,
                    isTwoFactorEnabled: user.isTwoFactorEnabled, isDeleted: false, banStatus: 'ACTIVE',
                } : { id: user.id, [column]: firebaseUid, isDeleted: false, banStatus: 'ACTIVE',
                    isTwoFactorEnabled: user.isTwoFactorEnabled },
                data: updateData
            });
        }

        // ── Generate JWT ─────────────────────────────────────────────────
        // Phase K — issues access (15min) + refresh (30day) pair.
        const { accessToken, refreshToken, refreshExpiresAt } = await issueTokenPair(
            prisma,
            user,
            { userAgent: req.headers['user-agent'], ipAddress: req.ip, door: req.sessionDoor }
        );

        return res.status(isNewUser ? 201 : 200).json({
            success: true,
            message: isNewUser ? 'Account created via SSO.' : 'Login successful.',
            isNewUser,
            ...(referral ? { referral } : {}),
            token: accessToken,
            accessToken,
            refreshToken,
            refreshExpiresAt: refreshExpiresAt.toISOString(),
            ...(backupCodesLeft === undefined ? {} : { backupCodesLeft }),
            ...await rememberPhone(req, user, refreshToken),
            user: {
                id: user.id,
                username: user.username,
                azamanId: user.azamanId || null,
                email: user.email,
                role: user.role,
                displayName: user.displayName || null,
                profilePictureUrl: user.profilePictureUrl || null,
                kycStatus: user.kycStatus || 'UNVERIFIED',
                availableBalance: user.availableBalance || 0.0,
                azmBalance: user.azmBalance || 0.0,
                loyaltyTier: user.loyaltyTier || 'STANDARD',
                ...identityFields(user),
                onboardingCompleted: user.onboardingStep !== PENDING_IDENTITY && user.onboardingCompleted === true,
                selectedTheme: user.selectedTheme || 'dark',
                loginStreak: user.loginStreak || 1,
                tradesCompleted: user.tradesCompleted || 0
            }
        });

    } catch (error) {
        if (error.code === 'SIGN_IN_AGAIN') return refuse(res, error.status, error.code, error.message);
        logger.error({ err: error }, '[SSO] error');

        // Another request linked this account between our read and write.
        if (error.code === 'P2025') return linkConflict(res);

        // Handle unique constraint violations (race condition on double-tap)
        if (error.code === 'P2002') {
            return res.status(409).json({
                success: false,
                message: 'An account already exists for this address. Try the provider you used before or contact support.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'SSO authentication failed. Please try again.'
        });
    }
};


// ── Helpers ──────────────────────────────────────────────────────────────────
