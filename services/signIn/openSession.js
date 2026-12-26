'use strict';
// =============================================================================
// The last step of signing in with a password or a PIN: count the day, read the
// account as it is now, and open a session. Everything that proves who the
// person is has been checked by the caller, on `user` as it was read then.
// =============================================================================

const { issueTokenPair, SessionsEndedError } = require('../authTokenService');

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

/**
 * @param {import('express').Request} req
 * @param {object} user the account as it was when its proof was checked
 * @returns {Promise<{refreshToken: string, answer: object}>}
 * @throws {SessionsEndedError} when every session was ended in the meantime
 */
async function openSession(req, user) {
    const prisma = req.app.get('prisma');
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
    const { recordDailyLogin } = require('../loginStreakService');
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
        { userAgent: req.headers['user-agent'], ipAddress: req.ip, door: req.sessionDoor }
    );

    return { refreshToken, answer: {
        success: true,
        message: "Login successful",
        token: accessToken,
        accessToken,
        refreshToken,
        refreshExpiresAt: refreshExpiresAt.toISOString(),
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
    } };
}

module.exports = { openSession };
