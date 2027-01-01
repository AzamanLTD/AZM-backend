const logger = require('../src/config/logger');
const { buildBalanceValuation } = require('../src/services/balanceValuationService');
const { inviteCodeOf } = require('../services/onboarding/referralService');
const { chooseHandle, handleOf } = require('../services/onboarding/handleService');
const { currentHandle } = require('../services/sessionHandle');
const { NO_PHONE, TOKEN_MAX, savePushToken } = require('../services/pushTokens');
const { PERSON, checkName } = require('../services/names/nameGuard');
const { isOurMedia, REFUSED: OUTSIDE } = require('../services/ourMedia');
const { answerRefused } = require('../services/uploadCleaner');
const { parseOnboardingAnswers, answersFromRow } = require('../services/onboarding/onboardingAnswers');

const registration = require('../services/onboarding/registration');

// What the onboarding routes read back from the saved row.
const ONBOARDING_SELECT = {
    username: true,
    phoneVerified: true,
    onboardingCompleted: true,
    onboardingStep: true,
    howHeard: true,
    howHeardDetail: true,
    onboardingInterests: true
};
// controllers/profileController.js
// =============================================================================
// AZAMAN V4 — PROFILE CONTROLLER
//
// Comprehensive user profile management:
//   GET  /api/users/profile         — Get full user profile
//   PUT  /api/users/profile         — Update profile fields
//   GET  /api/users/balance         — Get current balances (REST fallback)
//   GET  /api/users/onboarding      — Get onboarding status
//   PUT  /api/users/onboarding      — Update onboarding progress
//   POST /api/users/onboarding/complete — Mark onboarding as completed
//   GET  /api/users/dashboard       — Home screen dashboard data (hologram widget)
// =============================================================================

// =============================================================================
// 1. GET FULL PROFILE
//    GET /api/users/profile
//    Returns comprehensive user data for standalone profile screen
// =============================================================================
exports.getProfile = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                username: true,
                email: true,
                displayName: true,
                bio: true,
                phoneNumber: true,
                country: true,
                role: true,
                profilePictureUrl: true,
                kycStatus: true,
                influencerCode: true,
                referredByCode: true,
                // PHASE 6: Azaman ID + discoverability
                azamanId: true,
                discoverable: true,
                phoneVerified: true,

                // Balances
                availableBalance: true,
                vendorUnallocatedBalance: true,
                escrowLockedBalance: true,
                disputeEscrowBalance: true,
                azmBalance: true,

                // Stats
                tradesCompleted: true,
                completionRate: true,
                positiveReviews: true,
                negativeReviews: true,

                // Vendor
                currentStreak: true,
                longestStreak: true,
                totalVolumeUsdc: true,
                totalProfitUsdc: true,

                // Loyalty
                loyaltyTier: true,
                activeDiscountCredit: true,
                discountExpiresAt: true,

                // Onboarding
                onboardingCompleted: true,
                onboardingStep: true,

                // Preferences
                preferredCurrency: true,
                selectedTheme: true,
                customShortcuts: true,
                settingsPreferences: true,

                // Security
                isTwoFactorEnabled: true,
                banStatus: true,
                loginStreak: true,
                lastLoginAt: true,

                // Meta
                isOnline: true,
                lastSeenAt: true,
                createdAt: true,

                // Relations count
                _count: {
                    select: {
                        ads: true,
                        tradesAsBuyer: true,
                        tradesAsVendor: true,
                        sentFriendRequests: true,
                        receivedFriendRequests: true,
                        savingsGoals: true,
                        notifications: { where: { isRead: false } }
                    }
                }
            }
        });

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const { currentStep, completed, ...identity } = registration.progress(user);
        // Compute derived fields
        const totalReviews = user.positiveReviews + user.negativeReviews;
        const rating = totalReviews > 0
            ? parseFloat(((user.positiveReviews / totalReviews) * 5).toFixed(1))
            : 0;

        return res.status(200).json({
            success: true,
            data: {
                ...user,
                ...identity,
                onboardingStep: currentStep,
                onboardingCompleted: completed,
                // What the member shares to invite people; null until they
                // have picked a username.
                inviteCode: inviteCodeOf(user),
                rating,
                totalReviews,
                totalBalance: user.availableBalance.plus(user.vendorUnallocatedBalance),
                unreadNotifications: user._count.notifications,
                totalFriends: user._count.sentFriendRequests + user._count.receivedFriendRequests,
                memberSince: user.createdAt,
                _count: undefined // Remove raw count from response
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.getProfile] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// GET /api/users/handle   whether the username was chosen, and from when it may
// be changed (null: now)
exports.myHandle = async (req, res) => {
    try {
        return res.json({ success: true, ...await handleOf(req.app.get('prisma'), req.user.id) });
    } catch (err) {
        logger.error({ err }, '[profile] a username was not read');
        return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
    }
};

// PUT /api/users/handle  { handle }
exports.chooseHandle = async (req, res) => {
    try {
        const { ok, status, handle, ...refusal } = await chooseHandle(req.app.get('prisma'), req.user.id, req.body?.handle);
        if (!ok) return res.status(status).json({ success: false, ...refusal });
        return res.json({ success: true, username: handle });
    } catch (err) {
        logger.error({ err }, '[profile] a username was not saved');
        return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
    }
};

// =============================================================================
// 2. UPDATE PROFILE
//    PUT /api/users/profile
//    Body: { displayName?, bio?, country?, profilePictureUrl? }
// =============================================================================
exports.updateProfile = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { displayName, bio, phoneNumber, country, profilePictureUrl, fcmToken } = req.body;

        const updateData = {};

        if (displayName !== undefined) {
            if (typeof displayName !== 'string' || displayName.length > 50) {
                return res.status(400).json({
                    success: false,
                    message: 'displayName must be a string of 50 characters or fewer.'
                });
            }
            const name = displayName.trim() || null;
            const refusal = name && await checkName(prisma, {
                name, kind: PERSON, userId,
                stored: async () => (await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true } }))?.displayName,
            });
            if (refusal) return res.status(400).json({ success: false, ...refusal });
            updateData.displayName = name;
        }

        if (bio !== undefined) {
            if (typeof bio !== 'string' || bio.length > 200) {
                return res.status(400).json({
                    success: false,
                    message: 'bio must be a string of 200 characters or fewer.'
                });
            }
            updateData.bio = bio.trim() || null;
        }

        if (phoneNumber !== undefined) {
            return res.status(400).json({
                success: false, code: 'PHONE_VERIFICATION_REQUIRED',
                message: 'Use phone verification to change your number.'
            });
        }

        if (country !== undefined) {
            if (typeof country !== 'string' || country.length > 5) {
                return res.status(400).json({
                    success: false,
                    message: 'country must be a valid country code (2-5 chars).'
                });
            }
            updateData.country = country.trim().toUpperCase();
        }

        if (profilePictureUrl !== undefined) {
            // Everyone who sees this profile loads the picture. Sent back
            // unchanged, the one they have stays (it may be from Google).
            if (profilePictureUrl && !isOurMedia(profilePictureUrl)) {
                const stored = await prisma.user.findUnique({ where: { id: userId }, select: { profilePictureUrl: true } });
                if (stored?.profilePictureUrl !== profilePictureUrl) return res.status(400).json({ success: false, ...OUTSIDE });
            }
            updateData.profilePictureUrl = profilePictureUrl || null;
        }

        if (fcmToken !== undefined) {
            if (fcmToken !== null && (typeof fcmToken !== 'string' || fcmToken.length > TOKEN_MAX)) {
                return res.status(400).json({ success: false, message: 'fcmToken must be a string.' });
            }
            if (!fcmToken) Object.assign(updateData, NO_PHONE);
        }

        if (Object.keys(updateData).length === 0 && !fcmToken) {
            return res.status(400).json({
                success: false,
                message: 'No valid fields provided to update.'
            });
        }

        if (fcmToken && !(await savePushToken(prisma, { userId, token: fcmToken, session: currentHandle(req) }))) {
            return res.status(401).json({ success: false, code: 'SESSION_ENDED', message: 'This session has ended. Sign in again.' });
        }

        const updated = await prisma.user.update({
            where: { id: userId },
            data: updateData,
            select: {
                id: true,
                username: true,
                displayName: true,
                bio: true,
                phoneNumber: true,
                country: true,
                profilePictureUrl: true,
                fcmToken: true
            }
        });

        return res.status(200).json({
            success: true,
            message: 'Profile updated.',
            data: updated
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.updateProfile] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// =============================================================================
// 3. GET BALANCE (REST fallback for when socket is unavailable)
//    GET /api/users/balance
// =============================================================================
exports.getBalance = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                availableBalance: true,
                vendorUnallocatedBalance: true,
                escrowLockedBalance: true,
                disputeEscrowBalance: true,
                azmBalance: true
            }
        });

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        // FX-balance workstream — the authoritative balance VALUATION
        // contract (additive: every legacy field above is untouched). The
        // valuation is a READ-ONLY model: it can never mutate balances, and
        // an FX revaluation only changes the DISPLAY estimate. GHS-first
        // contract: the headline is the native-GHS wallet balance ONLY;
        // usdcEquivalent is the estimate of that balance in USDC. Full contract:
        // docs/native-ghs-fx-audit.md §Valuation contract.
        let valuation = null;
        let valuationError = null;
        try {
            valuation = await buildBalanceValuation({ prisma, userId });
        } catch (valuationErr) {
            // Honest degradation: the legacy balance fields remain
            // authoritative and available; a valuation failure is never
            // hidden as a fabricated zero/complete valuation.
            valuationError = valuationErr.message;
            logger.warn({ err: valuationErr }, '[profile.getBalance] valuation unavailable (legacy fields still returned)');
        }

        return res.status(200).json({
            success: true,
            data: {
                ...user,
                totalBalance: user.availableBalance.plus(user.vendorUnallocatedBalance),
                currency: 'USDC',
                lastUpdated: new Date().toISOString(),
                // Additive valuation block. `available` when null-free;
                // `valuationError` names the honest reason otherwise.
                valuation,
                valuationStatus: valuation
                    ? valuation.valuationStatus
                    : 'VALUATION_UNAVAILABLE',
                ...(valuationError ? { valuationError } : {})
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.getBalance] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// =============================================================================
// 4. GET ONBOARDING STATUS
//    GET /api/users/onboarding
// =============================================================================
exports.getOnboarding = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { ...ONBOARDING_SELECT, createdAt: true }
        });

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const progress = registration.progress(user);
        return res.status(200).json({
            success: true,
            data: {
                ...progress,
                totalSteps: 3,
                steps: [
                    { step: 1, title: 'Username', description: 'Choose how people find you', completed: progress.handleChosen },
                    { step: 2, title: 'Phone', description: 'Verify your phone number', completed: user.phoneVerified === true },
                    { step: 3, title: 'Finish setup', description: 'Open Azaman', completed: progress.completed }
                ],
                accountAge: Math.floor((Date.now() - new Date(user.createdAt).getTime()) / (1000 * 60 * 60 * 24)),
                answers: answersFromRow(user)
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.getOnboarding] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// =============================================================================
// 5. UPDATE ONBOARDING PROGRESS
//    PUT /api/users/onboarding
//    Body: { step?: number, howHeard?: string, howHeardDetail?: string,
//            interests?: string[], primaryUseCase?: string }
//    step is needed only when the call moves the step. An answer alone (the
//    conversational flow saves each answer as it is given) saves just the
//    answer. The reply carries what the database now holds under data.answers.
// =============================================================================
// Step writes from old clients must never turn a pending identity into
// a legacy account. Bind the final write to the evidence read here so a
// concurrent number change cannot retire the requirement.
async function saveProgress(prisma, userId, data, res) {
    let where = { id: userId };
    if (data.onboardingStep !== undefined) {
        const user = await prisma.user.findUnique({ where, select: ONBOARDING_SELECT });
        if (!user) {
            res.status(404).json({ success: false, message: 'User not found.' });
            return null;
        }
        if (registration.requiresIdentity(user)) {
            const { handleChosen, phoneVerified } = registration.identityFields(user);
            if (!data.onboardingCompleted || !handleChosen || !phoneVerified) {
                registration.incomplete(res, user);
                return null;
            }
            where = { ...where, onboardingStep: user.onboardingStep, username: user.username, phoneVerified: true };
        }
    }
    try {
        return await prisma.user.update({ where, data, select: ONBOARDING_SELECT });
    } catch (error) {
        if (error.code !== 'P2025' || where.onboardingStep == null) throw error;
        const fresh = await prisma.user.findUnique({ where: { id: userId }, select: ONBOARDING_SELECT });
        if (fresh && registration.progress(fresh).completed) return fresh;
        res.status(409).json({ success: false, code: 'SETUP_CHANGED', message: 'Your account changed. Check your details again.' });
        return null;
    }
}

exports.updateOnboarding = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const body = req.body || {};
        const { step } = body;
        const { data: answerData, errors, ignored } = parseOnboardingAnswers(body);
        const hasAnswers = Object.keys(answerData).length > 0;

        if (errors.length > 0) {
            return res.status(400).json({ success: false, message: errors[0], errors });
        }
        if (step === undefined && !hasAnswers) {
            return res.status(400).json({
                success: false,
                message: 'step must be a number between 0 and 3.'
            });
        }
        if (step !== undefined && (!Number.isInteger(step) || step < 0 || step > 3)) {
            return res.status(400).json({
                success: false,
                message: 'step must be a number between 0 and 3.'
            });
        }

        const updateData = { ...answerData };
        if (step !== undefined) {
            updateData.onboardingStep = step;
            // If all 3 steps are done, mark onboarding as completed
            if (step >= 3) {
                updateData.onboardingCompleted = true;
            }
        }

        const saved = await saveProgress(prisma, userId, updateData, res);
        if (!saved) return;

        return res.status(200).json({
            success: true,
            message: step === undefined ? 'Saved.' : step >= 3 ? 'Onboarding completed!' : `Step ${step} completed.`,
            data: {
                ...registration.progress(saved),
                answers: answersFromRow(saved),
                ...(ignored.length ? { ignored } : {})
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.updateOnboarding] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// =============================================================================
// 6. COMPLETE ONBOARDING
//    POST /api/users/onboarding/complete
// =============================================================================
//    Body (all optional): { primaryUseCase?: 'EAT'|'SHOP'|'STAY'|'RIDE'|'FUEL',
//      interests?: those values as a list, howHeard?: a code, howHeardDetail?: text }
//    primaryUseCase used to be dropped; it is now saved, and only the five
//    verticals are stored. The old values (P2P, Susu, Remittances) from old
//    app builds are not stored and not an error: the reply lists them under
//    data.ignored. Everything the reply shows under data.answers is read back
//    from the saved row.
// =============================================================================
exports.completeOnboarding = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;
        const { data: answerData, errors, ignored } = parseOnboardingAnswers(req.body);
        if (errors.length > 0) {
            return res.status(400).json({ success: false, message: errors[0], errors });
        }

        const saved = await saveProgress(prisma, userId, {
            ...answerData,
            onboardingCompleted: true,
            onboardingStep: 3,
        }, res);
        if (!saved) return;

        return res.status(200).json({
            success: true,
            message: 'Onboarding marked as completed.',
            data: {
                ...registration.progress(saved),
                answers: answersFromRow(saved),
                ...(ignored.length ? { ignored } : {})
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.completeOnboarding] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};


// =============================================================================
// 7. DASHBOARD DATA (Home screen — Hologram balance widget + quick stats)
//    GET /api/users/dashboard
//    Returns everything the home screen needs in a single call
// =============================================================================
exports.getDashboard = async (req, res) => {
    const prisma = req.app.get('prisma');

    try {
        const userId = req.user.id;

        const [user, activeTrades, recentTransactions, settings, activeSavings] = await Promise.all([
            // Full user data
            prisma.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    username: true,
                    displayName: true,
                    profilePictureUrl: true,
                    role: true,
                    availableBalance: true,
                    vendorUnallocatedBalance: true,
                    escrowLockedBalance: true,
                    azmBalance: true,
                    tradesCompleted: true,
                    currentStreak: true,
                    loyaltyTier: true,
                    loginStreak: true,
                    onboardingCompleted: true,
                    selectedTheme: true,
                    kycStatus: true,
                    _count: {
                        select: {
                            notifications: { where: { isRead: false } }
                        }
                    }
                }
            }),

            // Active trades count
            prisma.trade.count({
                where: {
                    OR: [
                        { userId, status: { in: ['PENDING', 'PENDING_PAYMENT', 'PAID'] } },
                        { vendorId: userId, status: { in: ['PENDING', 'PENDING_PAYMENT', 'PAID'] } }
                    ]
                }
            }),

            // Recent 5 transactions
            prisma.transactionHistory.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                take: 5,
                select: {
                    id: true,
                    type: true,
                    amountUsdc: true,
                    status: true,
                    createdAt: true
                }
            }),

            // Live rates
            prisma.globalSettings.findUnique({
                where: { id: 1 },
                select: {
                    liveUsdToGhs: true,
                    liveRetailRate: true,
                    liveCorporateRate: true,
                    liveRateSource: true,
                    lastRateSync: true,
                    // Truthful rate provenance (issue #271 / PR 271B)
                    lastExternalSync: true,
                    lastAdminSetAt: true,
                    lastEchoAt: true
                }
            }),

            // Active savings goals
            prisma.savingsGoal.findMany({
                where: { userId, status: 'ACTIVE' },
                select: {
                    id: true,
                    name: true,
                    targetAmountGhs: true,
                    currentAmountGhs: true,
                    streakCount: true,
                    frequency: true,
                    nextDueDate: true
                },
                take: 3
            })
        ]);

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        return res.status(200).json({
            success: true,
            data: {
                // User summary
                user: {
                    id: user.id,
                    username: user.username,
                    displayName: user.displayName,
                    profilePictureUrl: user.profilePictureUrl,
                    role: user.role,
                    loyaltyTier: user.loyaltyTier,
                    loginStreak: user.loginStreak,
                    kycStatus: user.kycStatus,
                    onboardingCompleted: user.onboardingCompleted,
                    selectedTheme: user.selectedTheme
                },

                // Hologram balance widget
                balances: {
                    available: user.availableBalance,
                    vendorUnallocated: user.vendorUnallocatedBalance,
                    escrowLocked: user.escrowLockedBalance,
                    total: user.availableBalance.plus(user.vendorUnallocatedBalance),
                    currency: 'USDC'
                },

                // Quick stats
                stats: {
                    tradesCompleted: user.tradesCompleted,
                    activeTrades,
                    currentStreak: user.currentStreak,
                    unreadNotifications: user._count.notifications
                },

                // Live rates
                rates: settings || {
                    liveUsdToGhs: 12.50,
                    liveRetailRate: 12.50,
                    liveCorporateRate: 12.30,
                    liveRateSource: 'MOCK',
                    lastRateSync: null,
                    // Truthful rate provenance (issue #271 / PR 271B)
                    lastExternalSync: null,
                    lastAdminSetAt: null,
                    lastEchoAt: null
                },

                // Recent activity
                recentTransactions,

                // Savings snapshot
                activeSavings
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[profile.getDashboard] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};



// =============================================================================
// 8. UPLOAD AVATAR (Phase K)
//    POST /api/users/profile/avatar  (multipart/form-data; field name: avatar)
//
// Replaces the de-facto avatar-upload-via-/uploads/proofs/ pattern. Stores
// in the dedicated /uploads/avatars/ directory and writes the relative
// URL onto user.profilePictureUrl. Existing rows pointing at the old
// /uploads/proofs/<file> path continue to work because the static mount
// still covers the entire /uploads tree — only NEW uploads land in the
// avatars directory.
// =============================================================================
exports.uploadAvatar = async (req, res) => {
    const prisma = req.app.get('prisma');
    const { uploadToCloudinary } = require('../services/cloudinaryService');

    if (!req.file) {
        return res.status(400).json({
            success: false,
            message: 'No avatar file provided. Use multipart/form-data with field name "avatar".'
        });
    }

    try {
        const userId = req.user.id;

        // Upload to Cloudinary (folder azaman/users/avatars)
        const { url } = await uploadToCloudinary(req.file, 'users/avatars');

        const updated = await prisma.user.update({
            where: { id: userId },
            data: { profilePictureUrl: url },
            select: { id: true, profilePictureUrl: true },
        });

        return res.status(200).json({
            success: true,
            message: 'Avatar uploaded.',
            data: updated,
        });
    } catch (error) {
        if (answerRefused(res, error)) return undefined;
        logger.error({ err: error }, '[profile.uploadAvatar] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};
